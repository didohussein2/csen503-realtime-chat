/**
 * Performance evaluation suite - produces the numbers for the report.
 *
 *   npm run bench                         spawn a private server on this machine (loopback)
 *   npm run bench -- --quick              shorter run (~1 min)
 *   npm run bench -- --url http://192.168.1.23:3000
 *                                         run against the real server over Wi-Fi
 *                                         (run it from a 2nd laptop to include the network)
 *
 * Scenarios
 *  1. Protocol comparison - for each protocol: one-way latency (sender -> server
 *     -> receiver, both in this process, so one clock = exact), ACK RTT, ping
 *     RTT, payload bytes and *wire* bytes per message (incl. WebSocket framing /
 *     HTTP headers).
 *  2. Scalability - N clients in DM pairs, every client sends 2 msg/s:
 *     latency p50/p95/p99, delivery ratio, duplicates, server CPU.
 *  3. Group fan-out (additional feature) - one sender, groups of N members.
 *  4. Reliability under churn - receiver drops its TCP connection every 100 ms
 *     while 1000 messages are sent: counts lost and duplicated messages.
 *
 * Results: printed + saved to results/bench-<date>.md and .json
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { JsonCodec, LcpCodec, S2C, C2S } from '../shared/protocol/index.js';
import { NodeChatClient, apiCall, registerOrLogin, newId } from './client.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const arg = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
const QUICK = args.includes('--quick');
const PROTOS = ['ws-json', 'ws-lcp', 'http-sse'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RUN = newId().slice(0, 4);

const cfg = QUICK
  ? { cmpMsgs: 200, cmpRate: 100, pings: 100, scaleN: [2, 10, 50], scaleSecs: 4, fanN: [5, 25], fanMsgs: 40, churnMsgs: 300 }
  : { cmpMsgs: 500, cmpRate: 50, pings: 300, scaleN: [2, 10, 50, 100, 200], scaleSecs: 8, fanN: [5, 25, 100], fanMsgs: 100, churnMsgs: 1000 };

// ------------------------------------------------------------------ helpers

function stats(arr) {
  if (!arr.length) return { n: 0, avg: NaN, p50: NaN, p95: NaN, p99: NaN, max: NaN };
  const s = [...arr].sort((a, b) => a - b);
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return { n: s.length, avg: s.reduce((a, b) => a + b, 0) / s.length, p50: q(0.5), p95: q(0.95), p99: q(0.99), max: s[s.length - 1] };
}
const f = (v, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : '–');

function table(headers, rows) {
  const line = (cells) => `| ${cells.join(' | ')} |`;
  return [line(headers), line(headers.map(() => '---')), ...rows.map(line)].join('\n');
}

async function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function startLocalServer() {
  const port = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-bench-'));
  const child = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'server/index.js'), '--port', String(port), '--db', path.join(dir, 'bench.db'), '--quiet', '--discovery-port', '0'],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  );
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(url + '/api/server-info');
      return { url, stop: () => child.kill('SIGTERM') };
    } catch {
      await sleep(100);
    }
  }
  throw new Error('server did not start');
}

const lastSeq = async (url) => (await apiCall(url, 'GET', '/api/metrics')).lastSeq;

async function makeUsers(url, n) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(await registerOrLogin(url, `b${RUN}_${i}`.slice(0, 20)));
  return out.map((u) => ({ username: u.user.username, token: u.token }));
}

async function connectAll(url, users, proto) {
  const since = await lastSeq(url);
  return Promise.all(users.map((u) => new NodeChatClient({ baseUrl: url, proto, token: u.token, username: u.username }).connect(since)));
}

const dmId = (a, b) => (a < b ? `dm:${a}|${b}` : `dm:${b}|${a}`);

/** Send `count` messages from `client` to `conv` at `rate` msg/s; record send times by cid. */
async function paced(client, conv, count, rate, sendTimes, label, textLen = 50) {
  const start = performance.now();
  const acks = [];
  for (let i = 0; i < count; i++) {
    const due = start + (i * 1000) / rate;
    const wait = due - performance.now();
    if (wait > 1) await sleep(wait);
    const cid = newId();
    const text = `${label} ${i} `.padEnd(textLen, 'x');
    const t0 = performance.now();
    sendTimes.set(cid, t0);
    acks.push(client.send(conv, text, cid).then(() => performance.now() - t0));
  }
  return Promise.all(acks);
}

// ------------------------------------------------------------------ scenarios

async function protocolComparison(url, users) {
  const rows = [];
  for (const proto of PROTOS) {
    const [a, b] = await connectAll(url, users.slice(0, 2), proto);
    const conv = dmId(a.username, b.username);
    const sendTimes = new Map();
    const lat = [];
    b.on('msg', (m) => sendTimes.has(m.cid) && lat.push(m.recvAt - sendTimes.get(m.cid)));
    const w0a = a.wireBytes;
    const w0b = b.wireBytes;
    const ackRtt = await paced(a, conv, cfg.cmpMsgs, cfg.cmpRate, sendTimes, `cmp-${proto}`);
    await sleep(300);
    const w1a = a.wireBytes;
    const w1b = b.wireBytes;
    const ping0 = [];
    const ping1k = [];
    for (let i = 0; i < cfg.pings; i++) ping0.push(await a.ping(0));
    for (let i = 0; i < cfg.pings; i++) ping1k.push(await a.ping(1024));
    const L = stats(lat);
    const A = stats(ackRtt);
    rows.push({
      proto,
      delivered: lat.length,
      sent: cfg.cmpMsgs,
      latency: L,
      ackRtt: A,
      ping0: stats(ping0.filter((x) => x !== null)),
      ping1k: stats(ping1k.filter((x) => x !== null)),
      upWirePerMsg: (w1a.sent - w0a.sent) / cfg.cmpMsgs,
      downWirePerMsg: (w1b.recv - w0b.recv) / cfg.cmpMsgs,
      ackWirePerMsg: (w1b.sent - w0b.sent) / cfg.cmpMsgs,
    });
    await a.close();
    await b.close();
  }
  // Payload size of one typical message frame (application bytes only).
  const sample = { t: 'msg', seq: 12345, cid: newId(), conv: 'dm:alice|bob', from: 'alice', ts: Date.now(), cts: Date.now(), text: 'Hey! Are we still meeting at 5 pm in the lab? "Bring laptops"' };
  const sendSample = { t: 'send', cid: sample.cid, conv: sample.conv, cts: sample.cts, text: sample.text };
  const payload = {
    json: { send: Buffer.byteLength(JsonCodec.encode(sendSample, C2S)), msg: Buffer.byteLength(JsonCodec.encode(sample, S2C)) },
    lcp: { send: Buffer.byteLength(LcpCodec.encode(sendSample, C2S)), msg: Buffer.byteLength(LcpCodec.encode(sample, S2C)) },
  };
  return { rows, payload };
}

async function scalability(url, users) {
  const rows = [];
  for (const proto of PROTOS) {
    for (const n of cfg.scaleN) {
      const clients = await connectAll(url, users.slice(0, n), proto);
      const sendTimes = new Map();
      const lat = [];
      let received = 0;
      for (const c of clients) {
        c.on('msg', (m) => {
          if (!sendTimes.has(m.cid)) return;
          received++;
          lat.push(m.recvAt - sendTimes.get(m.cid));
        });
      }
      await apiCall(url, 'GET', '/api/metrics'); // reset CPU window
      const perClient = Math.round(2 * cfg.scaleSecs);
      const t0 = performance.now();
      await Promise.all(
        clients.map((c, i) => {
          const peer = clients[i ^ 1] || clients[0];
          return sleep(Math.random() * 500).then(() => paced(c, dmId(c.username, peer.username), perClient, 2, sendTimes, `scale-${n}`));
        }),
      );
      await sleep(500);
      const elapsed = (performance.now() - t0) / 1000;
      const m = await apiCall(url, 'GET', '/api/metrics');
      const dups = clients.reduce((s, c) => s + c.duplicates, 0);
      const expected = n * perClient;
      rows.push({ proto, n, expected, received, dups, latency: stats(lat), throughput: received / elapsed, cpu: m.cpuPercent, memMB: m.memoryMB });
      await Promise.all(clients.map((c) => c.close()));
      await sleep(200);
    }
  }
  return rows;
}

async function groupFanout(url, users) {
  const rows = [];
  const proto = 'ws-json';
  for (const n of cfg.fanN) {
    const members = users.slice(0, n);
    const g = await apiCall(url, 'POST', '/api/groups', { name: `fan ${n}`, members: members.slice(1).map((u) => u.username) }, members[0].token);
    const clients = await connectAll(url, members, proto);
    const sendTimes = new Map();
    const perMsg = new Map(); // cid -> [latencies]
    for (const c of clients.slice(1)) {
      c.on('msg', (m) => {
        if (m.conv !== g.id || !sendTimes.has(m.cid)) return;
        if (!perMsg.has(m.cid)) perMsg.set(m.cid, []);
        perMsg.get(m.cid).push(m.recvAt - sendTimes.get(m.cid));
      });
    }
    await paced(clients[0], g.id, cfg.fanMsgs, 10, sendTimes, `fan-${n}`);
    await sleep(500);
    const all = [...perMsg.values()].flat();
    const last = [...perMsg.values()].map((l) => Math.max(...l));
    const complete = [...perMsg.values()].filter((l) => l.length === n - 1).length;
    rows.push({ n, msgs: cfg.fanMsgs, complete, avg: stats(all), lastReceiver: stats(last) });
    await Promise.all(clients.map((c) => c.close()));
  }
  return rows;
}

async function churn(url, users) {
  const rows = [];
  for (const proto of PROTOS) {
    const [aU, bU] = users.slice(0, 2);
    const since = await lastSeq(url);
    const a = await new NodeChatClient({ baseUrl: url, proto: 'ws-json', token: aU.token, username: aU.username }).connect(since);
    let b = await new NodeChatClient({ baseUrl: url, proto, token: bU.token, username: bU.username }).connect(since);
    const conv = dmId(aU.username, bU.username);
    const tag = `churn-${proto}-${newId().slice(0, 4)}`;
    const sent = new Set();
    const got = new Map();
    let wireDup = 0;
    let reconnects = 0;
    const absorb = (c) => {
      wireDup += c.duplicates;
      for (const [seq, m] of c.received) if (m.text.startsWith(tag)) got.set(seq, (got.get(seq) || 0) + 1);
    };
    const sender = (async () => {
      for (let i = 0; i < cfg.churnMsgs; i++) {
        sent.add((await a.send(conv, `${tag} ${i}`)).seq);
        await sleep(3); // ~300 msg/s, so the receiver reconnects many times during the run
      }
    })();
    let done = false;
    sender.then(() => (done = true));
    while (!done) {
      await sleep(100);
      absorb(b);
      const s = b.lastSeq;
      b.kill();
      b = new NodeChatClient({ baseUrl: url, proto, token: bU.token, username: bU.username });
      b.received = new Map(); // fresh "process": duplicates across connections are counted in `got`
      await b.connect(s);
      reconnects++;
    }
    await sleep(300);
    absorb(b);
    const lost = [...sent].filter((s) => !got.has(s)).length;
    const dupDelivered = [...got.values()].filter((v) => v > 1).length;
    rows.push({ proto, sent: sent.size, received: got.size, lost, dupDelivered, wireDup, reconnects });
    await a.close();
    await b.close();
  }
  return rows;
}

// ------------------------------------------------------------------ main

async function main() {
  const remote = arg('url');
  const server = remote ? { url: remote.replace(/\/$/, ''), stop() {} } : await startLocalServer();
  const env = `${os.hostname()} · ${os.cpus()[0]?.model?.trim()} ×${os.cpus().length} · Node ${process.version} · ${remote ? `server ${remote}` : 'local loopback server'}`;
  console.log(`Benchmark (${QUICK ? 'quick' : 'full'}) against ${server.url}\n${env}\n`);

  const maxN = Math.max(...cfg.scaleN, ...cfg.fanN);
  process.stdout.write(`Registering ${maxN} bench users... `);
  const users = await makeUsers(server.url, maxN);
  console.log('done');

  const results = { date: new Date().toISOString(), env, quick: QUICK, cfg };
  try {
    process.stdout.write('1/4 protocol comparison... ');
    results.protocols = await protocolComparison(server.url, users);
    console.log('done');
    process.stdout.write('2/4 scalability... ');
    results.scalability = await scalability(server.url, users);
    console.log('done');
    process.stdout.write('3/4 group fan-out... ');
    results.fanout = await groupFanout(server.url, users);
    console.log('done');
    process.stdout.write('4/4 reliability under churn... ');
    results.churn = await churn(server.url, users);
    console.log('done\n');
  } finally {
    server.stop();
  }

  const P = results.protocols;
  const md = [
    `# Benchmark results`,
    ``,
    `${results.date} · ${env}`,
    ``,
    `## 1. Protocol comparison (${cfg.cmpMsgs} msgs @ ${cfg.cmpRate} msg/s, 50-char text)`,
    ``,
    table(
      ['Protocol', 'Delivered', 'Latency avg (ms)', 'p50', 'p95', 'p99', 'ACK RTT avg', 'Ping RTT avg (0 B)', 'Ping RTT avg (1 KB)', 'Wire B/msg up', 'Wire B/msg down', 'ACK B/msg'],
      P.rows.map((r) => [
        r.proto,
        `${r.delivered}/${r.sent}`,
        f(r.latency.avg),
        f(r.latency.p50),
        f(r.latency.p95),
        f(r.latency.p99),
        f(r.ackRtt.avg),
        f(r.ping0.avg),
        f(r.ping1k.avg),
        f(r.upWirePerMsg, 0),
        f(r.downWirePerMsg, 0),
        f(r.ackWirePerMsg, 0),
      ]),
    ),
    ``,
    `Application payload of one typical message: JSON send ${P.payload.json.send} B / msg ${P.payload.json.msg} B · LCP send ${P.payload.lcp.send} B / msg ${P.payload.lcp.msg} B`,
    ``,
    `## 2. Scalability (DM pairs, 2 msg/s per client, ${cfg.scaleSecs} s)`,
    ``,
    table(
      ['Protocol', 'Clients', 'Delivered', 'Dups', 'Latency avg (ms)', 'p50', 'p95', 'p99', 'Throughput (msg/s)', 'Server CPU %', 'Server RSS MB'],
      results.scalability.map((r) => [r.proto, r.n, `${r.received}/${r.expected}`, r.dups, f(r.latency.avg), f(r.latency.p50), f(r.latency.p95), f(r.latency.p99), f(r.throughput, 1), f(r.cpu, 1), f(r.memMB, 0)]),
    ),
    ``,
    `## 3. Group fan-out (ws-json, ${cfg.fanMsgs} msgs @ 10 msg/s)`,
    ``,
    table(
      ['Group size', 'Msgs fully delivered', 'Latency avg (ms)', 'p95', 'Last receiver avg', 'Last receiver p95'],
      results.fanout.map((r) => [r.n, `${r.complete}/${r.msgs}`, f(r.avg.avg), f(r.avg.p95), f(r.lastReceiver.avg), f(r.lastReceiver.p95)]),
    ),
    ``,
    `## 4. Reliability under churn (receiver reconnects every 100 ms)`,
    ``,
    table(
      ['Receiver protocol', 'Sent', 'Received', 'Lost', 'Duplicated', 'Reconnects'],
      results.churn.map((r) => [r.proto, r.sent, r.received, r.lost, r.dupDelivered, r.reconnects]),
    ),
    ``,
  ].join('\n');

  console.log(md);
  const outDir = path.join(ROOT, 'results');
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = results.date.replace(/[:.]/g, '-').slice(0, 19);
  fs.writeFileSync(path.join(outDir, `bench-${stamp}.md`), md);
  fs.writeFileSync(path.join(outDir, `bench-${stamp}.json`), JSON.stringify(results, null, 2));
  console.log(`Saved results/bench-${stamp}.md and .json`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
