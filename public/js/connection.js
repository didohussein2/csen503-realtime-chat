/**
 * ChatConnection - protocol-independent reliability layer of the client.
 *
 * States:  offline ──connect──▶ connecting ──welcome──▶ syncing ──synced──▶ online
 *              ▲                                                           │
 *              └──────────── socket closed / ping timeout ◀────────────────┘
 *
 * Responsibilities:
 *  - pick the transport for the chosen protocol (ws-json, ws-lcp, http-sse);
 *  - reconnect automatically with exponential backoff + jitter (capped at 4 s on
 *    a LAN), and *immediately* when the phone reports it is back online (e.g.
 *    airplane mode switched off) or the tab becomes visible again;
 *  - on every (re)connect send hello{since:lastSeq} so the server replays
 *    everything missed while offline (instant sync, no manual refresh);
 *  - outbox: each message stays queued until the server ACKs its cid; queued
 *    messages are flushed in order on reconnect and retransmitted if an ACK is
 *    late. The server de-duplicates by cid, so retransmission is always safe;
 *  - cumulative ack{upTo} for received messages (drives ✓✓ receipts);
 *  - application ping every 5 s; no pong within 4 s => connection considered
 *    dead and replaced (mobile networks often drop TCP silently). The pings
 *    also tell the server we are alive (the SSE transport needs them).
 */
import { PROTOCOLS } from '/shared/protocol/index.js';
import { WsTransport } from './transports/ws.js';
import { SseTransport } from './transports/sse.js';
import { newId } from './util.js';

const PING_EVERY_MS = 5000;
const PING_TIMEOUT_MS = 4000;
const RETRANSMIT_AFTER_MS = 6000;
const WELCOME_TIMEOUT_MS = 6000;

export function makeTransport(protoId) {
  const p = PROTOCOLS[protoId];
  if (!p) throw new Error(`unknown protocol ${protoId}`);
  return p.subprotocol ? new WsTransport(p) : new SseTransport(p);
}

export class ChatConnection extends EventTarget {
  constructor({ store, token, protoId, getActiveConv }) {
    super();
    this.store = store;
    this.token = token;
    this.protoId = protoId;
    this.getActiveConv = getActiveConv || (() => null);
    this.state = 'offline';
    this.detail = '';
    this.wanted = false;
    this.forcedOffline = false;
    this.transport = null;
    this.attempt = 0;
    this.failuresBeforeWelcome = 0;
    this.reconnectTimer = null;
    this.retryAt = 0;
    this.lastAckSent = 0;
    this.inflight = new Map(); // cid -> last transmit time
    this.pingSeq = 0;
    this.pings = new Map(); // n -> {resolve, t0, timer}

    this.timers = [
      setInterval(() => this.#retransmit(), 2000),
      setInterval(() => this.#heartbeat(), PING_EVERY_MS),
    ];
    // Network came back (airplane mode off, Wi-Fi rejoined) or the app is visible again:
    // check the current link at once, or start a fresh connection without waiting
    // for the backoff timer.
    this.onOnline = () => {
      if (this.state === 'online') this.#heartbeat();
      else this.reconnectNow('network back online', true);
    };
    // The phone says it has no network (airplane mode on): the socket is dead anyway.
    this.onOffline = () => {
      if (this.transport && !this.forcedOffline) this.#lost('device went offline');
    };
    this.onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      if (this.state === 'online') this.#heartbeat();
      else this.reconnectNow('app visible again', true);
    };
    window.addEventListener('online', this.onOnline);
    window.addEventListener('offline', this.onOffline);
    document.addEventListener('visibilitychange', this.onVisible);
  }

  #setState(state, detail = '') {
    this.state = state;
    this.detail = detail;
    this.dispatchEvent(new CustomEvent('state', { detail: { state, detail } }));
  }

  start() {
    this.wanted = true;
    this.#connect();
  }

  stop() {
    this.wanted = false;
    clearTimeout(this.reconnectTimer);
    this.#teardown(true);
    this.timers.forEach(clearInterval);
    window.removeEventListener('online', this.onOnline);
    window.removeEventListener('offline', this.onOffline);
    document.removeEventListener('visibilitychange', this.onVisible);
    this.#setState('offline', 'stopped');
  }

  /** Switch application protocol at runtime (reconnects, then syncs). */
  setProtocol(protoId) {
    if (protoId === this.protoId) return;
    this.protoId = protoId;
    this.#teardown(true);
    this.attempt = 0;
    this.#connect();
  }

  /** Demo helper: behave exactly as if the phone lost the network. */
  setForcedOffline(on) {
    this.forcedOffline = on;
    if (on) {
      clearTimeout(this.reconnectTimer);
      this.#teardown(true);
      this.#setState('offline', 'simulated offline');
    } else {
      this.reconnectNow('simulated offline ended');
    }
  }

  /**
   * Connect right away instead of waiting for the backoff timer.
   * force=true also abandons an attempt that is still hanging (a connect started
   * while the phone had no network can hang until its timeout).
   */
  reconnectNow(why, force = false) {
    if (!this.wanted || this.forcedOffline) return;
    if (this.state === 'online' || this.state === 'syncing') return;
    if (this.state === 'connecting' && !force) return;
    console.info(`[conn] reconnect now: ${why}`);
    clearTimeout(this.reconnectTimer);
    this.#teardown(false);
    this.attempt = 0;
    this.#connect();
  }

  #connect() {
    if (!this.wanted || this.forcedOffline || this.transport) return;
    clearTimeout(this.reconnectTimer);
    this.attempt++;
    this.#setState('connecting', PROTOCOLS[this.protoId].label);
    const transport = makeTransport(this.protoId);
    this.transport = transport;
    this.welcomed = false;

    this.welcomeTimer = setTimeout(() => {
      if (this.transport === transport && !this.welcomed) this.#lost('server did not answer');
    }, WELCOME_TIMEOUT_MS);

    transport.connect({
      token: this.token,
      since: this.store.state.lastSeq,
      onEnvelope: (env) => {
        if (this.transport === transport) this.#onEnvelope(env);
      },
      onClose: (reason) => {
        if (this.transport === transport) this.#lost(reason);
      },
    });
  }

  #teardown(sayBye) {
    clearTimeout(this.welcomeTimer);
    const t = this.transport;
    this.transport = null;
    this.inflight.clear();
    for (const p of this.pings.values()) {
      clearTimeout(p.timer);
      p.resolve(null);
    }
    this.pings.clear();
    if (t) {
      if (sayBye && this.state === 'online') t.send({ t: 'bye' }).catch(() => {});
      t.close();
    }
  }

  #lost(reason) {
    this.#teardown(false);
    if (!this.welcomed) this.failuresBeforeWelcome++;
    if (this.failuresBeforeWelcome >= 3) {
      // Maybe the token is no longer valid (e.g. server DB was reset). Let the app check.
      this.dispatchEvent(new CustomEvent('check-auth'));
      this.failuresBeforeWelcome = 0;
    }
    if (!this.wanted || this.forcedOffline) {
      this.#setState('offline', this.forcedOffline ? 'simulated offline' : reason);
      return;
    }
    // Exponential backoff with jitter: ~0.3 s, 0.6 s, 1.2 s, 2.4 s, then 4 s max
    // (a LAN server is cheap to retry; short waits make offline sync feel instant).
    const base = Math.min(4000, 300 * 2 ** Math.min(this.attempt - 1, 5));
    const delay = Math.round(base * (0.5 + Math.random() * 0.5));
    this.retryAt = Date.now() + delay;
    this.#setState('offline', reason);
    this.reconnectTimer = setTimeout(() => this.#connect(), delay);
  }

  // ------------------------------------------------------------- incoming

  #onEnvelope(env) {
    const store = this.store;
    switch (env.t) {
      case 'welcome':
        this.welcomed = true;
        this.failuresBeforeWelcome = 0;
        this.attempt = 0;
        this.lastAckSent = 0; // re-send our cursor on every new connection
        clearTimeout(this.welcomeTimer);
        this.serverTimeOffset = env.serverTime - Date.now();
        this.#setState('syncing', 'fetching missed messages');
        break;
      case 'msg':
        store.addIncoming(env, { fromStream: true, activeConv: this.getActiveConv() });
        if (this.state === 'online') this.#sendAck(); // live message: ACK immediately
        break;
      case 'synced':
        store.advanceCursor(env.upTo);
        this.#setState('online', PROTOCOLS[this.protoId].label);
        this.#sendAck();
        this.#flushOutbox();
        this.dispatchEvent(new CustomEvent('synced', { detail: env }));
        break;
      case 'sent':
        this.inflight.delete(env.cid);
        store.markSent(env.cid, env.seq, env.ts);
        break;
      case 'receipt':
        store.setReceipt(env.conv, env.user, env.upTo);
        break;
      case 'presence':
        if (!store.setPresence(env.user, env.online)) this.dispatchEvent(new CustomEvent('unknown-user'));
        break;
      case 'conv':
        this.dispatchEvent(new CustomEvent('conv', { detail: env }));
        break;
      case 'pong': {
        const p = this.pings.get(env.n);
        if (p) {
          clearTimeout(p.timer);
          this.pings.delete(env.n);
          p.resolve(performance.now() - p.t0);
        }
        break;
      }
      case 'error':
        if (env.code === 'AUTH') {
          this.dispatchEvent(new CustomEvent('auth-failed'));
        } else if (env.ref) {
          // A permanent problem with one message (not a member, empty...): stop retrying it.
          this.inflight.delete(env.ref);
          store.markFailed(env.ref, env.message);
        } else {
          console.warn('[server error]', env.code, env.message);
        }
        break;
      default:
        break;
    }
  }

  // ------------------------------------------------------------- outgoing

  /** Queue a chat message. Works offline: it is sent as soon as we are online. */
  sendMessage(conv, text) {
    const item = { cid: newId(), conv, text, cts: Date.now() };
    this.store.addOutgoing(item);
    if (this.state === 'online') this.#transmit(item);
    return item;
  }

  #transmit(item) {
    if (!this.transport || this.state !== 'online') return;
    this.inflight.set(item.cid, Date.now());
    this.transport.send({ t: 'send', cid: item.cid, conv: item.conv, cts: item.cts, text: item.text }).catch(() => {
      /* stays in the outbox; retransmitted later */
    });
  }

  #flushOutbox() {
    for (const item of this.store.state.outbox) this.#transmit(item);
  }

  #retransmit() {
    if (this.state !== 'online') return;
    const now = Date.now();
    for (const item of this.store.state.outbox) {
      const last = this.inflight.get(item.cid);
      if (last === undefined || now - last > RETRANSMIT_AFTER_MS) this.#transmit(item);
    }
  }

  #sendAck() {
    const upTo = this.store.state.lastSeq;
    if (!this.transport || upTo <= this.lastAckSent) return;
    this.lastAckSent = upTo;
    this.transport.send({ t: 'ack', upTo }).catch(() => {
      this.lastAckSent = 0; // resend later
    });
  }

  /** Application-level ping. Resolves with RTT in ms, or null on timeout. */
  ping(padBytes = 0, timeoutMs = PING_TIMEOUT_MS) {
    return new Promise((resolve) => {
      if (!this.transport || !this.welcomed) return resolve(null);
      const n = ++this.pingSeq;
      const t0 = performance.now();
      const timer = setTimeout(() => {
        this.pings.delete(n);
        resolve(null);
      }, timeoutMs);
      this.pings.set(n, { resolve, t0, timer });
      const env = { t: 'ping', n, t0: Date.now() };
      if (padBytes > 0) env.pad = 'x'.repeat(padBytes);
      this.transport.send(env).catch(() => {});
    });
  }

  async #heartbeat() {
    if (this.state !== 'online') return;
    const transport = this.transport;
    const rtt = await this.ping();
    if (rtt === null && this.transport === transport && this.state === 'online') {
      console.warn('[conn] heartbeat timeout - reconnecting');
      this.#lost('heartbeat timeout');
    } else if (rtt !== null) {
      this.lastRtt = rtt;
      this.dispatchEvent(new CustomEvent('rtt', { detail: rtt }));
    }
  }
}
