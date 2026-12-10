/**
 * Headless Node.js chat client for all three protocols.
 * Used by the automated tests (test/) and the benchmarks (bench/loadtest.js).
 * It follows exactly the same wire protocol as the browser client.
 *
 * Also measures *wire* bytes (everything that crossed the TCP sockets,
 * including WebSocket framing and HTTP headers) so protocols can be compared
 * on real overhead, not only payload size.
 */
import { EventEmitter } from 'node:events';
import http from 'node:http';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import WebSocket from 'ws';
import { C2S, JsonCodec, PROTOCOLS, S2C, validate } from '../shared/protocol/index.js';

export const newId = () => crypto.randomBytes(12).toString('hex');

/** REST helper (register / login / groups). */
export async function apiCall(baseUrl, method, path, body, token) {
  const res = await fetch(baseUrl + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error(data.error?.message || res.status), { status: res.status, code: data.error?.code });
  return data;
}

export async function registerOrLogin(baseUrl, username, password = 'bench-pass') {
  try {
    return await apiCall(baseUrl, 'POST', '/api/register', { username, password, displayName: username });
  } catch (err) {
    if (err.status === 409) return apiCall(baseUrl, 'POST', '/api/login', { username, password });
    throw err;
  }
}

export class NodeChatClient extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.baseUrl   http://host:port
   * @param {string} o.proto     'ws-json' | 'ws-lcp' | 'http-sse'
   * @param {string} o.token
   * @param {string} o.username
   * @param {boolean} [o.autoAck=true] acknowledge live messages immediately (like the browser)
   */
  constructor({ baseUrl, proto, token, username, autoAck = true }) {
    super();
    this.setMaxListeners(1000);
    this.baseUrl = baseUrl;
    this.proto = PROTOCOLS[proto];
    if (!this.proto) throw new Error(`unknown protocol ${proto}`);
    this.token = token;
    this.username = username;
    this.autoAck = autoAck;
    this.lastSeq = 0;
    this.received = new Map(); // seq -> msg (dedup by seq, like the browser)
    this.duplicates = 0; // msgs that arrived twice on the wire (must be filtered)
    this.pendingSends = new Map(); // cid -> {resolve, reject}
    this.pendingPings = new Map();
    this.pingN = 0;
    this.online = false;
    this.sockets = new Set(); // every TCP socket used (for wire-byte accounting)
    this.agent = new http.Agent({ keepAlive: true, maxSockets: 4 });
  }

  get wireBytes() {
    let sent = 0;
    let recv = 0;
    for (const s of this.sockets) {
      sent += s.bytesWritten || 0;
      recv += s.bytesRead || 0;
    }
    return { sent, recv };
  }

  /** Connect and resolve once the offline-sync burst is complete (`synced`). */
  connect(since = this.lastSeq) {
    return new Promise((resolve, reject) => {
      let lastError = null;
      const onErr = (e) => (lastError = e);
      const cleanup = () => {
        clearTimeout(timer);
        this.off('synced', onSynced);
        this.off('connect-error', onFail);
        this.off('close', onFail);
        this.off('server-error', onErr);
      };
      const onSynced = () => {
        cleanup();
        resolve(this);
      };
      const onFail = (err) => {
        cleanup();
        reject(err instanceof Error ? err : new Error(lastError ? `${lastError.code}: ${lastError.message}` : 'closed before sync'));
      };
      const timer = setTimeout(() => onFail(new Error('connect timeout')), 10000);
      this.on('synced', onSynced);
      this.on('connect-error', onFail);
      this.on('close', onFail);
      this.on('server-error', onErr);
      if (this.proto.subprotocol) this.#connectWs(since);
      else this.#connectSse(since);
    });
  }

  #connectWs(since) {
    const ws = new WebSocket(this.baseUrl.replace(/^http/, 'ws') + '/ws', this.proto.subprotocol, { perMessageDeflate: false });
    this.ws = ws;
    ws.on('open', () => {
      this.sockets.add(ws._socket);
      ws._socket.setNoDelay(true);
      ws.send(this.proto.codec.encode({ t: 'hello', token: this.token, since, client: 'node-bench' }, C2S));
    });
    ws.on('message', (data) => this.#onEnvelope(this.proto.codec.decode(data.toString('utf8'), S2C)));
    ws.on('close', () => {
      if (this.ws === ws) this.#closed(); // ignore late events from an old connection
    });
    ws.on('error', (err) => this.emit('connect-error', err));
  }

  #connectSse(since) {
    const url = new URL(`/sse?token=${encodeURIComponent(this.token)}&since=${since}`, this.baseUrl);
    const req = http.get(url, { agent: false }, (res) => {
      if (res.statusCode !== 200) {
        this.emit('connect-error', new Error(`SSE HTTP ${res.statusCode}`));
        res.resume();
        return;
      }
      res.setEncoding('utf8');
      let buf = '';
      res.on('data', (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          for (const line of block.split('\n')) {
            if (line.startsWith('data: ')) this.#onEnvelope(JsonCodec.decode(line.slice(6), S2C));
          }
        }
      });
      res.on('close', () => {
        if (this.sseReq === req) this.#closed();
      });
    });
    req.on('socket', (s) => {
      this.sockets.add(s);
      s.setNoDelay(true);
    });
    req.on('error', (err) => this.emit('connect-error', err));
    this.sseReq = req;
  }

  #closed() {
    clearInterval(this.keepAlive);
    this.keepAlive = null;
    this.online = false;
    this.ws = null;
    this.sseReq = null;
    this.sid = null;
    for (const p of this.pendingSends.values()) p.reject(new Error('disconnected'));
    this.pendingSends.clear();
    this.emit('close');
  }

  #onEnvelope(env) {
    switch (env.t) {
      case 'welcome':
        this.sid = env.sid;
        break;
      case 'msg':
        if (env.seq > this.lastSeq) this.lastSeq = env.seq;
        if (this.received.has(env.seq)) this.duplicates++;
        else {
          env.recvAt = performance.now();
          this.received.set(env.seq, env);
          this.emit('msg', env);
        }
        if (this.online && this.autoAck) this.sendRaw({ t: 'ack', upTo: this.lastSeq }).catch(() => {});
        break;
      case 'synced':
        if (env.upTo > this.lastSeq) this.lastSeq = env.upTo;
        this.online = true;
        if (this.autoAck) this.sendRaw({ t: 'ack', upTo: this.lastSeq }).catch(() => {});
        // Like the browser: an SSE client must send something regularly, otherwise
        // the server treats it as gone (idle timeout). n=0 pongs are ignored.
        if (!this.proto.subprotocol && !this.keepAlive) {
          this.keepAlive = setInterval(() => this.sendRaw({ t: 'ping', n: 0, t0: Date.now() }).catch(() => {}), 3000);
        }
        this.emit('synced', env);
        break;
      case 'sent': {
        const p = this.pendingSends.get(env.cid);
        if (p) {
          this.pendingSends.delete(env.cid);
          p.resolve(env);
        }
        break;
      }
      case 'pong': {
        const p = this.pendingPings.get(env.n);
        if (p) {
          this.pendingPings.delete(env.n);
          p(performance.now());
        }
        break;
      }
      case 'error':
        if (env.ref && this.pendingSends.has(env.ref)) {
          this.pendingSends.get(env.ref).reject(Object.assign(new Error(env.message), { code: env.code }));
          this.pendingSends.delete(env.ref);
        }
        this.emit('server-error', env);
        break;
      default:
        this.emit(env.t, env);
    }
  }

  /** Send any client->server envelope over the current protocol. */
  sendRaw(env) {
    if (this.proto.subprotocol) {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('not connected'));
      this.ws.send(this.proto.codec.encode(env, C2S));
      return Promise.resolve();
    }
    return this.#post(env);
  }

  #post(env) {
    return new Promise((resolve, reject) => {
      if (!this.sid) return reject(new Error('not connected'));
      const body = JsonCodec.encode(env, C2S);
      const req = http.request(new URL('/sse/cmd', this.baseUrl), {
        method: 'POST',
        agent: this.agent,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          Authorization: `Bearer ${this.token}`,
          'X-Session-Id': this.sid,
        },
      });
      req.on('socket', (s) => {
        this.sockets.add(s);
        s.setNoDelay(true);
      });
      req.on('response', (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
          for (const r of JSON.parse(data)) this.#onEnvelope(validate(r, S2C));
          resolve();
        });
      });
      req.on('error', reject);
      req.end(body);
    });
  }

  /** Send a chat message; resolves with the server's `sent` ACK. */
  send(conv, text, cid = newId()) {
    return new Promise((resolve, reject) => {
      this.pendingSends.set(cid, { resolve, reject });
      this.sendRaw({ t: 'send', cid, conv, cts: Date.now(), text }).catch((err) => {
        this.pendingSends.delete(cid);
        reject(err);
      });
    });
  }

  /** Application ping; resolves with RTT in ms (null after timeout). */
  ping(padBytes = 0, timeoutMs = 5000) {
    return new Promise((resolve) => {
      const n = ++this.pingN;
      const t0 = performance.now();
      const to = setTimeout(() => {
        this.pendingPings.delete(n);
        resolve(null);
      }, timeoutMs);
      this.pendingPings.set(n, (t1) => {
        clearTimeout(to);
        resolve(t1 - t0);
      });
      const env = { t: 'ping', n, t0: Date.now() };
      if (padBytes) env.pad = 'x'.repeat(padBytes);
      this.sendRaw(env).catch(() => {});
    });
  }

  /** Graceful close. */
  async close() {
    if (this.online) await this.sendRaw({ t: 'bye' }).catch(() => {});
    this.kill();
    this.agent.destroy();
  }

  /** Abrupt close (like a phone losing Wi-Fi): destroy the TCP socket, no goodbye. */
  kill() {
    if (this.ws) this.ws.terminate();
    if (this.sseReq) this.sseReq.destroy();
    this.#closed();
  }
}
