/**
 * Server configuration. Every value can be overridden with an environment
 * variable or a command-line flag, e.g.:
 *    PORT=8080 node server/index.js
 *    node server/index.js --port 8080 --db data/bench.db
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function flag(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

export function loadConfig(overrides = {}) {
  return {
    root: ROOT,
    /** 0.0.0.0 = listen on every interface, so phones on the Wi-Fi can reach us. */
    host: overrides.host ?? flag('host') ?? process.env.HOST ?? '0.0.0.0',
    port: Number(overrides.port ?? flag('port') ?? process.env.PORT ?? 3000),
    dbPath: overrides.dbPath ?? flag('db') ?? process.env.DB_PATH ?? path.join(ROOT, 'data', 'chat.db'),
    /** UDP port for LAN discovery (broadcast "who is the chat server?"). 0 disables it. */
    discoveryPort: Number(overrides.discoveryPort ?? flag('discovery-port') ?? process.env.DISCOVERY_PORT ?? 41234),
    /** Interval of transport-level heartbeats (WS ping frames / SSE comments). */
    heartbeatMs: Number(overrides.heartbeatMs ?? 15000),
    /** Max bytes queued on one socket before we drop it (slow consumer protection). */
    maxBufferedBytes: 2 * 1024 * 1024,
    /** Print a metrics line to the terminal every N ms (0 = off). */
    consoleMetricsMs: Number(overrides.consoleMetricsMs ?? flag('metrics-interval') ?? 10000),
    quiet: overrides.quiet ?? process.argv.includes('--quiet'),
    publicDir: path.join(ROOT, 'public'),
    sharedDir: path.join(ROOT, 'shared'),
    dataDir: path.join(ROOT, 'data'),
  };
}
