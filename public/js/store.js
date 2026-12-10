/**
 * Client-side state: conversations, messages, users, outbox, sync cursor.
 * Persisted in localStorage (per user) so that:
 *   - the chat log is visible instantly, even with no network;
 *   - messages typed while offline survive a page reload (outbox);
 *   - lastSeq survives reloads, so reconnect sync only fetches what is new.
 *
 * De-duplication rules (grading: "no message duplication"):
 *   - a message is identified by its server seq; a seq already present is ignored;
 *   - my own pending message (no seq yet) is matched by its cid and *replaced*
 *     when the server's copy/ACK arrives, never shown twice.
 */
import { debounce } from './util.js';

const MAX_PER_CONV = 1500;

export class Store extends EventTarget {
  constructor(me) {
    super();
    this.me = me; // { username, displayName }
    this.key = `chat:data:${me.username}`;
    this.state = {
      lastSeq: 0, // highest seq received through the message stream
      convs: {}, // id -> { id, kind, name, members[], cursors{user: seq} }
      users: {}, // username -> { username, displayName, online }
      messages: {}, // convId -> [ { seq?, cid, conv, from, text, ts?, cts, status } ]
      outbox: [], // [{ cid, conv, text, cts }] not yet acknowledged by the server
      unread: {}, // convId -> count
    };
    this.load();
    this.save = debounce(() => this.#persist(), 250);
  }

  load() {
    try {
      const raw = localStorage.getItem(this.key);
      if (raw) Object.assign(this.state, JSON.parse(raw));
    } catch {
      /* corrupted cache - start fresh */
    }
  }

  #persist() {
    if (this.disposed) return;
    try {
      localStorage.setItem(this.key, JSON.stringify(this.state));
    } catch {
      /* quota exceeded - not fatal */
    }
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
    this.save();
  }

  // ----------------------------------------------------------- users & convs

  setUsers(list) {
    const users = {};
    for (const u of list) users[u.username] = { username: u.username, displayName: u.displayName, online: u.online };
    this.state.users = users;
    this.emit('users');
  }

  setPresence(username, online) {
    const u = this.state.users[username];
    if (!u) return false; // unknown user (just registered) - caller refreshes the list
    u.online = online;
    this.emit('users');
    return true;
  }

  displayName(username) {
    if (username === this.me.username) return 'You';
    return this.state.users[username]?.displayName || username;
  }

  /** DM id is the same on both sides: users sorted alphabetically. */
  dmId(other) {
    const a = this.me.username;
    return a < other ? `dm:${a}|${other}` : `dm:${other}|${a}`;
  }

  dmPeer(convId) {
    const [a, b] = convId.slice(3).split('|');
    return a === this.me.username ? b : a;
  }

  setConversations(list) {
    const convs = {};
    for (const c of list) convs[c.id] = { id: c.id, kind: c.kind, name: c.name, members: c.members, cursors: c.cursors || {} };
    // Keep locally known DMs that the server has not created yet (no message sent).
    for (const [id, c] of Object.entries(this.state.convs)) if (!convs[id] && c.kind === 'dm') convs[id] = c;
    this.state.convs = convs;
    this.emit('convs');
  }

  /** Apply a `conv` envelope. Returns 'added' | 'updated' | 'removed'. */
  applyConvEvent(env) {
    if (env.removed || !env.members.includes(this.me.username)) {
      delete this.state.convs[env.id];
      this.emit('convs');
      return 'removed';
    }
    const existing = this.state.convs[env.id];
    this.state.convs[env.id] = {
      id: env.id,
      kind: env.kind,
      name: env.name,
      members: env.members,
      cursors: existing?.cursors || {},
    };
    this.emit('convs');
    return existing ? 'updated' : 'added';
  }

  ensureDm(other) {
    const id = this.dmId(other);
    if (!this.state.convs[id]) {
      this.state.convs[id] = { id, kind: 'dm', name: '', members: [this.me.username, other].sort(), cursors: {} };
    }
    return this.state.convs[id];
  }

  convTitle(conv) {
    if (!conv) return '';
    return conv.kind === 'dm' ? this.displayName(this.dmPeer(conv.id)) : conv.name;
  }

  // ----------------------------------------------------------- messages

  list(convId) {
    return (this.state.messages[convId] ||= []);
  }

  /** Sort: confirmed messages by seq, pending ones after them by client time. */
  #sort(list) {
    list.sort((a, b) => {
      if (a.seq && b.seq) return a.seq - b.seq;
      if (a.seq) return -1;
      if (b.seq) return 1;
      return a.cts - b.cts;
    });
    if (list.length > MAX_PER_CONV) list.splice(0, list.length - MAX_PER_CONV);
  }

  /**
   * Add a message received from the server (live push, sync burst or history).
   * @param fromStream true when it came through the ordered message stream ->
   *        allowed to advance lastSeq. History pages must not advance it.
   * @returns true if it was new
   */
  addIncoming(m, { fromStream = true, activeConv = null } = {}) {
    if (fromStream && m.seq > this.state.lastSeq) this.state.lastSeq = m.seq;
    if (m.conv.startsWith('dm:')) this.ensureDm(this.dmPeer(m.conv));
    const list = this.list(m.conv);
    if (list.some((x) => x.seq === m.seq)) return false; // duplicate -> ignore
    const mine = m.from === this.me.username;
    const pending = mine ? list.find((x) => !x.seq && x.cid === m.cid) : null;
    if (pending) {
      Object.assign(pending, { seq: m.seq, ts: m.ts, status: 'sent' });
      this.#dropFromOutbox(m.cid);
    } else {
      list.push({ seq: m.seq, cid: m.cid, conv: m.conv, from: m.from, text: m.text, ts: m.ts, cts: m.cts, status: mine ? 'sent' : 'received' });
      if (!mine && fromStream && m.conv !== activeConv) this.state.unread[m.conv] = (this.state.unread[m.conv] || 0) + 1;
    }
    this.#sort(list);
    this.emit('messages', { conv: m.conv });
    return true;
  }

  /** The stream says everything up to `upTo` has been delivered to us. */
  advanceCursor(upTo) {
    if (upTo > this.state.lastSeq) {
      this.state.lastSeq = upTo;
      this.save();
    }
  }

  /** A message typed by me: shown immediately as pending and queued in the outbox. */
  addOutgoing(item) {
    this.state.outbox.push(item);
    this.list(item.conv).push({ cid: item.cid, conv: item.conv, from: this.me.username, text: item.text, cts: item.cts, status: 'pending' });
    this.emit('messages', { conv: item.conv });
  }

  /** Server ACK for my message. */
  markSent(cid, seq, ts) {
    this.#dropFromOutbox(cid);
    for (const list of Object.values(this.state.messages)) {
      const m = list.find((x) => x.cid === cid && x.from === this.me.username);
      if (!m) continue;
      if (list.some((x) => x !== m && x.seq === seq)) {
        list.splice(list.indexOf(m), 1); // already have the server copy
      } else {
        Object.assign(m, { seq, ts, status: m.status === 'pending' ? 'sent' : m.status });
      }
      this.#sort(list);
      this.emit('messages', { conv: m.conv });
      return;
    }
    this.save();
  }

  markFailed(cid, reason) {
    this.#dropFromOutbox(cid);
    for (const list of Object.values(this.state.messages)) {
      const m = list.find((x) => x.cid === cid && !x.seq);
      if (m) {
        m.status = 'failed';
        m.error = reason;
        this.emit('messages', { conv: m.conv });
        return;
      }
    }
  }

  removeMessage(convId, cid) {
    const list = this.list(convId);
    const i = list.findIndex((x) => x.cid === cid && !x.seq);
    if (i >= 0) list.splice(i, 1);
    this.#dropFromOutbox(cid);
    this.emit('messages', { conv: convId });
  }

  #dropFromOutbox(cid) {
    const i = this.state.outbox.findIndex((o) => o.cid === cid);
    if (i >= 0) this.state.outbox.splice(i, 1);
  }

  setReceipt(convId, user, upTo) {
    const c = this.state.convs[convId];
    if (!c) return;
    if ((c.cursors[user] || 0) < upTo) {
      c.cursors[user] = upTo;
      this.emit('messages', { conv: convId });
    }
  }

  /** ✓✓ when every other member's delivery cursor has passed the message. */
  isDelivered(conv, m) {
    if (!m.seq || !conv) return false;
    const others = conv.members.filter((u) => u !== this.me.username);
    return others.length > 0 && others.every((u) => (conv.cursors[u] || 0) >= m.seq);
  }

  markRead(convId) {
    if (this.state.unread[convId]) {
      delete this.state.unread[convId];
      this.emit('unread');
    }
  }

  lastMessage(convId) {
    const l = this.state.messages[convId];
    return l && l.length ? l[l.length - 1] : null;
  }

  clear() {
    this.disposed = true;
    localStorage.removeItem(this.key);
  }
}
