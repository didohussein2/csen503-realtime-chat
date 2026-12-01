/**
 * Persistence layer (SQLite via Node's built-in `node:sqlite` module, so there
 * is no native dependency to compile).
 *
 * Why SQLite:
 *  - single file on the server laptop, survives restarts (additional feature #1:
 *    persistent storage + full history on any device);
 *  - `messages.seq INTEGER PRIMARY KEY AUTOINCREMENT` gives us a strictly
 *    increasing global sequence number, which is the backbone of offline sync,
 *    loss detection and de-duplication;
 *  - the UNIQUE(sender, cid) constraint makes "send" idempotent: a retransmitted
 *    message can never be stored twice.
 *
 * All statements are prepared once and reused. Node is single-threaded and
 * node:sqlite is synchronous, so each request runs its DB work atomically
 * with respect to other requests (no interleaving inside one handler).
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  username      TEXT PRIMARY KEY,              -- lowercase login name, immutable
  display_name  TEXT NOT NULL,
  pass_salt     TEXT NOT NULL,
  pass_hash     TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  delivered_seq INTEGER NOT NULL DEFAULT 0     -- delivery cursor (highest seq acked by any of the user's devices)
);

CREATE TABLE IF NOT EXISTS sessions (           -- login tokens (one per device)
  token      TEXT PRIMARY KEY,
  username   TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  last_seen  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS conversations (
  id         TEXT PRIMARY KEY,                 -- 'dm:alice|bob' or 'g:<id>'
  kind       TEXT NOT NULL CHECK (kind IN ('dm', 'group')),
  name       TEXT NOT NULL,
  created_by TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS members (
  conv_id   TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  username  TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (conv_id, username)
);
CREATE INDEX IF NOT EXISTS idx_members_user ON members(username);

CREATE TABLE IF NOT EXISTS messages (
  seq       INTEGER PRIMARY KEY AUTOINCREMENT, -- global, strictly increasing
  conv_id   TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender    TEXT NOT NULL REFERENCES users(username),
  cid       TEXT NOT NULL,                     -- client-generated id
  body      TEXT NOT NULL,
  client_ts INTEGER NOT NULL,
  server_ts INTEGER NOT NULL,
  proto     TEXT NOT NULL,                     -- protocol it arrived on (for statistics)
  UNIQUE (sender, cid)                         -- idempotent send => no duplicates
);
CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conv_id, seq);
`;

export const GENERAL_ID = 'g:general';

export class Database {
  constructor(dbPath) {
    if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(SCHEMA);
    this.#prepare();
    this.ensureGeneral();
  }

  #prepare() {
    const p = (sql) => this.db.prepare(sql);
    this.s = {
      insertUser: p(`INSERT INTO users (username, display_name, pass_salt, pass_hash, created_at) VALUES (?, ?, ?, ?, ?)`),
      getUser: p(`SELECT * FROM users WHERE username = ?`),
      listUsers: p(`SELECT username, display_name, delivered_seq FROM users ORDER BY username`),
      setCursor: p(`UPDATE users SET delivered_seq = ? WHERE username = ? AND delivered_seq < ?`),

      insertSession: p(`INSERT INTO sessions (token, username, created_at, last_seen) VALUES (?, ?, ?, ?)`),
      getSession: p(`SELECT * FROM sessions WHERE token = ?`),
      touchSession: p(`UPDATE sessions SET last_seen = ? WHERE token = ?`),
      deleteSession: p(`DELETE FROM sessions WHERE token = ?`),

      insertConv: p(`INSERT OR IGNORE INTO conversations (id, kind, name, created_by, created_at) VALUES (?, ?, ?, ?, ?)`),
      getConv: p(`SELECT * FROM conversations WHERE id = ?`),
      convsOfUser: p(`SELECT c.* FROM conversations c JOIN members m ON m.conv_id = c.id WHERE m.username = ? ORDER BY c.created_at`),
      addMember: p(`INSERT OR IGNORE INTO members (conv_id, username, joined_at) VALUES (?, ?, ?)`),
      removeMember: p(`DELETE FROM members WHERE conv_id = ? AND username = ?`),
      membersOf: p(`SELECT m.username, u.delivered_seq FROM members m JOIN users u ON u.username = m.username WHERE m.conv_id = ? ORDER BY m.username`),
      isMember: p(`SELECT 1 AS ok FROM members WHERE conv_id = ? AND username = ?`),

      insertMsg: p(`INSERT INTO messages (conv_id, sender, cid, body, client_ts, server_ts, proto) VALUES (?, ?, ?, ?, ?, ?, ?)`),
      msgByCid: p(`SELECT * FROM messages WHERE sender = ? AND cid = ?`),
      // Everything the user is allowed to see that is newer than `since`, oldest first.
      msgsSince: p(`SELECT m.* FROM messages m JOIN members mb ON mb.conv_id = m.conv_id AND mb.username = ?
                    WHERE m.seq > ? ORDER BY m.seq`),
      history: p(`SELECT * FROM messages WHERE conv_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?`),
      // Conversations that contain messages from other people in (from, to] - used for delivery receipts.
      convsWithNewFromOthers: p(`SELECT DISTINCT m.conv_id FROM messages m JOIN members mb ON mb.conv_id = m.conv_id AND mb.username = ?
                                 WHERE m.seq > ? AND m.seq <= ? AND m.sender <> ?`),
      maxSeq: p(`SELECT COALESCE(MAX(seq), 0) AS s FROM messages`),
      countMsgs: p(`SELECT COUNT(*) AS n FROM messages`),
      countUsers: p(`SELECT COUNT(*) AS n FROM users`),
    };
  }

  /** Run fn inside a transaction (all-or-nothing). */
  tx(fn) {
    this.db.exec('BEGIN');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  ensureGeneral() {
    this.s.insertConv.run(GENERAL_ID, 'group', 'General', null, Date.now());
  }

  close() {
    this.db.close();
  }
}
