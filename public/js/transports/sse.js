/**
 * HTTP transport for Protocol 3 (HTTP/SSE).
 *   downlink: EventSource on GET /sse?token&since  (text/event-stream)
 *   uplink:   fetch POST /sse/cmd with the JSON envelope; the response body is
 *             a JSON array of replies (e.g. the `sent` ACK or a `pong`).
 */
import { C2S, JsonCodec, S2C, validate } from '/shared/protocol/index.js';

export class SseTransport {
  constructor(protocol) {
    this.protocol = protocol;
    this.es = null;
    this.sid = null;
    this.token = null;
    this.onEnvelope = null;
    this.onClose = null;
    this.closed = true;
  }

  connect({ token, since, onEnvelope, onClose }) {
    this.token = token;
    this.onEnvelope = onEnvelope;
    this.onClose = onClose;
    this.closed = false;
    this.sid = null;
    const es = new EventSource(`/sse?token=${encodeURIComponent(token)}&since=${since}`);
    this.es = es;
    es.onmessage = (e) => {
      let env;
      try {
        env = JsonCodec.decode(e.data, S2C);
      } catch (err) {
        console.warn('Dropped malformed event from server:', err.message);
        return;
      }
      if (env.t === 'welcome') this.sid = env.sid;
      onEnvelope(env);
    };
    // EventSource would silently retry by itself; we close it and let
    // ChatConnection drive reconnection (same backoff/sync logic for all protocols).
    es.onerror = () => this.#fail('event stream error');
  }

  #fail(reason) {
    if (this.closed) return;
    this.closed = true;
    if (this.es) this.es.close();
    this.es = null;
    this.onClose(reason);
  }

  async send(env) {
    if (this.closed || !this.sid) throw new Error('not connected');
    const res = await fetch('/sse/cmd', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.token}`,
        'X-Session-Id': this.sid,
      },
      body: JsonCodec.encode(env, C2S),
    });
    if (res.status === 409) {
      this.#fail('server lost our stream');
      throw new Error('stream gone');
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const replies = await res.json();
    for (const r of replies) {
      try {
        this.onEnvelope(validate(r, S2C));
      } catch (err) {
        console.warn('Dropped malformed reply:', err.message);
      }
    }
  }

  close() {
    this.closed = true;
    if (this.es) this.es.close();
    this.es = null;
  }
}
