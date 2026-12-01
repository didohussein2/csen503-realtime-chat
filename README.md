# Real-Time Client-Server Messaging System — CSEN 503

One laptop runs the **server**; every team member's **phone is a client** (mobile web app, no install).
All devices are on the same Wi-Fi network.

* **3 application-layer protocols**, switchable at runtime: WebSocket + JSON, WebSocket + **LCP** (our custom
  text protocol), HTTP POST + Server-Sent Events.
* **Reliable delivery**: global sequence numbers, idempotent sends, persistent outbox with retransmission,
  instant offline sync on reconnect → no loss, no duplication (proven by automated tests).
* **Additional features**: (1) user registration + persistent SQLite storage with full history on any device,
  (2) group chat. Extras: delivery receipts ✓✓, presence, offline mode, live metrics dashboard,
  phone-side network diagnostics, UDP broadcast discovery.

📄 Design document: [`docs/design-document.pdf`](docs/design-document.pdf) · Protocol spec: [`docs/PROTOCOLS.md`](docs/PROTOCOLS.md) ·
Demo plan: [`docs/DEMO.md`](docs/DEMO.md) · Oral-defense prep: [`docs/ORAL_DEFENSE.md`](docs/ORAL_DEFENSE.md)
(The PDF is generated from `docs/design-document.html`: edit it, open it in Chrome/Edge → Print → Save as PDF.)

---

## Quick start

Requirements: **Node.js ≥ 22.13** (Node 24 LTS recommended). No database server needed — SQLite is built into Node.

```bash
npm install          # installs 2 small dependencies: ws, qrcode-terminal
npm start            # starts the server on port 3000
```

The terminal prints the laptop's LAN address and a QR code:

```
Local:      http://localhost:3000
LAN (Wi-Fi): http://192.168.1.23:3000      ← open this on the phones
Dashboard:  http://localhost:3000/dashboard
```

1. Connect the laptop and all phones to **the same Wi-Fi** (a phone hotspot or your own router is safest —
   many university/public networks enable *client isolation*, which blocks device-to-device traffic).
2. On each phone, scan the QR code (or type the LAN URL), **Register**, choose a protocol.
3. Everyone is automatically in the **General** group; tap a person for a direct chat, or **＋ New group**.

If phones cannot connect: allow Node.js through the laptop firewall (Windows: "Allow on private networks"),
make sure the Wi-Fi is marked *Private*, and check the IP printed in the terminal.

Options: `npm start -- --port 8080 --db data/other.db` (or env vars `PORT`, `DB_PATH`).

## Using it

| Where | What |
|---|---|
| ⚙︎ (top of the chat list) | switch protocol live, **Simulate offline**, network diagnostics, dashboard link, log out |
| Chat bubbles | 🕓 queued (offline) · ✓ stored on server · ✓✓ delivered to every recipient · ⚠ rejected |
| `/dashboard` (laptop) | live connections per protocol, msgs/s, KB/s, delivery RTT, CPU, sessions, event log |
| Diagnostics | RTT test from the phone (per protocol, payload size, label "near"/"far"); saved to `data/diagnostics.csv` |

## Tests & benchmarks

```bash
npm test                         # 30 automated tests: codecs, all protocols, offline sync, no loss/dup under churn, groups, auth, persistence
npm run bench                    # performance suite (≈3 min) → results/bench-<date>.md
npm run bench -- --quick         # ≈1 min
npm run bench -- --url http://192.168.1.23:3000   # from a 2nd laptop, over the real Wi-Fi
npm run discover                 # find the server with a UDP broadcast
```

## Repository structure

```
server/
  index.js              entry point: HTTP server, routing, startup banner, shutdown
  config.js             port, DB path, heartbeat … (flags / env vars)
  discovery.js          LAN addresses + UDP broadcast discovery responder      [network/link layer]
  transports/
    websocket.js        WebSocket transport: WS-JSON + WS-LCP, hello, heartbeat [transport layer]
    http-sse.js         HTTP/SSE transport: event stream + POST commands        [transport layer]
  sessions.js           Session (one connected device) + SessionRegistry
  chat.js               ChatService: send, sync, ack/receipts, groups — protocol independent
  db.js                 SQLite schema + prepared statements
  auth.js               registration / login, scrypt password hashing, tokens
  api.js                REST API (auth, users, groups, history, metrics, diagnostics)
  metrics.js            real-time metrics
  http-util.js          body parsing, JSON replies, static files
shared/protocol/        used by BOTH server and browser                          [application layer]
  schema.js             message types + validation
  json-codec.js         Protocol 1/3 encoding
  lcp-codec.js          Protocol 2: LCP/1 custom text protocol
  index.js              protocol registry
public/                 mobile web client
  index.html, styles.css, dashboard.html
  js/app.js             UI
  js/connection.js      reliability layer: reconnect, sync, outbox, ACKs, heartbeat
  js/store.js           local state + de-duplication + localStorage cache
  js/transports/ws.js   WebSocket transport (P1, P2)
  js/transports/sse.js  EventSource + fetch transport (P3)
  js/diagnostics.js     RTT test
  js/api.js, js/util.js
bench/
  client.js             headless Node client (all protocols) used by tests & benchmarks
  loadtest.js           performance evaluation
  discover.js           UDP discovery client
test/                   node:test suites
docs/                   design document (PDF + HTML source), protocol spec, demo plan, defense prep
```

## Suggested ownership (4 members)

Each member should own, commit and be able to explain one area end-to-end
(the TA may ask anyone about anything, so read the others' areas too):

| Member | Area | Main files |
|---|---|---|
| 1 | Network/transport: server bootstrap, WebSocket + SSE transports, heartbeats, discovery | `server/index.js`, `server/transports/*`, `server/discovery.js` |
| 2 | Application protocols: schema, JSON + LCP codecs, protocol spec, codec tests | `shared/protocol/*`, `docs/PROTOCOLS.md`, `test/codec.test.js` |
| 3 | Core logic + additional features: reliability, groups, persistence, auth | `server/chat.js`, `server/db.js`, `server/auth.js`, `server/api.js`, `test/integration.test.js` |
| 4 | Client + evaluation: UI, connection layer, diagnostics, dashboard, benchmarks, report | `public/*`, `bench/*`, `docs/design-document.*` |
