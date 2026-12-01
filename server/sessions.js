/**
 * Live sessions. A Session is one connected device using one protocol.
 * A user can have several sessions at once (phone + laptop, or two tabs).
 *
 * Transports (WebSocket, HTTP/SSE) create a Session with two callbacks:
 *   write(frameString) -> bytes actually written to the socket
 *   close(reason)      -> tear down the underlying connection
 * The chat logic only ever calls session.send(envelope); it never knows which
 * protocol is underneath. This is what keeps the protocols interchangeable.
 */
import crypto from 'node:crypto';
import { S2C } from '../shared/protocol/index.js';

export class Session {
  constructor({ user, proto, codec, remote, write, close, metrics }) {
    this.id = crypto.randomBytes(9).toString('base64url');
    this.user = user;
    this.proto = proto;
    this.codec = codec;
    this.remote = remote;
    this.connectedAt = Date.now();
    this.closed = false;
    this.ackedSeq = 0;
    /** seq -> time we pushed it live (to measure delivery RTT when the ACK arrives). */
    this.pushTimes = new Map();
    this._write = write;
    this._close = close;
    this.metrics = metrics;
  }

  /** Encode an envelope with this session's codec and write it. Never throws. */
  send(env) {
    if (this.closed) return false;
    try {
      const frame = this.codec.encode(env, S2C);
      const bytes = this._write(frame);
      this.metrics.frameOut(this.proto, bytes);
      return true;
    } catch (err) {
      // A failing socket must never affect other sessions: log, drop this one.
      this.metrics.error(`send to ${this.user}/${this.proto} failed: ${err.message}`);
      this.close('write failed');
      return false;
    }
  }

  close(reason) {
    if (this.closed) return;
    this.closed = true;
    try {
      this._close(reason);
    } catch {
      /* already closed */
    }
  }
}

export class SessionRegistry {
  constructor() {
    this.byId = new Map();
    this.byUser = new Map();
  }

  /** @returns {boolean} true if the user just came online (first session). */
  add(session) {
    this.byId.set(session.id, session);
    let set = this.byUser.get(session.user);
    const first = !set;
    if (!set) this.byUser.set(session.user, (set = new Set()));
    set.add(session);
    return first;
  }

  /** @returns {boolean} true if the user just went offline (last session gone). */
  remove(session) {
    if (!this.byId.delete(session.id)) return false;
    const set = this.byUser.get(session.user);
    if (!set) return false;
    set.delete(session);
    if (set.size === 0) {
      this.byUser.delete(session.user);
      return true;
    }
    return false;
  }

  get(id) {
    return this.byId.get(id);
  }

  isOnline(user) {
    return this.byUser.has(user);
  }

  onlineUsers() {
    return [...this.byUser.keys()];
  }

  sessionsOf(user) {
    return this.byUser.get(user) || new Set();
  }

  /** Send to every session of every user in `users`, skipping one session id. */
  toUsers(users, env, exceptSid, onSent) {
    for (const u of users) {
      for (const s of this.sessionsOf(u)) {
        if (s.id === exceptSid) continue;
        if (s.send(env) && onSent) onSent(s);
      }
    }
  }

  broadcast(env, exceptSid) {
    for (const s of this.byId.values()) if (s.id !== exceptSid) s.send(env);
  }

  all() {
    return [...this.byId.values()];
  }
}
