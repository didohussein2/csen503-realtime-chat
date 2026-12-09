# Application-layer protocol specification

All three protocols carry the **same logical messages** ("envelopes"), defined once in
[`shared/protocol/schema.js`](../shared/protocol/schema.js). They differ in *transport*, *framing* and *encoding*.

| | **P1 · WS-JSON** | **P2 · WS-LCP** (custom) | **P3 · HTTP/SSE** |
|---|---|---|---|
| Transport | 1 TCP connection, WebSocket | 1 TCP connection, WebSocket | HTTP/1.1: 1 long-lived GET + keep-alive POSTs |
| Negotiation | `Sec-WebSocket-Protocol: chat.json.v1` | `Sec-WebSocket-Protocol: chat.lcp.v1` | URL path (`/sse`, `/sse/cmd`) |
| Framing | 1 WebSocket text frame = 1 envelope | 1 WebSocket text frame = 1 envelope | down: SSE event `data: …\n\n`; up: 1 POST body |
| Encoding | JSON object | LCP/1 headers + raw body | JSON object |
| Auth | `hello{token}` as first frame | `HELLO` frame | `?token=` on stream, `Authorization: Bearer` on POST |
| Server → client push | yes (full duplex) | yes (full duplex) | yes (SSE stream) |
| Replies to client requests | on the same socket | on the same socket | in the POST response body (JSON array) |

## Message types

`c2s` = client → server, `s2c` = server → client. `?` = optional.

| Type | Dir | Fields | Meaning |
|---|---|---|---|
| `hello` | c2s | token, since, client? | Authenticate; ask for every message with `seq > since` |
| `send` | c2s | cid, conv, cts, **text** | Send a chat message. `cid` = random client id (dedup key) |
| `ack` | c2s | upTo | Cumulative ACK: "I have every message up to `upTo`" |
| `ping` | c2s | n, t0, **pad?** | RTT probe / heartbeat |
| `bye` | c2s | – | Graceful close |
| `welcome` | s2c | sid, user, proto, serverTime | Session accepted |
| `msg` | s2c | seq, cid, conv, from, ts, cts, **text** | A stored message (live or sync) |
| `sent` | s2c | cid, seq, ts, dup | ACK of a `send`; `dup=true` = retransmission recognised |
| `synced` | s2c | upTo, count | End of the offline-sync burst |
| `receipt` | s2c | conv, user, upTo | Delivery receipt (another member's cursor) |
| `presence` | s2c | user, online | User came online / went offline |
| `conv` | s2c | id, kind, name, members, removed? | Group created / changed |
| `pong` | s2c | n, t0, t1, **pad?** | Answer to `ping` |
| `error` | s2c | code, ref?, **message** | Request failed (`ref` = cid of a failed send) |

Field types: `str` (≤200 chars, no line breaks), `int` (non-negative safe integer), `bool`, `list` (of str), **body** (free text ≤ 4000 chars).
Conversation ids: `g:general`, `g:<random>` (groups), `dm:<userA>|<userB>` (usernames sorted).

## P1 · WS-JSON

```
→ {"t":"hello","token":"Qx…","since":41}
← {"t":"welcome","sid":"0tPYn42M","user":"alice","proto":"ws-json","serverTime":1764450000000}
← {"t":"msg","seq":42,"cid":"9f…","conv":"g:general","from":"bob","ts":1764450000100,"cts":1764450000090,"text":"hi"}
← {"t":"synced","upTo":42,"count":1}
→ {"t":"ack","upTo":42}
→ {"t":"send","cid":"a1…","conv":"dm:alice|bob","cts":1764450001000,"text":"hello\nbob"}
← {"t":"sent","cid":"a1…","seq":43,"ts":1764450001002,"dup":false}
```

## P2 · LCP/1 (Line Chat Protocol) – custom

```
frame   = start-line LF *( header LF ) LF [ body ]
start   = "LCP/1" SP TYPE              ; type in UPPER case
header  = name ":" SP value            ; one per non-body field, schema order
body    = raw UTF-8 text of the body field (no escaping)
```

Value encoding: `int` → decimal · `bool` → `1`/`0` · `str` → `%`, CR, LF escaped as `%25 %0D %0A` ·
`list` → items joined by `,` (each item also escapes `,` as `%2C`).
An optional body that is present is flagged with the header `has-body: 1` (so "absent" ≠ "empty").

```
LCP/1 SEND
cid: a1b2c3
conv: dm:alice|bob
cts: 1764450001000

hello
bob
```

Decoder rules (any violation → `error{code:"BAD_FRAME"}`; 5 bad frames → connection closed):
magic must be `LCP/1`; type must exist; headers must be `name: value`; no unknown or duplicate headers;
required headers present; integers are digits only; body only for types that have a body field.

**Why it exists / trade-offs:** the type is on the first line (dispatch before parsing), the message text is
sent raw (JSON must escape quotes, backslashes, newlines), there are no braces/quotes around every key
→ ~10 % smaller frames than JSON for typical chat traffic, human-readable in a packet capture.
Cost: we had to write and test our own parser (see `test/codec.test.js`), and nested data is not supported
(every envelope is flat by design).

## P3 · HTTP + Server-Sent Events

```
GET /sse?token=Qx…&since=41 HTTP/1.1          ← downlink, stays open
HTTP/1.1 200 OK
Content-Type: text/event-stream

retry: 2000

data: {"t":"welcome","sid":"0tPYn42M",...}

data: {"t":"synced","upTo":41,"count":0}

: hb                                          ← heartbeat comment every 4 s

POST /sse/cmd HTTP/1.1                        ← uplink, one request per envelope
Authorization: Bearer Qx…
X-Session-Id: 0tPYn42M
Content-Type: application/json

{"t":"send","cid":"a1…","conv":"g:general","cts":1764450001000,"text":"hi"}

HTTP/1.1 200 OK
[{"t":"sent","cid":"a1…","seq":43,"ts":1764450001002,"dup":false}]
```

A POST whose `X-Session-Id` has no live stream gets `409 NO_STREAM`; the client keeps the message in
its outbox and retries after reconnecting. The client sends a `ping` POST every 5 s; a stream whose client
has sent nothing for 10 s is closed by the server (that is how a phone in airplane mode is detected,
because writing into a dead TCP connection does not fail immediately).

## Reliability rules (identical for all protocols)

1. Server assigns a global, strictly increasing `seq` (SQLite `AUTOINCREMENT`).
2. `(sender, cid)` is `UNIQUE` → a retransmitted `send` is answered with the original `sent` (`dup:true`)
   and is **not** stored or forwarded again.
3. The client keeps each message in a persistent outbox until its `sent` arrives; re-sends after every
   reconnect and when an ACK is more than 6 s late.
4. On every (re)connect: `hello{since:lastSeq}` → the server streams all newer messages of the user's
   conversations in `seq` order, then `synced`, *before* registering the session for live pushes – in a
   single synchronous step, so nothing can be missed or reordered in between.
5. Receivers de-duplicate by `seq`; senders replace their pending bubble by `cid`.
6. `ack{upTo}` is cumulative; the server stores it as the user's delivery cursor and sends `receipt`s.
