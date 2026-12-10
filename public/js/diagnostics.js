/**
 * Network diagnostics run from the phone (performance metric "Network
 * conditions": near vs far from the Wi-Fi access point, and "Protocol
 * comparison").
 *
 * Opens a *separate* connection with the requested protocol, sends `count`
 * application pings one after another (each waits for its pong) and measures
 * the round-trip time with performance.now() on the phone's own clock - so no
 * clock synchronisation between phone and laptop is needed.
 *   WS-JSON / WS-LCP: RTT of one WebSocket frame each way
 *   HTTP/SSE:         RTT of one HTTP POST request/response
 * Results are summarised (min/avg/p50/p95/max/jitter/loss) and uploaded to the
 * server, which appends them to data/diagnostics.csv for the report.
 */
import { makeTransport } from './connection.js';
import { summarize } from './util.js';

const PONG_TIMEOUT_MS = 3000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function runRttTest({ protoId, token, since, count = 30, padBytes = 0, intervalMs = 50, onProgress }) {
  const transport = makeTransport(protoId);
  const waiting = new Map();
  let failed = null;

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('connect timeout')), 10000);
    transport.connect({
      token,
      since,
      onEnvelope: (env) => {
        if (env.t === 'welcome') {
          clearTimeout(timer);
          resolve();
        } else if (env.t === 'pong') {
          const w = waiting.get(env.n);
          if (w) w(performance.now());
        } else if (env.t === 'error' && env.code === 'AUTH') {
          reject(new Error('not authorised'));
        }
      },
      onClose: (reason) => {
        failed = reason;
        clearTimeout(timer);
        reject(new Error(reason));
      },
    });
  });

  const samples = [];
  let lost = 0;
  try {
    for (let n = 1; n <= count && !failed; n++) {
      const t0 = performance.now();
      const env = { t: 'ping', n, t0: Date.now() };
      if (padBytes > 0) env.pad = 'x'.repeat(padBytes);
      const t1 = await new Promise((resolve) => {
        const to = setTimeout(() => resolve(null), PONG_TIMEOUT_MS);
        waiting.set(n, (t) => {
          clearTimeout(to);
          resolve(t);
        });
        transport.send(env).catch(() => {
          clearTimeout(to);
          resolve(null);
        });
      });
      waiting.delete(n);
      if (t1 === null) lost++;
      else samples.push(t1 - t0);
      onProgress?.(n, count, t1 === null ? null : t1 - t0);
      await sleep(intervalMs);
    }
  } finally {
    transport.close();
  }
  return { proto: protoId, count, lost, payloadBytes: padBytes, samples, ...summarize(samples) };
}
