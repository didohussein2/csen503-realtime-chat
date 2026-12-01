/**
 * ChatService - the protocol-independent core of the server.
 *
 * Reliability design (grading: no loss, no duplication, instant sync):
 *
 *  1. Every message gets a global, strictly increasing `seq` from SQLite.
 *  2. The sender attaches a random client id `cid`. (sender, cid) is UNIQUE in
 *     the DB, so if the client retransmits (because it never saw the ACK) the
 *     server recognises the duplicate, re-sends the original ACK and does NOT
 *     store or forward it again  ->  no duplication.
 *  3. The sender keeps the message in its outbox until the `sent` ACK arrives
 *     and retransmits after reconnects/timeouts  ->  no loss on the uplink.
 *  4. Each client remembers the highest seq it has (lastSeq). On (re)connect it
 *     says hello{since:lastSeq} and the server immediately streams every newer
 *     message of the user's conversations, in seq order, then `synced`
 *     ->  no loss on the downlink and no manual refresh after being offline.
 *  5. Receivers send a cumulative ack{upTo}. The server stores it as the user's
 *     delivery cursor and tells the other members (delivery receipts ✓✓).
 *
 * Node runs this code on one thread and SQLite calls are synchronous, so the
 * "send backlog, then register for live pushes" step in openSession() happens
 * atomically: no message can slip in between and be missed or reordered.
 */
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { GENERAL_ID } from './db.js';
import { USERNAME_RE } from './auth.js';

export class ChatError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const DM_RE = /^dm:([a-z0-9_]{3,20})\|([a-z0-9_]{3,20})$/;

/** Canonical DM id for two users: sorted so both sides compute the same id. */
export function dmId(a, b) {
  return a < b ? `dm:${a}|${b}` : `dm:${b}|${a}`;
}

function rowToMsg(r) {
  return { t: 'msg', seq: r.seq, cid: r.cid, conv: r.conv_id, from: r.sender, ts: r.server_ts, cts: r.client_ts, text: r.body };
}

export class ChatService {
  constructor({ db, registry, metrics, log }) {
    this.db = db;
    this.registry = registry;
    this.metrics = metrics;
    this.log = log;
  }

  // ------------------------------------------------------------------ sessions

  /**
   * Called by a transport once the client is authenticated.
   * Sends welcome -> backlog (offline sync) -> synced, then registers the
   * session for live pushes. All in one synchronous block (see header).
   */
  openSession(session, since) {
    session.send({ t: 'welcome', sid: session.id, user: session.user, proto: session.proto, serverTime: Date.now() });

    const backlog = this.db.s.msgsSince.all(session.user, since);
    for (const row of backlog) session.send(rowToMsg(row));
    const upTo = backlog.length ? backlog[backlog.length - 1].seq : since;
    session.send({ t: 'synced', upTo, count: backlog.length });

    const cameOnline = this.registry.add(session);
    this.metrics.connOpen(session.proto, `${session.user}@${session.remote}`);
    if (cameOnline) this.registry.broadcast({ t: 'presence', user: session.user, online: true }, session.id);
    // Send the current presence list privately to the new session.
    for (const u of this.registry.onlineUsers()) {
      if (u !== session.user) session.send({ t: 'presence', user: u, online: true });
    }
  }

  /** Called by a transport when its connection is gone (any reason). Idempotent. */
  closeSession(session, reason) {
    session.close(reason);
    if (!this.registry.get(session.id)) return;
    const wentOffline = this.registry.remove(session);
    this.metrics.connClose(session.proto, `${session.user}@${session.remote}`, reason);
    if (wentOffline) this.registry.broadcast({ t: 'presence', user: session.user, online: false });
  }

  /**
   * Dispatch one validated client->server envelope.
   * @param reply function(env) used for direct answers. For WebSockets it is
   *        session.send; for HTTP it collects the answers into the POST response.
   */
  handle(session, env, reply) {
    switch (env.t) {
      case 'send':
        return this.handleSend(session, env, reply);
      case 'ack':
        return this.handleAck(session, env.upTo);
      case 'ping': {
        const pong = { t: 'pong', n: env.n, t0: env.t0, t1: Date.now() };
        if (env.pad !== undefined) pong.pad = env.pad;
        return reply(pong);
      }
      case 'bye':
        return this.closeSession(session, 'client said bye');
      case 'hello':
        return reply({ t: 'error', code: 'ALREADY_AUTHENTICATED', message: 'hello already received' });
      default:
        return reply({ t: 'error', code: 'UNSUPPORTED', message: `cannot handle ${env.t}` });
    }
  }

  // ------------------------------------------------------------------ send

  handleSend(session, env, reply) {
    const t0 = performance.now();
    const user = session.user;
    try {
      // 1. Duplicate? (retransmission of something we already stored)
      const existing = this.db.s.msgByCid.get(user, env.cid);
      if (existing) {
        reply({ t: 'sent', cid: env.cid, seq: existing.seq, ts: existing.server_ts, dup: true });
        return;
      }
      if (env.text.trim().length === 0) throw new ChatError('EMPTY', 'Message is empty');

      // 2. Authorisation: sender must be a member (DMs are created on first use).
      const members = this.#membersForSend(user, env.conv);

      // 3. Store. AUTOINCREMENT gives the global sequence number.
      const ts = Date.now();
      const r = this.db.s.insertMsg.run(env.conv, user, env.cid, env.text, env.cts, ts, session.proto);
      const seq = Number(r.lastInsertRowid);
      this.metrics.chatStored(session.proto);

      // 4. ACK to the sender, then fan out to every member's sessions
      //    (including the sender's *other* devices).
      reply({ t: 'sent', cid: env.cid, seq, ts, dup: false });
      const msg = { t: 'msg', seq, cid: env.cid, conv: env.conv, from: user, ts, cts: env.cts, text: env.text };
      const pushedAt = performance.now();
      this.registry.toUsers(members, msg, session.id, (s) => {
        s.pushTimes.set(seq, pushedAt);
        if (s.pushTimes.size > 5000) s.pushTimes.delete(s.pushTimes.keys().next().value);
      });
    } catch (err) {
      if (!(err instanceof ChatError)) throw err;
      reply({ t: 'error', code: err.code, ref: env.cid, message: err.message });
    } finally {
      this.metrics.processingMs(performance.now() - t0);
    }
  }

  /** Returns the member list of conv, creating DM conversations lazily. */
  #membersForSend(user, convId) {
    const dm = DM_RE.exec(convId);
    if (dm) {
      const [, a, b] = dm;
      if (a >= b) throw new ChatError('BAD_CONV', 'Malformed DM id');
      if (user !== a && user !== b) throw new ChatError('NOT_MEMBER', 'Not your conversation', 403);
      const other = user === a ? b : a;
      if (!this.db.s.getUser.get(other)) throw new ChatError('NO_USER', `User ${other} does not exist`, 404);
      if (!this.db.s.getConv.get(convId)) {
        const now = Date.now();
        this.db.tx(() => {
          this.db.s.insertConv.run(convId, 'dm', '', user, now);
          this.db.s.addMember.run(convId, a, now);
          this.db.s.addMember.run(convId, b, now);
        });
      }
      return [a, b];
    }
    if (!this.db.s.getConv.get(convId)) throw new ChatError('NO_CONV', 'Conversation does not exist', 404);
    if (!this.db.s.isMember.get(convId, user)) throw new ChatError('NOT_MEMBER', 'You are not a member of this group', 403);
    return this.db.s.membersOf.all(convId).map((m) => m.username);
  }

  // ------------------------------------------------------------------ ack / receipts

  handleAck(session, upToRaw) {
    const maxSeq = this.db.s.maxSeq.get().s;
    const upTo = Math.min(upToRaw, maxSeq); // cannot acknowledge the future
    const now = performance.now();

    // Delivery RTT samples for every live push this ACK covers.
    for (const [seq, t] of session.pushTimes) {
      if (seq > upTo) break; // Map keeps insertion order == seq order
      this.metrics.deliveryRtt(session.proto, now - t);
      session.pushTimes.delete(seq);
    }
    session.ackedSeq = Math.max(session.ackedSeq, upTo);

    const user = this.db.s.getUser.get(session.user);
    const prev = user.delivered_seq;
    if (upTo <= prev) return;
    this.db.s.setCursor.run(upTo, session.user, upTo);

    // Tell the other members of every conversation that got new messages.
    const convs = this.db.s.convsWithNewFromOthers.all(session.user, prev, upTo, session.user);
    for (const { conv_id } of convs) {
      const others = this.db.s.membersOf.all(conv_id).map((m) => m.username).filter((u) => u !== session.user);
      this.registry.toUsers(others, { t: 'receipt', conv: conv_id, user: session.user, upTo });
    }
  }

  // ------------------------------------------------------------------ REST helpers

  listUsers() {
    return this.db.s.listUsers.all().map((u) => ({
      username: u.username,
      displayName: u.display_name,
      online: this.registry.isOnline(u.username),
      deliveredSeq: u.delivered_seq,
    }));
  }

  conversationsOf(user) {
    return this.db.s.convsOfUser.all(user).map((c) => this.#convInfo(c));
  }

  #convInfo(c) {
    const members = this.db.s.membersOf.all(c.id);
    return {
      id: c.id,
      kind: c.kind,
      name: c.name,
      createdBy: c.created_by,
      members: members.map((m) => m.username),
      cursors: Object.fromEntries(members.map((m) => [m.username, m.delivered_seq])),
    };
  }

  #convEnvelope(id) {
    const c = this.db.s.getConv.get(id);
    return { t: 'conv', id: c.id, kind: c.kind, name: c.name, members: this.db.s.membersOf.all(id).map((m) => m.username) };
  }

  #checkMembers(list) {
    if (!Array.isArray(list)) throw new ChatError('BAD_MEMBERS', 'members must be a list');
    const out = [...new Set(list.map((m) => String(m).toLowerCase()))];
    for (const m of out) {
      if (!USERNAME_RE.test(m) || !this.db.s.getUser.get(m)) throw new ChatError('NO_USER', `Unknown user ${m}`, 404);
    }
    return out;
  }

  createGroup(creator, nameRaw, membersRaw) {
    const name = String(nameRaw || '').trim();
    if (!name || name.length > 40 || /[\r\n]/.test(name)) throw new ChatError('BAD_NAME', 'Group name must be 1-40 characters');
    const members = this.#checkMembers(membersRaw || []).filter((m) => m !== creator);
    const id = `g:${crypto.randomBytes(6).toString('base64url')}`;
    const now = Date.now();
    this.db.tx(() => {
      this.db.s.insertConv.run(id, 'group', name, creator, now);
      for (const m of [creator, ...members]) this.db.s.addMember.run(id, m, now);
    });
    const env = this.#convEnvelope(id);
    this.registry.toUsers(env.members, env);
    this.log(`group "${name}" (${id}) created by ${creator} with ${env.members.join(', ')}`);
    return this.#convInfo(this.db.s.getConv.get(id));
  }

  addMembers(user, convId, membersRaw) {
    const c = this.#groupForMember(user, convId);
    if (c.id === GENERAL_ID) throw new ChatError('GENERAL', 'Everybody is already in General');
    const members = this.#checkMembers(membersRaw);
    const now = Date.now();
    this.db.tx(() => members.forEach((m) => this.db.s.addMember.run(convId, m, now)));
    const env = this.#convEnvelope(convId);
    this.registry.toUsers(env.members, env);
    return this.#convInfo(c);
  }

  leaveGroup(user, convId) {
    const c = this.#groupForMember(user, convId);
    if (c.id === GENERAL_ID) throw new ChatError('GENERAL', 'You cannot leave General');
    this.db.s.removeMember.run(convId, user);
    const env = this.#convEnvelope(convId);
    this.registry.toUsers(env.members, env);
    this.registry.toUsers([user], { ...env, removed: true });
  }

  #groupForMember(user, convId) {
    const c = this.db.s.getConv.get(String(convId));
    if (!c || c.kind !== 'group') throw new ChatError('NO_CONV', 'Group not found', 404);
    if (!this.db.s.isMember.get(c.id, user)) throw new ChatError('NOT_MEMBER', 'Not a member', 403);
    return c;
  }

  /** Older messages of one conversation (pagination / newly joined groups). */
  history(user, convId, before, limit) {
    if (!this.db.s.isMember.get(convId, user)) throw new ChatError('NOT_MEMBER', 'Not a member', 403);
    const rows = this.db.s.history.all(convId, before || Number.MAX_SAFE_INTEGER, Math.min(limit || 200, 1000));
    return rows.reverse().map(rowToMsg);
  }

  stats() {
    return {
      storedMessages: this.db.s.countMsgs.get().n,
      registeredUsers: this.db.s.countUsers.get().n,
      lastSeq: this.db.s.maxSeq.get().s,
      onlineUsers: this.registry.onlineUsers(),
      sessions: this.registry.all().map((s) => ({
        user: s.user,
        proto: s.proto,
        remote: s.remote,
        since: s.connectedAt,
        ackedSeq: s.ackedSeq,
      })),
    };
  }
}
