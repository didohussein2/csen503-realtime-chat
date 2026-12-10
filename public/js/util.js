/** Small browser helpers. */

/**
 * Random unique id for client message ids (cid).
 * Note: crypto.randomUUID() only exists in "secure contexts" (HTTPS/localhost);
 * phones open the app over plain http://192.168.x.x, so we build the id from
 * crypto.getRandomValues(), which is available everywhere.
 */
export function newId() {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

export function fmtTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function fmtDay(ts) {
  const d = new Date(ts);
  const today = new Date();
  const yesterday = new Date(Date.now() - 86400000);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
}

export function debounce(fn, ms) {
  let t;
  return (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
}

/** Summary statistics of an array of numbers (used by diagnostics). */
export function summarize(values) {
  if (!values.length) return { min: null, avg: null, p50: null, p95: null, max: null, jitter: null };
  const s = [...values].sort((a, b) => a - b);
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  let jitter = 0;
  for (let i = 1; i < values.length; i++) jitter += Math.abs(values[i] - values[i - 1]);
  const r = (v) => Math.round(v * 100) / 100;
  return {
    min: r(s[0]),
    avg: r(values.reduce((a, b) => a + b, 0) / values.length),
    p50: r(q(0.5)),
    p95: r(q(0.95)),
    max: r(s[s.length - 1]),
    jitter: r(values.length > 1 ? jitter / (values.length - 1) : 0),
  };
}

/** Initials for avatars. */
export function initials(name) {
  return String(name || '?')
    .split(/[\s_]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join('');
}

/** Stable pleasant color per name. */
export function colorFor(name) {
  let h = 0;
  for (const ch of String(name)) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return `hsl(${h} 55% 45%)`;
}
