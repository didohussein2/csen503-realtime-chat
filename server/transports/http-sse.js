/**
 * HTTP transport - carries Protocol 3 (HTTP/SSE).
 *
 * Downlink (server -> client): Server-Sent Events.
 *   GET /sse?token=...&since=...      Content-Type: text/event-stream
 *   One long-lived HTTP response; each envelope is written as
 *       data: {"t":"msg",...}\n\n
 *   A comment line ": hb" every 4 s keeps the stream alive. Writing into a dead
 *   TCP connection does not fail immediately, so the server also drops a
 *   stream whose client has sent no request (ping/ack/send) for 10 s; the
 *   browser client pings every 5 s. This removes a phone that went into
 *   airplane mode within ~10 s.
 *
 * Uplink (client -> server): ordinary HTTP requests.
 *   POST /sse/cmd   Authorization: Bearer <token>   X-Session-Id: <sid>
 *   body = one JSON envelope (send / ack / ping / bye)
 *   response = JSON array of reply envelopes (e.g. [{"t":"sent",...}])
 *
 * Compared with WebSockets, every uplink message costs a full HTTP request
 * with headers (~300-500 bytes) but works through any HTTP infrastructure and
 * needs no Upgrade handshake.
 */
import { C2S, JsonCodec, S2C } from '../../shared/protocol/index.js';
import { Session } from '../sessions.js';
import { readBody, sendJson } from '../http-util.js';

const PROTO = 'http-sse';

export function createSseTransport({ chat, auth, metrics, config }) {
  const streams = new Set();

  /** GET /sse */
  function openStream(req, res, url) {
    const user = auth.verify(url.searchParams.get('token'));
    if (!user) return sendJson(res, 401, { error: { code: 'AUTH', message: 'Invalid or expired token' } });
    const since = Number(url.searchParams.get('since') || 0);
    if (!Number.isSafeInteger(since) || since < 0) {
      return sendJson(res, 400, { error: { code: 'BAD_SINCE', message: 'since must be a non-negative integer' } });
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    req.socket.setNoDelay(true);
    req.socket.setTimeout(0);
    res.write('retry: 2000\n\n'); // EventSource reconnect delay hint

    const remote = (req.socket.remoteAddress || '?').replace(/^::ffff:/, '');
    const session = new Session({
      user,
      proto: PROTO,
      codec: JsonCodec,
      remote,
      metrics,
      write: (frame) => {
        if (res.writableEnded || res.destroyed) throw new Error('stream closed');
        if (res.writableLength > config.maxBufferedBytes) throw new Error('slow consumer');
        const chunk = `data: ${frame}\n\n`;
        res.write(chunk);
        return Buffer.byteLength(chunk);
      },
      close: () => res.end(),
    });
    streams.add(res);
    session.lastSeen = Date.now(); // updated by every POST /sse/cmd from this client
    const idleLimitMs = config.heartbeatMs * 2.5;

    const hb = setInterval(() => {
      if (Date.now() - session.lastSeen > idleLimitMs) {
        done('idle timeout (client silent)');
        res.destroy();
        return;
      }
      if (!res.writableEnded) res.write(': hb\n\n');
    }, config.heartbeatMs);

    const done = (reason) => {
      clearInterval(hb);
      streams.delete(res);
      chat.closeSession(session, reason);
    };
    req.on('close', () => done('sse stream closed'));
    res.on('error', () => done('sse stream error'));

    chat.openSession(session, since);
  }

  /** POST /sse/cmd */
  async function command(req, res) {
    const auth_ = req.headers.authorization || '';
    const user = auth.verify(auth_.startsWith('Bearer ') ? auth_.slice(7) : '');
    if (!user) return sendJson(res, 401, { error: { code: 'AUTH', message: 'Invalid or expired token' } });

    const session = chat.registry.get(String(req.headers['x-session-id'] || ''));
    if (!session || session.user !== user || session.proto !== PROTO) {
      // The event stream is not (or no longer) open. The client keeps the
      // message in its outbox and retries after the stream reconnects.
      return sendJson(res, 409, { error: { code: 'NO_STREAM', message: 'Open the event stream first' } });
    }

    session.lastSeen = Date.now();
    const raw = await readBody(req, 64 * 1024);
    metrics.frameIn(PROTO, Buffer.byteLength(raw));
    let env;
    try {
      env = JsonCodec.decode(raw, C2S);
    } catch (err) {
      metrics.error(`bad frame from ${session.remote} (${PROTO}): ${err.message}`);
      return sendJson(res, 400, { error: { code: 'BAD_FRAME', message: err.message } });
    }

    const replies = [];
    try {
      chat.handle(session, env, (r) => replies.push(JsonCodec.encode(r, S2C)));
    } catch (err) {
      metrics.error(`handler error for ${user}: ${err.stack || err.message}`);
      return sendJson(res, 500, { error: { code: 'INTERNAL', message: 'Internal server error' } });
    }
    const body = `[${replies.join(',')}]`;
    metrics.frameOut(PROTO, Buffer.byteLength(body));
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
  }

  return {
    openStream,
    command,
    close() {
      for (const res of streams) res.end();
    },
  };
}
