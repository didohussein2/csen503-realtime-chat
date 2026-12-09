# Oral defense preparation

Each member gets ~1 minute per question and may be asked about **any** part. Read every answer, then open
the referenced file and find the lines yourself — the TA will ask you to point at code.
Answer in your own words; do not memorise these sentences.

## Network / link layer

**Q: How do the phones find and reach the server?**
The server listens on `0.0.0.0:3000` (all interfaces) — `server/config.js`. At start-up it lists the laptop's
non-internal IPv4 addresses (`server/discovery.js → lanAddresses()`) and prints a QR code. Phones on the same
Wi-Fi are in the same IP subnet, so the access point delivers frames between them at layer 2 — no routing,
no NAT/port-forwarding. We also implemented UDP broadcast discovery on port 41234 (`startDiscoveryResponder`,
`bench/discover.js`): a client broadcasts `CHAT_DISCOVER` to 255.255.255.255, the server replies by unicast.
Browsers cannot send UDP, so the phones use the QR/URL; the CLI tools use broadcast.

**Q: Why might it not work on the university Wi-Fi?**
"Client/AP isolation": the access point refuses to forward frames between two wireless clients, so the phone
never reaches the laptop even though both have IPs. Fix: a hotspot or own router. Also the OS firewall.

**Q: What is 0.0.0.0 vs 127.0.0.1?**
127.0.0.1 is loopback only (the laptop itself). 0.0.0.0 binds every interface, including Wi-Fi.

## Transport layer

**Q: TCP or UDP? Why?**
TCP for everything (WebSocket and HTTP both run on TCP). Chat needs every message, in order — TCP gives us
reliable, ordered byte streams, congestion control, and the browser has no raw UDP API anyway.

**Q: How do you support many clients at the same time?**
Node's event loop with non-blocking sockets: one thread handles thousands of connections, each socket raises
events when data arrives (`ws.on('message')`, `req.on('data')`). No thread per client. Each connected device
is a `Session` (`server/sessions.js`); `SessionRegistry` maps user → set of sessions (a user may have many
devices). Benchmarks: 200 simultaneous clients with zero loss.

**Q: Does TCP not already guarantee no loss? Why do you need seq numbers and ACKs?**
TCP only guarantees delivery while the connection lives. When a phone's Wi-Fi drops, bytes in flight or in
the socket buffers are lost and the app is not told which ones. So we need application-level reliability:
seq numbers + `since` sync for the downlink and an outbox + `sent` ACK + retransmission for the uplink.

**Q: How do you detect a dead connection (phone left Wi-Fi without closing)?**
Half-open TCP connections send nothing. Server: WebSocket ping frame every 4 s; if the previous ping got no
pong → `terminate()` (`transports/websocket.js`, heartbeat interval), so the phone leaves the connection count
within 4-8 s. SSE: the server closes a stream whose client sent no request for 10 s (`transports/http-sse.js`,
`session.lastSeen`). Client: application `ping` every 5 s, no `pong` within 4 s → treat as dead and reconnect
(`public/js/connection.js #heartbeat`). The browser `offline`/`online` events (airplane mode on/off) drop the
connection / reconnect immediately.

**Q: What happens when a client closes its socket?** (grading item)
`'close'` handler → `ChatService.closeSession()` removes only that session from the registry, broadcasts
`presence offline` if it was the user's last device. Every write goes through `Session.send()`, which catches
errors, so one broken socket can never throw into the loop that serves others. Tested in
`test/integration.test.js` ("server gracefully handles a closed socket").

**Q: What is Nagle's algorithm and why disable it?**
Nagle delays small TCP segments to merge them. Chat frames are tiny, so we call `setNoDelay(true)` to send
them immediately (lower latency).

**Q: What is a slow consumer?**
A client that cannot read as fast as we write — its socket buffer grows. If more than 2 MB is queued we drop
it (`maxBufferedBytes`); it reconnects and syncs with `since`.

## Reliability (no loss / no duplication / instant sync)

**Q: Walk me through sending one message.**
1. Client creates `cid` (random id), shows the bubble with 🕓, stores it in the outbox (localStorage).
2. `send{cid, conv, cts, text}` → server validates, checks membership, `INSERT` → SQLite gives `seq`.
3. Server replies `sent{cid, seq}` (bubble ✓) and pushes `msg{seq,…}` to every session of every member.
4. Receivers add it (dedup by seq) and send `ack{upTo}` → server updates their cursor → `receipt` to sender (✓✓).

**Q: How do you avoid duplicates if the client retransmits?**
`UNIQUE(sender, cid)` in the `messages` table. Before inserting, `handleSend` looks up `(sender, cid)`; if it
exists it replies `sent{…, dup:true}` with the original seq and does **not** forward it again. Receivers also
ignore a seq they already have.

**Q: How does a phone that was offline get the missed messages without refreshing?**
It remembers `lastSeq`. The client reconnects automatically (exponential backoff, plus immediately on the
browser `online` event and when the app becomes visible). The first frame is `hello{since:lastSeq}`; the server
sends all messages of the user's conversations with `seq > since`, in order, then `synced`.

**Q: Could a message arrive between the sync query and registering the live session, and get lost?**
No. In `openSession()` the backlog query, sending it, and `registry.add()` run in one synchronous block.
Node is single-threaded and `node:sqlite` is synchronous, so no other handler (no insert) can run in between.

**Q: Why not advance `lastSeq` when the `sent` ACK of my own message arrives?**
With HTTP/SSE the ACK comes on the POST response while other messages come on the stream; the ACK could
overtake an older message still in flight. Advancing past it could skip that message on the next sync. So
`lastSeq` only advances from the ordered stream (`msg`, `synced`).

## Application layer / protocols

**Q: Which application protocols did you implement and how do they differ?**
WS-JSON (JSON objects in WebSocket frames), WS-LCP (our own line-based text format in WebSocket frames),
HTTP/SSE (JSON; downlink as Server-Sent Events, uplink as HTTP POSTs). Same message types for all three —
see the table in `docs/PROTOCOLS.md`. The chat logic never knows which one is used: transports wrap the
socket in a `Session` with `send(envelope)`.

**Q: Explain LCP. Why design it?** (`shared/protocol/lcp-codec.js`)
First line `LCP/1 TYPE`, then `name: value` headers, blank line, then the message text raw. No braces/quotes,
no escaping of the text → ~10 % smaller than JSON, readable in Wireshark, type known from line 1. Escaping:
only `%`, CR, LF (and `,` in lists) inside headers. Strict decoder: unknown/duplicate/missing headers → error.

**Q: How do you guarantee correct encapsulation?**
One schema (`shared/protocol/schema.js`) used by server and browser. Every frame is validated on encode and
decode: required fields, types, lengths, direction, no unknown fields. Codec tests round-trip every type with
newlines, emoji, Arabic, quotes, `%0A` literals, commas. 5 bad frames → connection closed.

**Q: How is the protocol chosen on a WebSocket?**
The client passes the sub-protocol (`new WebSocket(url, ['chat.lcp.v1'])`) → header `Sec-WebSocket-Protocol`;
the server's `handleProtocols` accepts it and picks the matching codec.

**Q: What is SSE? Why is HTTP/SSE slower and bigger?**
A normal HTTP response that never ends; the server writes `data: …\n\n` events. It is one-way, so the client
sends with separate POST requests — each carries ~250-400 bytes of HTTP headers and a request/response
round-trip, whereas a WebSocket frame has 2-6 bytes of framing (6-14 from client, due to masking).

**Q: What is the REST API for, then?**
Auxiliary protocol for non-real-time things: register/login, user list, group management, history pages,
metrics, diagnostics. Chat messages never go through it.

## Additional features

**Q: How are passwords stored?** scrypt (memory-hard KDF) with a random 16-byte salt; compared with
`timingSafeEqual`. Login returns a random 32-byte token per device (`server/auth.js`).

**Q: Persistence / history across devices?** SQLite file `data/chat.db` (`server/db.js`): users, sessions,
conversations, members, messages. A new device logs in with `since = 0` → receives all history.

**Q: How does group chat work?** `conversations` + `members` tables. On `send`, the server looks up the
members and pushes to all their sessions. Non-members are rejected (`NOT_MEMBER`). Creating/changing a group
pushes a `conv` event; new members fetch older history via REST. DMs are conversations too
(`dm:alice|bob`, created on first message).

**Q: How do delivery receipts work?** Cumulative `ack{upTo}` → `users.delivered_seq`. The server finds the
conversations with new messages from others in `(old, new]` and sends `receipt` to their members.
The sender shows ✓✓ when every other member's cursor ≥ message seq.

## Metrics & performance

**Q: What metrics does the server provide?** Active/total connections per protocol, frames & bytes in/out,
rates over the last 5 s, chat msgs/s, send processing time, delivery RTT (push → ACK, server clock only), CPU,
memory, live sessions, event log — `/api/metrics`, `/dashboard`, and a terminal line every 10 s.

**Q: How did you measure latency without synchronising clocks?**
Benchmarks: sender and receiver run in the same process → one clock, exact one-way latency. Phones: RTT
(ping → pong on the phone's own clock). Server: delivery RTT using only the server clock.

**Q: Results?** (fill in from your `results/bench-*.md` and phone diagnostics)
Loopback: < 1 ms one-way for WS, ~1-2 ms for HTTP/SSE; LCP ~10 % fewer bytes than JSON; HTTP/SSE uses
~2-9× more wire bytes per message (headers); 200 clients with 0 loss/0 duplicates; near vs far AP: …

## LLM use
Be honest about what an assistant generated and what you changed, verified and tested. Be able to modify any
function live (e.g. "change the heartbeat to 5 s", "add a field to `msg`" → schema + both codecs + tests).

## Questions taken from the grading rubric (V1)

**Q: Show the main design decision of each additional feature in the code.**
- Registration/persistence: `server/auth.js` `register()`/`login()` (scrypt + salt, `timingSafeEqual`);
  `server/db.js` schema (`messages.seq AUTOINCREMENT`, `UNIQUE(sender, cid)`); `server/chat.js` `handleSend()`
  sends `sent` only after `insertMsg.run(...)` → an acknowledged message survives a restart.
- Group chat: `server/chat.js` `#membersForSend()` + the `registry.toUsers(members, msg, …)` fan-out
  (one stored copy, pushed to every member's sessions); `createGroup()` / `addMembers()` / `leaveGroup()`.

**Q: What are the known limits of your features?** (they are in the PDF, section 5)
Plain HTTP on the LAN (passwords not encrypted on the air), tokens never expire, one server/one DB file,
1500 cached messages per chat on a phone; groups have no admin/remove, General can't be left, send cost
grows with group size, new members get the last 200 old messages, max 256 members.

**Q: How is protocol B different from A?** Same transport (WebSocket) and same message types; different
syntax. JSON quotes every key and escapes the text; LCP has a start line, `name: value` headers and the text
raw after an empty line → ~11 % fewer bytes; we wrote and tested our own strict parser (`lcp-codec.js`).

**Q: How fast does the server notice a phone that disappeared?** WebSocket: 4-8 s (ping every 4 s).
HTTP/SSE: 10 s without any request from the phone. Watch the active-connection count on `/dashboard`.
