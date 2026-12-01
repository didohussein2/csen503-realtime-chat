/**
 * Protocol 2 - "LCP/1" (Line Chat Protocol), our custom-designed text protocol.
 * Carried in WebSocket text frames, one LCP frame per WebSocket frame.
 *
 * Grammar (inspired by HTTP / STOMP headers):
 *
 *   frame    = start-line LF *( header LF ) LF [ body ]
 *   start    = "LCP/1" SP TYPE            ; TYPE is the message type in UPPER case
 *   header   = name ":" SP value           ; one header per non-body field
 *   body     = *OCTET                      ; raw text of the 'body' field (no escaping)
 *
 * Value encoding:
 *   int  -> decimal digits             bool -> "1" / "0"
 *   str  -> text with '%', CR, LF percent-escaped (%25 %0D %0A)
 *   list -> items joined by "," ; each item also escapes "," as %2C
 *
 * Example (client -> server):
 *   LCP/1 SEND
 *   cid: k3j9x...
 *   conv: g:general
 *   cts: 1764450000000
 *
 *   hi there
 *
 * Design choices:
 *  - Headers are human-readable (easy to debug with a packet capture).
 *  - The message text is sent raw in the body, so it needs no escaping at all
 *    (JSON must escape quotes, backslashes, newlines and control chars).
 *  - The type is on the first line, so a receiver can dispatch before parsing headers.
 */
import {
  MESSAGE_TYPES,
  ProtocolError,
  bodyFieldOf,
  parseFieldType,
  validate,
} from './schema.js';

const MAGIC = 'LCP/1';

function escapeValue(s, inList) {
  let out = s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  if (inList) out = out.replace(/,/g, '%2C');
  return out;
}

function unescapeValue(s) {
  // Only the 4 escapes we produce are legal; anything else is a protocol error.
  return s.replace(/%(25|0D|0A|2C)/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function encodeValue(base, v) {
  switch (base) {
    case 'int':
      return String(v);
    case 'bool':
      return v ? '1' : '0';
    case 'str':
      return escapeValue(v, false);
    case 'list':
      return v.map((item) => escapeValue(item, true)).join(',');
    default:
      throw new ProtocolError(`cannot encode ${base} as header`);
  }
}

function decodeValue(type, name, base, raw) {
  switch (base) {
    case 'int':
      if (!/^\d{1,16}$/.test(raw)) throw new ProtocolError(`${type}.${name}: bad integer`);
      return Number(raw);
    case 'bool':
      if (raw !== '0' && raw !== '1') throw new ProtocolError(`${type}.${name}: bad boolean`);
      return raw === '1';
    case 'str':
      return unescapeValue(raw);
    case 'list':
      return raw === '' ? [] : raw.split(',').map(unescapeValue);
    default:
      throw new ProtocolError(`${type}.${name}: unexpected header`);
  }
}

export const LcpCodec = {
  name: 'lcp',

  encode(env, dir) {
    const clean = validate(env, dir);
    const def = MESSAGE_TYPES[clean.t];
    const bodyField = bodyFieldOf(clean.t);
    const lines = [`${MAGIC} ${clean.t.toUpperCase()}`];
    for (const [name, spec] of Object.entries(def.fields)) {
      const { base } = parseFieldType(spec);
      if (base === 'body' || clean[name] === undefined) continue;
      lines.push(`${name}: ${encodeValue(base, clean[name])}`);
    }
    // Empty line separates headers from body (always present, even with no body).
    const body = bodyField && clean[bodyField] !== undefined ? clean[bodyField] : '';
    // A body-less optional field is distinguished from an empty body with the
    // "body" header flag, so optional bodies round-trip exactly.
    if (bodyField && clean[bodyField] !== undefined && parseFieldType(def.fields[bodyField]).optional) {
      lines.push('has-body: 1');
    }
    return `${lines.join('\n')}\n\n${body}`;
  },

  decode(frame, dir) {
    if (typeof frame !== 'string') throw new ProtocolError('LCP frame must be text');
    const sep = frame.indexOf('\n\n');
    if (sep < 0) throw new ProtocolError('LCP frame has no header terminator');
    const head = frame.slice(0, sep).split('\n');
    const body = frame.slice(sep + 2);

    const start = head[0].split(' ');
    if (start.length !== 2 || start[0] !== MAGIC) throw new ProtocolError('bad LCP start line');
    const type = start[1].toLowerCase();
    const def = MESSAGE_TYPES[type];
    if (!def) throw new ProtocolError(`unknown LCP type ${start[1]}`);

    const env = { t: type };
    let hasBodyFlag = false;
    for (let i = 1; i < head.length; i++) {
      const line = head[i];
      const colon = line.indexOf(': ');
      if (colon <= 0) throw new ProtocolError(`bad LCP header line "${line.slice(0, 40)}"`);
      const name = line.slice(0, colon);
      const raw = line.slice(colon + 2);
      if (name === 'has-body') {
        hasBodyFlag = raw === '1';
        continue;
      }
      const spec = def.fields[name];
      if (!spec) throw new ProtocolError(`${type}: unknown header "${name}"`);
      if (name in env) throw new ProtocolError(`${type}: duplicate header "${name}"`);
      env[name] = decodeValue(type, name, parseFieldType(spec).base, raw);
    }

    const bodyField = bodyFieldOf(type);
    if (bodyField) {
      const optional = parseFieldType(def.fields[bodyField]).optional;
      if (!optional || hasBodyFlag || body.length > 0) env[bodyField] = body;
    } else if (body.length > 0) {
      throw new ProtocolError(`${type} must not have a body`);
    }
    return validate(env, dir);
  },
};
