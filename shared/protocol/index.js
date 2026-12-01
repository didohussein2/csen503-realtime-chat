/**
 * Protocol registry. The three application-layer protocols of the project:
 *
 *  id         transport                     encoding        WebSocket sub-protocol
 *  ---------  ----------------------------  --------------  ----------------------
 *  ws-json    WebSocket (full duplex)       JSON            "chat.json.v1"
 *  ws-lcp     WebSocket (full duplex)       LCP/1 (custom)  "chat.lcp.v1"
 *  http-sse   HTTP POST up + SSE down       JSON            (none - plain HTTP)
 */
import { JsonCodec } from './json-codec.js';
import { LcpCodec } from './lcp-codec.js';

export * from './schema.js';
export { JsonCodec, LcpCodec };

export const PROTOCOLS = {
  'ws-json': { id: 'ws-json', label: 'WebSocket + JSON', codec: JsonCodec, subprotocol: 'chat.json.v1' },
  'ws-lcp': { id: 'ws-lcp', label: 'WebSocket + LCP (custom)', codec: LcpCodec, subprotocol: 'chat.lcp.v1' },
  'http-sse': { id: 'http-sse', label: 'HTTP POST + Server-Sent Events', codec: JsonCodec, subprotocol: null },
};

/** WebSocket sub-protocol header value -> protocol id. */
export function protocolBySubprotocol(sub) {
  return Object.values(PROTOCOLS).find((p) => p.subprotocol === sub) || null;
}
