/**
 * WebSocket transport for Protocol 1 (WS-JSON) and Protocol 2 (WS-LCP).
 * The browser opens one TCP connection to ws://<server>/ws and asks for the
 * application protocol with the Sec-WebSocket-Protocol header.
 *
 * Interface shared with SseTransport (so ChatConnection does not care which
 * one it uses):
 *   connect({ token, since, onEnvelope, onClose })
 *   send(envelope) -> Promise (rejects if it could not be written)
 *   close()
 */
import { C2S, S2C } from '/shared/protocol/index.js';

export class WsTransport {
  constructor(protocol) {
    this.protocol = protocol; // entry of PROTOCOLS
    this.codec = protocol.codec;
    this.ws = null;
  }

  connect({ token, since, onEnvelope, onClose }) {
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${scheme}://${location.host}/ws`, [this.protocol.subprotocol]);
    this.ws = ws;
    let closed = false;
    const finish = (reason) => {
      if (closed) return;
      closed = true;
      onClose(reason);
    };

    ws.onopen = () => {
      const client = navigator.userAgent.replace(/[\r\n]/g, ' ').slice(0, 150);
      ws.send(this.codec.encode({ t: 'hello', token, since, client }, C2S));
    };
    ws.onmessage = (e) => {
      let env;
      try {
        env = this.codec.decode(e.data, S2C);
      } catch (err) {
        console.warn('Dropped malformed frame from server:', err.message);
        return;
      }
      onEnvelope(env);
    };
    ws.onclose = (e) => finish(`socket closed (${e.code}${e.reason ? ` ${e.reason}` : ''})`);
    ws.onerror = () => finish('socket error');
  }

  send(env) {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('not connected'));
    ws.send(this.codec.encode(env, C2S));
    return Promise.resolve();
  }

  close() {
    if (this.ws) {
      this.ws.onclose = this.ws.onmessage = this.ws.onerror = null;
      try {
        this.ws.close(1000, 'client closing');
      } catch {
        /* ignore */
      }
      this.ws = null;
    }
  }
}
