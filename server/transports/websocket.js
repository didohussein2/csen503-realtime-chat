/**
 * WebSocket transport - carries Protocol 1 (WS-JSON) and Protocol 2 (WS-LCP).
 *
 * Transport layer: WebSocket runs over one long-lived TCP connection per
 * client (the `ws` library handles the HTTP Upgrade handshake and framing).
 * Which application protocol is spoken on that connection is negotiated with
 * the standard Sec-WebSocket-Protocol header:
 *     client offers "chat.json.v1"  -> JSON codec
 *     client offers "chat.lcp.v1"   -> LCP codec
 *
 * Connection life-cycle:
 *   1. TCP connect + HTTP Upgrade on path /ws (sub-protocol chosen)
 *   2. client must send `hello` within 10 s (token + since)  -> else closed
 *   3. ChatService.openSession(): welcome, offline backlog, synced, live pushes
 *   4. every frame is decoded + validated; bad frames get an `error` reply and
 *      after 5 bad frames the connection is closed (protects the server)
 *   5. heartbeat: a WS ping every 4 s; a peer that did not answer the previous
 *      ping is terminated, so a phone that vanished without a FIN (airplane
 *      mode, out of range) is removed within 4-8 s
 *   6. 'close'/'error' -> ChatService.closeSession(); nothing else is affected
 */
import { WebSocketServer, WebSocket } from 'ws';
import { C2S, S2C, protocolBySubprotocol, PROTOCOLS } from '../../shared/protocol/index.js';
import { Session } from '../sessions.js';

const HELLO_TIMEOUT_MS = 10000;
const MAX_BAD_FRAMES = 5;

export function attachWebSocket({ server, chat, auth, metrics, config, log }) {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 64 * 1024, // a message is at most 4000 chars; anything bigger is abuse
    perMessageDeflate: false, // keep latency low and byte counts honest
    handleProtocols: (offered) => {
      for (const p of offered) if (protocolBySubprotocol(p)) return p;
      return false;
    },
  });

  server.on('upgrade', (req, socket, head) => {
    const { pathname } = new URL(req.url, 'http://x');
    if (pathname !== '/ws') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  wss.on('connection', (ws, req) => {
    const proto = protocolBySubprotocol(ws.protocol);
    const remote = (req.socket.remoteAddress || '?').replace(/^::ffff:/, '');
    if (!proto) {
      ws.close(1002, 'unsupported sub-protocol');
      return;
    }
    req.socket.setNoDelay(true); // disable Nagle: small chat frames go out immediately

    let session = null;
    let badFrames = 0;
    ws.isAlive = true;
    ws.on('pong', () => (ws.isAlive = true));

    const sendDirect = (env) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      const frame = proto.codec.encode(env, S2C);
      ws.send(frame);
      metrics.frameOut(proto.id, Buffer.byteLength(frame));
    };

    const helloTimer = setTimeout(() => {
      sendDirect({ t: 'error', code: 'HELLO_TIMEOUT', message: 'No hello received' });
      ws.close(4001, 'hello timeout');
    }, HELLO_TIMEOUT_MS);

    ws.on('message', (data, isBinary) => {
      metrics.frameIn(proto.id, data.length);
      let env;
      try {
        if (isBinary) throw new Error('binary frames are not part of the protocol');
        env = proto.codec.decode(data.toString('utf8'), C2S);
      } catch (err) {
        badFrames++;
        metrics.error(`bad frame from ${remote} (${proto.id}): ${err.message}`);
        sendDirect({ t: 'error', code: 'BAD_FRAME', message: err.message });
        if (badFrames >= MAX_BAD_FRAMES) ws.close(4002, 'too many bad frames');
        return;
      }

      // ---- authentication phase ----
      if (!session) {
        if (env.t !== 'hello') {
          sendDirect({ t: 'error', code: 'NEED_HELLO', message: 'First frame must be hello' });
          ws.close(4001, 'expected hello');
          return;
        }
        const user = auth.verify(env.token);
        if (!user) {
          sendDirect({ t: 'error', code: 'AUTH', message: 'Invalid or expired token' });
          ws.close(4003, 'bad token');
          return;
        }
        clearTimeout(helloTimer);
        session = new Session({
          user,
          proto: proto.id,
          codec: proto.codec,
          remote,
          metrics,
          write: (frame) => {
            if (ws.readyState !== WebSocket.OPEN) throw new Error('socket not open');
            if (ws.bufferedAmount > config.maxBufferedBytes) throw new Error('slow consumer');
            ws.send(frame);
            return Buffer.byteLength(frame);
          },
          close: (reason) => {
            if (reason === 'write failed') ws.terminate();
            else ws.close(1000, String(reason || '').slice(0, 100));
          },
        });
        chat.openSession(session, env.since);
        return;
      }

      // ---- normal operation ----
      try {
        chat.handle(session, env, (reply) => session.send(reply));
      } catch (err) {
        metrics.error(`handler error for ${session.user}: ${err.stack || err.message}`);
        session.send({ t: 'error', code: 'INTERNAL', message: 'Internal server error' });
      }
    });

    ws.on('close', (code) => {
      clearTimeout(helloTimer);
      if (session) chat.closeSession(session, `ws close ${code}`);
    });

    ws.on('error', (err) => {
      // 'close' always follows 'error'; just record it.
      metrics.error(`ws error from ${remote}: ${err.message}`);
    });
  });

  // Heartbeat: detect half-open TCP connections (phone left Wi-Fi range, etc.).
  const hb = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      try {
        ws.ping();
      } catch {
        /* socket already gone */
      }
    }
  }, config.heartbeatMs);

  log(`WebSocket endpoint ready at /ws (sub-protocols: ${PROTOCOLS['ws-json'].subprotocol}, ${PROTOCOLS['ws-lcp'].subprotocol})`);

  return {
    wss,
    close() {
      clearInterval(hb);
      for (const ws of wss.clients) ws.close(1001, 'server shutting down');
      wss.close();
    },
  };
}
