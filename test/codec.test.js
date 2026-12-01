/**
 * Unit tests for message encapsulation (grading: "Correct message
 * encapsulation with no errors"). Every message type is round-tripped through
 * both codecs, including tricky text, and malformed frames must be rejected.
 * Run: npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { C2S, S2C, JsonCodec, LcpCodec, MESSAGE_TYPES, ProtocolError } from '../shared/protocol/index.js';

const TRICKY = 'line1\nline2\r\n%0A literal, commas, "quotes" \\ back\\slash 😀 مرحبا\n\nblank lines above';

const SAMPLES = [
  { t: 'hello', token: 'abcDEF123_-', since: 0 },
  { t: 'hello', token: 'abcDEF123_-', since: 42, client: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' },
  { t: 'send', cid: 'c0ffee', conv: 'dm:alice|bob', cts: 1764450000000, text: TRICKY },
  { t: 'send', cid: 'x', conv: 'g:general', cts: 1, text: '' },
  { t: 'ack', upTo: 9007199254740991 },
  { t: 'ping', n: 1, t0: 5 },
  { t: 'ping', n: 2, t0: 5, pad: '' },
  { t: 'ping', n: 3, t0: 5, pad: 'x'.repeat(1000) },
  { t: 'bye' },
  { t: 'welcome', sid: 's1', user: 'alice', proto: 'ws-lcp', serverTime: 1 },
  { t: 'msg', seq: 7, cid: 'c', conv: 'g:abc', from: 'bob', ts: 2, cts: 1, text: TRICKY },
  { t: 'sent', cid: 'c', seq: 7, ts: 2, dup: false },
  { t: 'sent', cid: 'c', seq: 7, ts: 2, dup: true },
  { t: 'synced', upTo: 7, count: 3 },
  { t: 'receipt', conv: 'dm:alice|bob', user: 'bob', upTo: 7 },
  { t: 'presence', user: 'bob', online: true },
  { t: 'conv', id: 'g:x', kind: 'group', name: 'Team, with comma %25', members: ['a_1', 'b,c', '%'] },
  { t: 'conv', id: 'g:x', kind: 'group', name: '', members: [], removed: true },
  { t: 'pong', n: 1, t0: 5, t1: 6 },
  { t: 'pong', n: 1, t0: 5, t1: 6, pad: 'abc' },
  { t: 'error', code: 'BAD', ref: 'cid1', message: 'multi\nline' },
  { t: 'error', code: 'BAD', message: '' },
];

for (const codec of [JsonCodec, LcpCodec]) {
  test(`${codec.name}: every sample round-trips exactly`, () => {
    for (const env of SAMPLES) {
      const dir = MESSAGE_TYPES[env.t].dir;
      const frame = codec.encode(env, dir);
      assert.equal(typeof frame, 'string');
      assert.deepEqual(codec.decode(frame, dir), env, `${codec.name} ${env.t}`);
    }
  });

  test(`${codec.name}: every message type is covered by the samples`, () => {
    const covered = new Set(SAMPLES.map((s) => s.t));
    for (const t of Object.keys(MESSAGE_TYPES)) assert.ok(covered.has(t), `missing sample for ${t}`);
  });

  test(`${codec.name}: rejects wrong direction`, () => {
    const frame = codec.encode({ t: 'ack', upTo: 1 }, C2S);
    assert.throws(() => codec.decode(frame, S2C), ProtocolError);
  });

  test(`${codec.name}: refuses to encode invalid envelopes`, () => {
    assert.throws(() => codec.encode({ t: 'send', cid: 'a', conv: 'g:x', cts: 1 }), ProtocolError); // missing text
    assert.throws(() => codec.encode({ t: 'ack', upTo: -1 }), ProtocolError);
    assert.throws(() => codec.encode({ t: 'ack', upTo: 1.5 }), ProtocolError);
    assert.throws(() => codec.encode({ t: 'ack', upTo: '1' }), ProtocolError);
    assert.throws(() => codec.encode({ t: 'presence', user: 'a\nb', online: true }), ProtocolError);
    assert.throws(() => codec.encode({ t: 'nope' }), ProtocolError);
    assert.throws(() => codec.encode({ t: 'ack', upTo: 1, extra: 1 }), ProtocolError);
    assert.throws(() => codec.encode({ t: 'send', cid: 'a', conv: 'g:x', cts: 1, text: 'x'.repeat(4001) }), ProtocolError);
  });
}

test('json: rejects malformed frames', () => {
  for (const bad of ['', '{', '[]', 'null', '"x"', '{"t":"ack"}', '{"t":"ack","upTo":"5"}', '{"upTo":5}']) {
    assert.throws(() => JsonCodec.decode(bad, C2S), ProtocolError, bad);
  }
});

test('lcp: wire format is exactly as specified', () => {
  const frame = LcpCodec.encode({ t: 'send', cid: 'abc', conv: 'g:general', cts: 12, text: 'hi\nthere' }, C2S);
  assert.equal(frame, 'LCP/1 SEND\ncid: abc\nconv: g:general\ncts: 12\n\nhi\nthere');
  const conv = LcpCodec.encode({ t: 'conv', id: 'g:1', kind: 'group', name: 'A%B', members: ['x', 'y,z'] }, S2C);
  assert.equal(conv, 'LCP/1 CONV\nid: g:1\nkind: group\nname: A%25B\nmembers: x,y%2Cz\n\n');
});

test('lcp: rejects malformed frames', () => {
  const bad = [
    '',
    'LCP/1 SEND', // no header terminator
    'LCP/2 ACK\nupTo: 1\n\n', // wrong version
    'LCP/1 NOPE\n\n',
    'LCP/1 ACK\nupTo 1\n\n', // missing ": "
    'LCP/1 ACK\nupTo: abc\n\n',
    'LCP/1 ACK\nupTo: 1\nupTo: 2\n\n', // duplicate header
    'LCP/1 ACK\nupTo: 1\nfoo: 2\n\n', // unknown header
    'LCP/1 ACK\n\n', // missing required header
    'LCP/1 ACK\nupTo: 1\n\nunexpected body',
  ];
  for (const f of bad) assert.throws(() => LcpCodec.decode(f, C2S), ProtocolError, JSON.stringify(f));
});

test('lcp is more compact than json for typical chat traffic', () => {
  const env = { t: 'msg', seq: 1234, cid: 'a1b2c3d4e5f6a1b2c3d4e5f6', conv: 'g:general', from: 'alice', ts: 1764450000000, cts: 1764450000000, text: 'Hey "team", see you at 5?\nBring laptops.' };
  const j = Buffer.byteLength(JsonCodec.encode(env, S2C));
  const l = Buffer.byteLength(LcpCodec.encode(env, S2C));
  assert.ok(l < j, `lcp ${l} B should be < json ${j} B`);
});
