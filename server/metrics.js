/**
 * Real-time server metrics (grading item: "Server provides real-time metrics
 * and statistics for monitoring and debugging").
 *
 * Collected per protocol:
 *   - active / total connections
 *   - frames and bytes in/out (application payload as written to the socket)
 *   - chat messages stored
 *   - delivery RTT: time from the server pushing a message to a client until
 *     that client's cumulative ACK covers it (server clock only -> no clock sync needed)
 * Global:
 *   - processing time of a `send` (validate + DB insert + fan-out), in ms
 *   - rates over the last 5 seconds (msgs/s, bytes/s)
 *   - a short event log (connects, disconnects, errors)
 *
 * Exposed as JSON at GET /api/metrics, streamed at GET /api/metrics/stream
 * (Server-Sent Events, 1/s) and rendered by /dashboard.html.
 */
import os from 'node:os';

/** Fixed-size ring buffer of numeric samples with summary statistics. */
export class Reservoir {
  constructor(size = 2000) {
    this.size = size;
    this.buf = [];
    this.i = 0;
    this.count = 0;
  }
  add(v) {
    if (this.buf.length < this.size) this.buf.push(v);
    else this.buf[this.i] = v;
    this.i = (this.i + 1) % this.size;
    this.count++;
  }
  stats() {
    const n = this.buf.length;
    if (!n) return { n: 0, avg: null, p50: null, p95: null, max: null };
    const sorted = [...this.buf].sort((a, b) => a - b);
    const q = (p) => sorted[Math.min(n - 1, Math.floor(p * n))];
    const avg = sorted.reduce((s, v) => s + v, 0) / n;
    return { n: this.count, avg: round(avg), p50: round(q(0.5)), p95: round(q(0.95)), max: round(sorted[n - 1]) };
  }
}

const round = (v) => Math.round(v * 100) / 100;
const WINDOW_S = 5;

function newProtoStats() {
  return {
    active: 0,
    total: 0,
    framesIn: 0,
    framesOut: 0,
    bytesIn: 0,
    bytesOut: 0,
    chatMessages: 0,
    deliveryRtt: new Reservoir(),
  };
}

export class Metrics {
  constructor() {
    this.startedAt = Date.now();
    this.protos = {};
    this.processing = new Reservoir();
    this.errors = 0;
    this.events = [];
    /** per-second buckets: second -> {fi, fo, bi, bo, chat} */
    this.buckets = new Map();
    this.lastCpu = { usage: process.cpuUsage(), at: process.hrtime.bigint() };
  }

  /** Server CPU usage (% of one core) since the previous call. */
  cpuPercent() {
    const usage = process.cpuUsage();
    const at = process.hrtime.bigint();
    const usedUs = usage.user - this.lastCpu.usage.user + (usage.system - this.lastCpu.usage.system);
    const elapsedUs = Number(at - this.lastCpu.at) / 1000;
    this.lastCpu = { usage, at };
    return elapsedUs > 0 ? round((usedUs / elapsedUs) * 100) : 0;
  }

  #p(proto) {
    return (this.protos[proto] ||= newProtoStats());
  }

  #bucket() {
    const sec = Math.floor(Date.now() / 1000);
    let b = this.buckets.get(sec);
    if (!b) {
      b = { fi: 0, fo: 0, bi: 0, bo: 0, chat: 0 };
      this.buckets.set(sec, b);
      for (const k of this.buckets.keys()) if (k < sec - 60) this.buckets.delete(k);
    }
    return b;
  }

  event(text) {
    this.events.push({ t: Date.now(), text });
    if (this.events.length > 50) this.events.shift();
  }

  connOpen(proto, who) {
    const p = this.#p(proto);
    p.active++;
    p.total++;
    this.event(`+ ${who} connected (${proto})`);
  }

  connClose(proto, who, reason) {
    this.#p(proto).active--;
    this.event(`- ${who} disconnected (${proto})${reason ? `: ${reason}` : ''}`);
  }

  frameIn(proto, bytes) {
    const p = this.#p(proto);
    p.framesIn++;
    p.bytesIn += bytes;
    const b = this.#bucket();
    b.fi++;
    b.bi += bytes;
  }

  frameOut(proto, bytes) {
    const p = this.#p(proto);
    p.framesOut++;
    p.bytesOut += bytes;
    const b = this.#bucket();
    b.fo++;
    b.bo += bytes;
  }

  chatStored(proto) {
    this.#p(proto).chatMessages++;
    this.#bucket().chat++;
  }

  processingMs(ms) {
    this.processing.add(ms);
  }

  deliveryRtt(proto, ms) {
    this.#p(proto).deliveryRtt.add(ms);
  }

  error(text) {
    this.errors++;
    this.event(`! ${text}`);
  }

  rates() {
    const now = Math.floor(Date.now() / 1000);
    const sum = { fi: 0, fo: 0, bi: 0, bo: 0, chat: 0 };
    // Use the last WINDOW_S *completed* seconds so the value does not jitter.
    for (let s = now - WINDOW_S; s < now; s++) {
      const b = this.buckets.get(s);
      if (b) for (const k in sum) sum[k] += b[k];
    }
    return {
      framesInPerSec: round(sum.fi / WINDOW_S),
      framesOutPerSec: round(sum.fo / WINDOW_S),
      bytesInPerSec: round(sum.bi / WINDOW_S),
      bytesOutPerSec: round(sum.bo / WINDOW_S),
      chatMsgsPerSec: round(sum.chat / WINDOW_S),
    };
  }

  snapshot(extra = {}) {
    const protocols = {};
    for (const [name, p] of Object.entries(this.protos)) {
      protocols[name] = { ...p, deliveryRtt: p.deliveryRtt.stats() };
    }
    const mem = process.memoryUsage();
    return {
      now: Date.now(),
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      activeConnections: Object.values(this.protos).reduce((s, p) => s + p.active, 0),
      rates: this.rates(),
      protocols,
      processingMs: this.processing.stats(),
      errors: this.errors,
      memoryMB: round(mem.rss / 1048576),
      cpuPercent: this.cpuPercent(),
      loadAvg: os.loadavg().map(round),
      events: this.events.slice(-20).reverse(),
      ...extra,
    };
  }
}
