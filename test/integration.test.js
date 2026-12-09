/**
 * End-to-end tests against a real server instance (in-memory database),
 * using real TCP connections for all three protocols.
 * Each test maps to an item of the grading checklist.
 * Run: npm test
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { startServer } from '../server/index.js';
import { NodeChatClient, apiCall, registerOrLogin } from '../bench/client.js';

const PROTOS = ['ws-json', 'ws-lcp', 'http-sse'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let srv;
const users = {};

async function waitFor(fn, ms = 5000, what = 'condition') {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await sleep(10);
  }
  throw new Error(`timeout waiting for ${what}`);
}

async function client(name, proto, opts = {}) {
  const c = new NodeChatClient({ baseUrl: srv.url, proto, token: users[name].token, username: name, ...opts });
  await c.connect(opts.since ?? 0);
  return c;
}

const dm = (a, b) => (a < b ? `dm:${a}|${b}` : `dm:${b}|${a}`);

before(async () => {
  srv = await startServer({ port: 0, dbPath: ':memory:', quiet: true, discoveryPort: 0, heartbeatMs: 60000 });
  for (const n of ['alice', 'bob', 'carol', 'dave']) users[n] = await registerOrLogin(srv.url, n, 'secret');
});

after(async () => {
  await srv.stop();
});

test('all clients connect with every protocol (Network/Link: all clients connect)', async () => {
  for (const p of PROTOS) {
    const c = await client('alice', p);
    assert.equal(c.online, true, p);
    await c.close();
  }
});

test('simultaneous connections + bi-directional exchange across mixed protocols', async () => {
  const cs = await Promise.all([client('alice', 'ws-json'), client('bob', 'ws-lcp'), client('carol', 'http-sse'), client('dave', 'ws-json')]);
  const text = (c) => `hello from ${c.username} via ${c.proto.id}`;
  await Promise.all(cs.map((c) => c.send('g:general', text(c))));
  // Every client must receive the 3 messages of the others.
  for (const c of cs) {
    await waitFor(() => [...c.received.values()].filter((m) => m.conv === 'g:general').length >= 3, 3000, c.username);
    const got = [...c.received.values()].map((m) => m.text).sort();
    const expected = cs.filter((o) => o !== c).map(text).sort();
    assert.deepEqual(got.filter((t) => expected.includes(t)).sort(), expected);
  }
  assert.equal(srv.chat.registry.all().length, 4);
  await Promise.all(cs.map((c) => c.close()));
});

for (const proto of PROTOS) {
  test(`[${proto}] offline sync: messages sent while offline arrive on reconnect, in order, no refresh`, async () => {
    const a = await client('alice', 'ws-json');
    let b = await client('bob', proto);
    const since = b.lastSeq;
    b.kill(); // phone B goes offline abruptly
    const sent = [];
    for (let i = 0; i < 25; i++) sent.push((await a.send(dm('alice', 'bob'), `offline ${proto} #${i}`)).seq);
    b = new NodeChatClient({ baseUrl: srv.url, proto, token: users.bob.token, username: 'bob' });
    await b.connect(since); // resolves after the sync burst
    const got = [...b.received.values()].filter((m) => m.text.startsWith(`offline ${proto}`));
    assert.deepEqual(got.map((m) => m.seq), sent, 'all 25, same order');
    await a.close();
    await b.close();
  });

  test(`[${proto}] retransmission of the same cid is stored and delivered only once (no duplication)`, async () => {
    const a = await client('alice', proto);
    const c = await client('carol', 'ws-json');
    const first = await a.send(dm('alice', 'carol'), 'only once', `dup-${proto}`);
    const second = await a.send(dm('alice', 'carol'), 'only once', `dup-${proto}`);
    const third = await a.send(dm('alice', 'carol'), 'only once', `dup-${proto}`);
    assert.equal(first.dup, false);
    assert.equal(second.dup, true);
    assert.equal(third.dup, true);
    assert.equal(second.seq, first.seq);
    await sleep(150);
    assert.equal([...c.received.values()].filter((m) => m.cid === `dup-${proto}`).length, 1);
    const rows = srv.db.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE cid = ?').get(`dup-${proto}`);
    assert.equal(rows.n, 1);
    await a.close();
    await c.close();
  });

  test(`[${proto}] no loss / no duplication while the receiver keeps dropping its connection`, async () => {
    const a = await client('alice', 'ws-lcp');
    let b = await client('dave', proto);
    const conv = dm('alice', 'dave');
    const N = 300;
    const sentSeqs = new Set();
    const all = new Map();
    const absorb = (cl) => {
      for (const [seq, m] of cl.received) if (m.conv === conv && m.text.startsWith(`churn ${proto} `)) all.set(seq, m);
    };
    // Sender: steady stream.
    const sender = (async () => {
      for (let i = 0; i < N; i++) {
        sentSeqs.add((await a.send(conv, `churn ${proto} ${i}`)).seq);
        if (i % 20 === 0) await sleep(5);
      }
    })();
    // Receiver: disconnect abruptly every ~40 ms and reconnect with its cursor.
    let reconnects = 0;
    let dupFrames = 0;
    while (sentSeqs.size < N) {
      await sleep(40);
      absorb(b);
      dupFrames += b.duplicates;
      const since = b.lastSeq;
      b.kill();
      b = new NodeChatClient({ baseUrl: srv.url, proto, token: users.dave.token, username: 'dave' });
      await b.connect(since);
      reconnects++;
    }
    await sender;
    await sleep(100);
    absorb(b);
    dupFrames += b.duplicates;
    assert.ok(reconnects >= 3, `only ${reconnects} reconnects`);
    assert.equal(all.size, N, 'every message received exactly once');
    assert.deepEqual([...all.keys()].sort((x, y) => x - y), [...sentSeqs].sort((x, y) => x - y));
    assert.equal(dupFrames, 0, 'server never re-sent a message the client already had');
    await a.close();
    await b.close();
  });
}

test('delivery receipts: sender learns when the recipient has the message', async () => {
  const a = await client('alice', 'ws-json');
  const b = await client('bob', 'ws-lcp');
  const receipts = [];
  a.on('receipt', (r) => receipts.push(r));
  const { seq } = await a.send(dm('alice', 'bob'), 'did you get this?');
  await waitFor(() => receipts.some((r) => r.user === 'bob' && r.upTo >= seq), 3000, 'receipt');
  await a.close();
  await b.close();
});

test('server gracefully handles a closed socket without disrupting other clients', async () => {
  const a = await client('alice', 'ws-json');
  const b = await client('bob', 'http-sse');
  const c = await client('carol', 'ws-lcp');
  const presence = [];
  a.on('presence', (p) => presence.push(p));
  c.kill(); // abrupt TCP close mid-session
  // Raw socket that dies in the middle of the handshake:
  const raw = new WebSocket(srv.url.replace('http', 'ws') + '/ws', 'chat.json.v1');
  await new Promise((r) => raw.on('open', r));
  raw.terminate();
  await sleep(100);
  await a.send(dm('alice', 'bob'), 'still working?');
  await waitFor(() => [...b.received.values()].some((m) => m.text === 'still working?'), 3000, 'delivery after close');
  await waitFor(() => presence.some((p) => p.user === 'carol' && !p.online), 3000, 'carol offline presence');
  assert.ok(!srv.chat.registry.all().some((s) => s.user === 'carol'), 'carol session removed');
  await a.close();
  await b.close();
});

test('malformed frames get an error and do not crash the server', async () => {
  const errors = [];
  const ws = new WebSocket(srv.url.replace('http', 'ws') + '/ws', 'chat.lcp.v1');
  ws.on('message', (d) => errors.push(d.toString()));
  await new Promise((r) => ws.on('open', r));
  ws.send('LCP/1 HELLO\ntoken: ' + users.alice.token + '\nsince: 0\n\n');
  await sleep(50);
  ws.send('garbage');
  ws.send('LCP/1 SEND\ncid: x\n\n');
  ws.send('{"t":"ack","upTo":1}'); // JSON on an LCP connection
  await sleep(100);
  assert.equal(errors.filter((e) => e.includes('BAD_FRAME')).length, 3);
  // still usable afterwards
  ws.send('LCP/1 PING\nn: 1\nt0: 1\n\n');
  await sleep(50);
  assert.ok(errors.some((e) => e.startsWith('LCP/1 PONG')));
  ws.close();
});

test('authentication: bad token rejected, wrong password rejected, hashed passwords', async () => {
  const bad = new NodeChatClient({ baseUrl: srv.url, proto: 'ws-json', token: 'not-a-real-token-123', username: 'x' });
  await assert.rejects(bad.connect(), /AUTH/);
  await assert.rejects(apiCall(srv.url, 'POST', '/api/login', { username: 'alice', password: 'wrong' }), (e) => e.status === 401);
  await assert.rejects(apiCall(srv.url, 'POST', '/api/register', { username: 'alice', password: 'whatever' }), (e) => e.status === 409);
  const row = srv.db.db.prepare('SELECT pass_hash FROM users WHERE username = ?').get('alice');
  assert.notEqual(row.pass_hash, 'secret');
  assert.equal(row.pass_hash.length, 64);
});

test('groups: create, members-only access, history for late joiners', async () => {
  const a = await client('alice', 'ws-json');
  const b = await client('bob', 'ws-lcp');
  const d = await client('dave', 'http-sse');
  const convEvents = [];
  b.on('conv', (e) => convEvents.push(e));
  const g = await apiCall(srv.url, 'POST', '/api/groups', { name: 'Team', members: ['bob'] }, users.alice.token);
  assert.deepEqual(g.members.sort(), ['alice', 'bob']);
  await waitFor(() => convEvents.some((e) => e.id === g.id), 3000, 'conv event');
  await a.send(g.id, 'group message 1');
  await waitFor(() => [...b.received.values()].some((m) => m.conv === g.id), 3000, 'bob gets group msg');
  // dave is not a member: cannot send or read
  await assert.rejects(d.send(g.id, 'let me in'), (e) => e.code === 'NOT_MEMBER');
  await assert.rejects(apiCall(srv.url, 'GET', `/api/conversations/${encodeURIComponent(g.id)}/messages`, undefined, users.dave.token), (e) => e.status === 403);
  assert.ok(![...d.received.values()].some((m) => m.conv === g.id));
  // add dave: he can fetch history and receives new messages
  await apiCall(srv.url, 'POST', `/api/groups/${encodeURIComponent(g.id)}/members`, { members: ['dave'] }, users.bob.token);
  const hist = await apiCall(srv.url, 'GET', `/api/conversations/${encodeURIComponent(g.id)}/messages`, undefined, users.dave.token);
  assert.deepEqual(hist.map((m) => m.text), ['group message 1']);
  await b.send(g.id, 'welcome dave');
  await waitFor(() => [...d.received.values()].some((m) => m.text === 'welcome dave'), 3000, 'dave gets new msg');
  await apiCall(srv.url, 'POST', `/api/groups/${encodeURIComponent(g.id)}/leave`, {}, users.dave.token);
  await assert.rejects(d.send(g.id, 'bye'), (e) => e.code === 'NOT_MEMBER');
  await Promise.all([a.close(), b.close(), d.close()]);
});

test('persistence: messages survive a server restart (file database)', async () => {
  const os = await import('node:os');
  const path = await import('node:path');
  const fs = await import('node:fs');
  const dbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'chat-')), 'p.db');
  let s = await startServer({ port: 0, dbPath, quiet: true, discoveryPort: 0 });
  const u1 = await registerOrLogin(s.url, 'eve', 'pw12');
  await registerOrLogin(s.url, 'frank', 'pw12');
  let c = new NodeChatClient({ baseUrl: s.url, proto: 'ws-json', token: u1.token, username: 'eve' });
  await c.connect();
  await c.send('dm:eve|frank', 'persist me');
  await c.close();
  await s.stop();
  s = await startServer({ port: 0, dbPath, quiet: true, discoveryPort: 0 });
  const u2 = await registerOrLogin(s.url, 'frank', 'pw12'); // logs in (already registered)
  c = new NodeChatClient({ baseUrl: s.url, proto: 'ws-lcp', token: u2.token, username: 'frank' });
  await c.connect(0); // fresh device: since = 0 -> full history
  assert.ok([...c.received.values()].some((m) => m.text === 'persist me'));
  await c.close();
  await s.stop();
});

test('metrics endpoint reports connections, rates and per-protocol stats', async () => {
  const a = await client('alice', 'ws-json');
  const m = await apiCall(srv.url, 'GET', '/api/metrics');
  assert.ok(m.activeConnections >= 1);
  assert.ok(m.protocols['ws-json'].total >= 1);
  assert.ok(m.storedMessages > 0);
  assert.ok('rates' in m && 'processingMs' in m);
  await a.close();
});

test('silent/vanished clients are dropped quickly and the connection count goes down (rubric: ~10 s)', async () => {
  // Private server with a short heartbeat so the test runs fast (default is 4 s -> 4-10 s detection).
  const s = await startServer({ port: 0, dbPath: ':memory:', quiet: true, discoveryPort: 0, heartbeatMs: 300 });
  const u = await registerOrLogin(s.url, 'zoe', 'pw1234');
  const http = await import('node:http');

  // 1. Healthy WebSocket client (answers pings automatically) must stay connected.
  const healthy = new NodeChatClient({ baseUrl: s.url, proto: 'ws-json', token: u.token, username: 'zoe' });
  await healthy.connect();

  // 2. "Phone in airplane mode": a WebSocket that never answers pings.
  const dead = new WebSocket(s.url.replace('http', 'ws') + '/ws', 'chat.json.v1', { autoPong: false });
  await new Promise((r) => dead.on('open', r));
  dead.send(JSON.stringify({ t: 'hello', token: u.token, since: 0 }));

  // 3. SSE client that opens the stream and then goes silent (no pings / POSTs).
  const sseReq = http.get(`${s.url}/sse?token=${encodeURIComponent(u.token)}&since=0`, (res) => res.resume());

  await waitFor(() => s.chat.registry.all().length === 3, 2000, 'three sessions');
  const t0 = Date.now();
  await waitFor(() => s.chat.registry.all().length === 1, 3000, 'dead sessions removed');
  assert.ok(Date.now() - t0 < 3000);
  assert.equal(s.chat.registry.all()[0].user, 'zoe');
  assert.equal(healthy.online, true, 'healthy client untouched');
  const m = await apiCall(s.url, 'GET', '/api/metrics');
  assert.equal(m.activeConnections, 1, 'metrics count went down');

  sseReq.destroy();
  dead.terminate();
  await healthy.close();
  await s.stop();
});
