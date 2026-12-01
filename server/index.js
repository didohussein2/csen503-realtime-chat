/**
 * Entry point: wires every component together and starts listening.
 *
 *            phones (browser)                         laptop (this process)
 *   ┌───────────────────────────┐        ┌──────────────────────────────────────────┐
 *   │ UI ─ ChatConnection       │  TCP   │ http.Server :3000                         │
 *   │      ├ WsTransport ───────┼───────▶│  ├ /ws   → websocket.js (WS-JSON, WS-LCP) │
 *   │      └ SseTransport ──────┼───────▶│  ├ /sse  → http-sse.js  (HTTP/SSE)        │
 *   │ REST (login, groups) ─────┼───────▶│  ├ /api  → api.js                          │
 *   └───────────────────────────┘        │  └ /*    → static files (public/, shared/) │
 *                                        │        ↓ all transports call ↓             │
 *                                        │  ChatService (chat.js) ── SessionRegistry  │
 *                                        │        ↓                                   │
 *                                        │  SQLite (db.js)        Metrics (metrics.js)│
 *                                        └──────────────────────────────────────────┘
 *
 * Usage:  npm start            (or: node server/index.js --port 3000 --db data/chat.db)
 * Programmatic (tests / benchmarks):  const srv = await startServer({ port: 0, dbPath: ':memory:' })
 */
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { Database } from './db.js';
import { Auth } from './auth.js';
import { ChatService } from './chat.js';
import { SessionRegistry } from './sessions.js';
import { Metrics } from './metrics.js';
import { createApi } from './api.js';
import { attachWebSocket } from './transports/websocket.js';
import { createSseTransport } from './transports/http-sse.js';
import { lanAddresses, startDiscoveryResponder } from './discovery.js';
import { HttpError, sendJson, serveStatic } from './http-util.js';

export async function startServer(overrides = {}) {
  const config = loadConfig(overrides);
  const log = config.quiet ? () => {} : (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

  const db = new Database(config.dbPath);
  const metrics = new Metrics();
  const registry = new SessionRegistry();
  const auth = new Auth(db);
  const chat = new ChatService({ db, registry, metrics, log });
  const api = createApi({ auth, chat, metrics, config });
  const sse = createSseTransport({ chat, auth, metrics, config });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (url.pathname.startsWith('/api/')) {
        if (!(await api.handle(req, res, url))) sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'No such endpoint' } });
        return;
      }
      if (url.pathname === '/sse' && req.method === 'GET') return sse.openStream(req, res, url);
      if (url.pathname === '/sse/cmd' && req.method === 'POST') return await sse.command(req, res);
      if (url.pathname.startsWith('/shared/')) return serveStatic(res, config.sharedDir, url.pathname.slice('/shared/'.length));
      if (url.pathname === '/dashboard') return serveStatic(res, config.publicDir, 'dashboard.html');
      return serveStatic(res, config.publicDir, url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
    } catch (err) {
      if (res.headersSent) return res.destroy();
      if (err instanceof HttpError) return sendJson(res, err.status, { error: { code: err.code, message: err.message } });
      metrics.error(`HTTP ${req.method} ${url.pathname}: ${err.stack || err.message}`);
      sendJson(res, 500, { error: { code: 'INTERNAL', message: 'Internal server error' } });
    }
  });
  server.keepAliveTimeout = 65000;

  const ws = attachWebSocket({ server, chat, auth, metrics, config, log });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, resolve);
  });
  const port = server.address().port;
  config.port = port;

  const discovery = startDiscoveryResponder({ port: config.discoveryPort, httpPort: port, log });

  let metricsTimer = null;
  if (config.consoleMetricsMs > 0 && !config.quiet) {
    metricsTimer = setInterval(() => {
      const s = metrics.snapshot();
      const st = chat.stats();
      const protos = Object.entries(s.protocols).map(([k, p]) => `${k}:${p.active}`).join(' ');
      log(
        `[metrics] conns=${s.activeConnections} (${protos || '-'}) online=${st.onlineUsers.length} ` +
          `msgs/s=${s.rates.chatMsgsPerSec} in=${(s.rates.bytesInPerSec / 1024).toFixed(1)}KB/s ` +
          `out=${(s.rates.bytesOutPerSec / 1024).toFixed(1)}KB/s stored=${st.storedMessages} ` +
          `proc avg=${s.processingMs.avg ?? '-'}ms errors=${s.errors}`,
      );
    }, config.consoleMetricsMs);
  }

  const stop = async () => {
    clearInterval(metricsTimer);
    discovery.close();
    ws.close();
    sse.close();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(() => r()));
    db.close();
  };

  return { server, config, port, url: `http://127.0.0.1:${port}`, chat, metrics, db, stop, log };
}

async function printBanner(port) {
  const addrs = lanAddresses();
  console.log('\n  ╔══════════════════════════════════════════════════════╗');
  console.log('  ║   CSEN 503 Real-Time Messaging Server is running     ║');
  console.log('  ╚══════════════════════════════════════════════════════╝');
  console.log(`  Local:      http://localhost:${port}`);
  for (const a of addrs) console.log(`  LAN (${a.iface}): http://${a.address}:${port}`);
  console.log(`  Dashboard:  http://localhost:${port}/dashboard`);
  if (addrs.length) {
    try {
      const { default: qr } = await import('qrcode-terminal');
      console.log(`\n  Scan to open http://${addrs[0].address}:${port} on a phone (same Wi-Fi):`);
      qr.generate(`http://${addrs[0].address}:${port}`, { small: true });
    } catch {
      /* QR is optional */
    }
  } else {
    console.log('  (No LAN interface found - connect the laptop to Wi-Fi.)');
  }
  console.log('  Press Ctrl+C to stop.\n');
}

// Run directly: node server/index.js
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const srv = await startServer().catch((err) => {
    console.error(`Failed to start: ${err.message}`);
    if (err.code === 'EADDRINUSE') console.error('Port already in use - try: npm start -- --port 3001');
    process.exit(1);
  });
  await printBanner(srv.port);
  process.on('uncaughtException', (err) => {
    // Last line of defence: log and keep serving everybody else.
    srv.metrics.error(`uncaught: ${err.stack || err.message}`);
    console.error(err);
  });
  const shutdown = async () => {
    console.log('\nShutting down...');
    await srv.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
