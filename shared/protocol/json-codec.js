/**
 * Protocol 1 - "WS-JSON": one JSON object per WebSocket text frame.
 * Also used as the payload format of Protocol 3 (HTTP/SSE).
 *
 * Wire example (client -> server):
 *   {"t":"send","cid":"k3j9x...","conv":"g:general","cts":1764450000000,"text":"hi"}
 */
import { validate, ProtocolError } from './schema.js';

export const JsonCodec = {
  name: 'json',

  /** Envelope -> string. Validates first so we never emit a bad frame. */
  encode(env, dir) {
    return JSON.stringify(validate(env, dir));
  },

  /** String -> envelope. Throws ProtocolError on malformed input. */
  decode(frame, dir) {
    if (typeof frame !== 'string') throw new ProtocolError('JSON frame must be text');
    let obj;
    try {
      obj = JSON.parse(frame);
    } catch {
      throw new ProtocolError('invalid JSON');
    }
    return validate(obj, dir);
  },
};
