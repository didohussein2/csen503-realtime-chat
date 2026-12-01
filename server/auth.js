/**
 * User registration / login (additional feature #1, part 1).
 *
 *  - Passwords are never stored: we keep a random 16-byte salt and the
 *    scrypt(password, salt) hash (memory-hard KDF, built into Node's crypto).
 *  - Comparison uses timingSafeEqual so response time does not leak how many
 *    bytes matched.
 *  - A successful login returns a random 32-byte token (one per device). The
 *    token is then presented in `hello` (WebSocket) or as a Bearer header / query
 *    parameter (HTTP/SSE).
 */
import crypto from 'node:crypto';
import { GENERAL_ID } from './db.js';

export const USERNAME_RE = /^[a-z0-9_]{3,20}$/;

export class AuthError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function hashPassword(password, saltHex) {
  return crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), 32).toString('hex');
}

export class Auth {
  constructor(db) {
    this.db = db;
  }

  register(usernameRaw, password, displayNameRaw) {
    const username = String(usernameRaw || '').trim().toLowerCase();
    const displayName = String(displayNameRaw || '').trim().slice(0, 30) || username;
    if (!USERNAME_RE.test(username)) {
      throw new AuthError('BAD_USERNAME', 'Username must be 3-20 characters: a-z, 0-9 or _');
    }
    if (typeof password !== 'string' || password.length < 4 || password.length > 100) {
      throw new AuthError('BAD_PASSWORD', 'Password must be 4-100 characters');
    }
    if (/[\r\n]/.test(displayName)) throw new AuthError('BAD_NAME', 'Invalid display name');
    if (this.db.s.getUser.get(username)) throw new AuthError('TAKEN', 'Username already taken', 409);

    const salt = crypto.randomBytes(16).toString('hex');
    const now = Date.now();
    this.db.tx(() => {
      this.db.s.insertUser.run(username, displayName, salt, hashPassword(password, salt), now);
      // Every user joins the "General" group automatically.
      this.db.s.addMember.run(GENERAL_ID, username, now);
    });
    return this.#newToken(username);
  }

  login(usernameRaw, password) {
    const username = String(usernameRaw || '').trim().toLowerCase();
    const user = this.db.s.getUser.get(username);
    // Hash even when the user does not exist so timing does not reveal valid usernames.
    const salt = user ? user.pass_salt : '00'.repeat(16);
    const hash = Buffer.from(hashPassword(String(password ?? ''), salt), 'hex');
    const expected = Buffer.from(user ? user.pass_hash : '00'.repeat(32), 'hex');
    if (!user || !crypto.timingSafeEqual(hash, expected)) {
      throw new AuthError('BAD_LOGIN', 'Wrong username or password', 401);
    }
    return this.#newToken(username);
  }

  #newToken(username) {
    const token = crypto.randomBytes(32).toString('base64url');
    const now = Date.now();
    this.db.s.insertSession.run(token, username, now, now);
    const u = this.db.s.getUser.get(username);
    return { token, user: { username: u.username, displayName: u.display_name } };
  }

  /** token -> username, or null if invalid. */
  verify(token) {
    if (typeof token !== 'string' || token.length < 10 || token.length > 100) return null;
    const row = this.db.s.getSession.get(token);
    if (!row) return null;
    this.db.s.touchSession.run(Date.now(), token);
    return row.username;
  }

  logout(token) {
    this.db.s.deleteSession.run(token);
  }
}
