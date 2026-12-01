/**
 * Message schema shared by the server and the browser client.
 *
 * Every application-layer protocol in this project (WS-JSON, WS-LCP and
 * HTTP/SSE) carries exactly the same logical messages ("envelopes").
 * Only the *encoding* on the wire differs. This file is the single source of
 * truth for which message types exist, which direction they travel in, and
 * which fields each one carries. Both codecs validate against it, so a frame
 * that does not match the schema is rejected before it reaches the chat logic.
 *
 * An envelope is a flat object: { t: '<type>', ...fields }.
 * Field types:
 *   'str'  - UTF-8 string without line breaks (max 200 chars)
 *   'int'  - non-negative safe integer
 *   'bool' - true / false
 *   'list' - array of 'str'
 *   'body' - free text (may contain newlines, max MAX_TEXT chars). At most one
 *            per type; LCP puts it in the frame body instead of a header.
 * A trailing '?' marks the field as optional.
 */

export const PROTOCOL_VERSION = 1;
export const MAX_TEXT = 4000;
export const MAX_STR = 200;

/** Direction constants. */
export const C2S = 'c2s'; // client -> server
export const S2C = 's2c'; // server -> client

export const MESSAGE_TYPES = {
  // ---------- client -> server ----------
  /** First frame on a WebSocket: authenticate and ask for missed messages. */
  hello: { dir: C2S, fields: { token: 'str', since: 'int', client: 'str?' } },
  /** Send a chat message. cid is a client-generated unique id (dedup key). */
  send: { dir: C2S, fields: { cid: 'str', conv: 'str', cts: 'int', text: 'body' } },
  /** Cumulative delivery acknowledgement: "I have every message up to seq upTo". */
  ack: { dir: C2S, fields: { upTo: 'int' } },
  /** Application-level ping, used for RTT measurement and dead-link detection. */
  ping: { dir: C2S, fields: { n: 'int', t0: 'int', pad: 'body?' } },
  /** Graceful goodbye before closing. */
  bye: { dir: C2S, fields: {} },

  // ---------- server -> client ----------
  /** Reply to hello: the session is authenticated. */
  welcome: { dir: S2C, fields: { sid: 'str', user: 'str', proto: 'str', serverTime: 'int' } },
  /** A stored chat message (live push or part of a sync burst). */
  msg: {
    dir: S2C,
    fields: { seq: 'int', cid: 'str', conv: 'str', from: 'str', ts: 'int', cts: 'int', text: 'body' },
  },
  /** Acknowledgement to the sender: the message was stored with this seq. */
  sent: { dir: S2C, fields: { cid: 'str', seq: 'int', ts: 'int', dup: 'bool' } },
  /** End of the offline-sync burst that follows hello. */
  synced: { dir: S2C, fields: { upTo: 'int', count: 'int' } },
  /** Another member's delivery cursor advanced in a conversation. */
  receipt: { dir: S2C, fields: { conv: 'str', user: 'str', upTo: 'int' } },
  /** A user came online or went offline. */
  presence: { dir: S2C, fields: { user: 'str', online: 'bool' } },
  /** A conversation was created/changed (group created, members changed). */
  conv: {
    dir: S2C,
    fields: { id: 'str', kind: 'str', name: 'str', members: 'list', removed: 'bool?' },
  },
  /** Reply to ping. t1 = server time when the ping was processed. */
  pong: { dir: S2C, fields: { n: 'int', t0: 'int', t1: 'int', pad: 'body?' } },
  /** Something went wrong with a request. ref = cid of the failed send, if any. */
  error: { dir: S2C, fields: { code: 'str', ref: 'str?', message: 'body' } },
};

/** Error thrown for any malformed / invalid frame. */
export class ProtocolError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProtocolError';
  }
}

/** Parse 'str?' into { base: 'str', optional: true }. */
export function parseFieldType(spec) {
  const optional = spec.endsWith('?');
  return { base: optional ? spec.slice(0, -1) : spec, optional };
}

/** Name of the 'body' field of a type (or null). */
export function bodyFieldOf(type) {
  const def = MESSAGE_TYPES[type];
  if (!def) return null;
  for (const [name, spec] of Object.entries(def.fields)) {
    if (parseFieldType(spec).base === 'body') return name;
  }
  return null;
}

function checkValue(type, name, base, v) {
  const where = `${type}.${name}`;
  switch (base) {
    case 'str':
      if (typeof v !== 'string') throw new ProtocolError(`${where} must be a string`);
      if (v.length > MAX_STR) throw new ProtocolError(`${where} too long`);
      if (/[\r\n]/.test(v)) throw new ProtocolError(`${where} must not contain line breaks`);
      return v;
    case 'body':
      if (typeof v !== 'string') throw new ProtocolError(`${where} must be a string`);
      if (v.length > MAX_TEXT) throw new ProtocolError(`${where} longer than ${MAX_TEXT} chars`);
      return v;
    case 'int':
      if (!Number.isSafeInteger(v) || v < 0) throw new ProtocolError(`${where} must be a non-negative integer`);
      return v;
    case 'bool':
      if (typeof v !== 'boolean') throw new ProtocolError(`${where} must be a boolean`);
      return v;
    case 'list':
      if (!Array.isArray(v)) throw new ProtocolError(`${where} must be a list`);
      if (v.length > 256) throw new ProtocolError(`${where} has too many items`);
      return v.map((item, i) => checkValue(type, `${name}[${i}]`, 'str', item));
    default:
      throw new ProtocolError(`unknown field type ${base}`);
  }
}

/**
 * Validate an envelope against the schema.
 * Returns a clean copy (only known fields) or throws ProtocolError.
 * @param {object} env  envelope { t, ...fields }
 * @param {string} [expectedDir]  C2S or S2C - reject frames travelling the wrong way
 */
export function validate(env, expectedDir) {
  if (env === null || typeof env !== 'object' || Array.isArray(env)) {
    throw new ProtocolError('envelope must be an object');
  }
  const def = MESSAGE_TYPES[env.t];
  if (!def) throw new ProtocolError(`unknown message type "${env.t}"`);
  if (expectedDir && def.dir !== expectedDir) {
    throw new ProtocolError(`"${env.t}" is not allowed in direction ${expectedDir}`);
  }
  const out = { t: env.t };
  for (const [name, spec] of Object.entries(def.fields)) {
    const { base, optional } = parseFieldType(spec);
    const v = env[name];
    if (v === undefined || v === null) {
      if (optional) continue;
      throw new ProtocolError(`${env.t}.${name} is required`);
    }
    out[name] = checkValue(env.t, name, base, v);
  }
  for (const key of Object.keys(env)) {
    if (key !== 't' && !(key in def.fields)) throw new ProtocolError(`${env.t}: unknown field "${key}"`);
  }
  return out;
}
