/**
 * REST API (auxiliary HTTP/JSON protocol used by every client regardless of
 * which messaging protocol it speaks). Chat messages themselves NEVER go
 * through these routes - they use WS-JSON, WS-LCP or HTTP/SSE.
 *
 *   POST /api/register          {username, password, displayName} -> {token, user}
 *   POST /api/login             {username, password}              -> {token, user}
 *   POST /api/logout
 *   GET  /api/me
 *   GET  /api/users                                     all users + online flag
 *   GET  /api/conversations                             my groups + DMs, members, cursors
 *   GET  /api/conversations/:id/messages?before&limit   history (paging, new group members)
 *   POST /api/groups            {name, members[]}       create group   (additional feature #2)
 *   POST /api/groups/:id/members {members[]}            add members
 *   POST /api/groups/:id/leave
 *   GET  /api/metrics           JSON snapshot of server metrics
 *   GET  /api/metrics/stream    SSE: one snapshot per second (dashboard)
 *   POST /api/diagnostics       store an RTT test result from a phone
 *   GET  /api/diagnostics       all stored RTT test results
 *   GET  /api/server-info       LAN URLs + protocol list
 */
import fs from 'node:fs';
import path from 'node:path';
import { AuthError } from './auth.js';
import { ChatError } from './chat.js';
import { HttpError, readJson, sendJson } from './http-util.js';
import { lanAddresses } from './discovery.js';
import { PROTOCOLS } from '../shared/protocol/index.js';

const DIAG_COLUMNS = ['time', 'user', 'label', 'proto', 'count', 'lost', 'min', 'avg', 'p50', 'p95', 'max', 'jitter', 'payloadBytes', 'userAgent'];

export function createApi({ auth, chat, metrics, config }) {
  const diagFile = path.join(config.dataDir, 'diagnostics.csv');

  function requireUser(req) {
    const h = req.headers.authorization || '';
    const user = auth.verify(h.startsWith('Bearer ') ? h.slice(7) : '');
    if (!user) throw new HttpError(401, 'AUTH', 'Please log in again');
    return user;
  }

  const metricsSnapshot = () => metrics.snapshot(chat.stats());

  const routes = [
    ['POST', /^\/api\/register$/, async (req) => {
      const b = await readJson(req);
      return auth.register(b.username, b.password, b.displayName);
    }],
    ['POST', /^\/api\/login$/, async (req) => {
      const b = await readJson(req);
      return auth.login(b.username, b.password);
    }],
    ['POST', /^\/api\/logout$/, async (req) => {
      const h = req.headers.authorization || '';
      auth.logout(h.slice(7));
      return { ok: true };
    }],
    ['GET', /^\/api\/me$/, async (req) => {
      const user = requireUser(req);
      return chat.listUsers().find((u) => u.username === user);
    }],
    ['GET', /^\/api\/users$/, async (req) => {
      requireUser(req);
      return chat.listUsers();
    }],
    ['GET', /^\/api\/conversations$/, async (req) => chat.conversationsOf(requireUser(req))],
    ['GET', /^\/api\/conversations\/([^/]+)\/messages$/, async (req, m, url) => {
      const user = requireUser(req);
      return chat.history(user, decodeURIComponent(m[1]), Number(url.searchParams.get('before')) || 0, Number(url.searchParams.get('limit')) || 200);
    }],
    ['POST', /^\/api\/groups$/, async (req) => {
      const user = requireUser(req);
      const b = await readJson(req);
      return chat.createGroup(user, b.name, b.members);
    }],
    ['POST', /^\/api\/groups\/([^/]+)\/members$/, async (req, m) => {
      const user = requireUser(req);
      const b = await readJson(req);
      return chat.addMembers(user, decodeURIComponent(m[1]), b.members);
    }],
    ['POST', /^\/api\/groups\/([^/]+)\/leave$/, async (req, m) => {
      const user = requireUser(req);
      chat.leaveGroup(user, decodeURIComponent(m[1]));
      return { ok: true };
    }],
    ['GET', /^\/api\/metrics$/, async () => metricsSnapshot()],
    ['GET', /^\/api\/server-info$/, async () => ({
      port: config.port,
      urls: lanAddresses().map((a) => `http://${a.address}:${config.port}`),
      interfaces: lanAddresses(),
      protocols: Object.values(PROTOCOLS).map(({ id, label, subprotocol }) => ({ id, label, subprotocol })),
    })],
    ['POST', /^\/api\/diagnostics$/, async (req) => {
      const user = requireUser(req);
      const b = await readJson(req);
      const row = { ...b, time: new Date().toISOString(), user, userAgent: String(req.headers['user-agent'] || '') };
      const csvCell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      if (!fs.existsSync(diagFile)) fs.writeFileSync(diagFile, DIAG_COLUMNS.join(',') + '\n');
      fs.appendFileSync(diagFile, DIAG_COLUMNS.map((c) => csvCell(row[c])).join(',') + '\n');
      metrics.event(`diagnostics "${row.label}" from ${user}: avg ${row.avg} ms (${row.proto})`);
      return { ok: true };
    }],
    ['GET', /^\/api\/diagnostics$/, async (req) => {
      requireUser(req);
      return fs.existsSync(diagFile) ? fs.readFileSync(diagFile, 'utf8') : DIAG_COLUMNS.join(',') + '\n';
    }],
  ];

  /** Returns true if the request was an API request (handled), false otherwise. */
  async function handle(req, res, url) {
    if (url.pathname === '/api/metrics/stream' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      const tick = () => res.write(`data: ${JSON.stringify(metricsSnapshot())}\n\n`);
      tick();
      const iv = setInterval(tick, 1000);
      req.on('close', () => clearInterval(iv));
      return true;
    }
    for (const [method, re, fn] of routes) {
      const m = re.exec(url.pathname);
      if (!m) continue;
      if (req.method !== method) {
        sendJson(res, 405, { error: { code: 'METHOD', message: 'Method not allowed' } });
        return true;
      }
      try {
        const result = await fn(req, m, url);
        if (typeof result === 'string') {
          res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8' }).end(result);
        } else {
          sendJson(res, 200, result);
        }
      } catch (err) {
        if (err instanceof HttpError || err instanceof AuthError || err instanceof ChatError) {
          sendJson(res, err.status || 400, { error: { code: err.code, message: err.message } });
        } else {
          metrics.error(`API ${req.method} ${url.pathname}: ${err.stack || err.message}`);
          sendJson(res, 500, { error: { code: 'INTERNAL', message: 'Internal server error' } });
        }
      }
      return true;
    }
    return false;
  }

  return { handle };
}
