/* LalaTiers — small shared utilities. */
import crypto from 'node:crypto';

export const uid = (prefix) => `${prefix}_${crypto.randomBytes(9).toString('base64url')}`;

export const now = () => Date.now();
export const DAY = 86_400_000;

/** URL-safe random secret, `bytes` entropy. */
export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

export const timingSafeEqualStr = (a, b) => {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) {
    // still run a comparison to keep timing flat
    crypto.timingSafeEqual(ab, ab);
    return false;
  }
  return crypto.timingSafeEqual(ab, bb);
};

export function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

export function fmtDate(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

export function fmtDT(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) + ' ' +
    d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
}

export function ago(ts) {
  if (!ts) return '—';
  const s = (Date.now() - ts) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  const d = Math.floor(s / 86400);
  if (d < 30) return `${d}d ago`;
  if (d < 365) return `${Math.floor(d / 30)}mo ago`;
  return `${Math.floor(d / 365)}y ago`;
}

/** OWASP CSV formula-injection guard + RFC 4180 quoting. */
export function csvField(v) {
  let s = String(v ?? '');
  s = s.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, ''); // strip control chars
  if (/^[=+\-@\[\t\r]/.test(s)) s = `'${s}`;          // neutralize formulas
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function csvOf(rows) {
  return rows.map((r) => r.map(csvField).join(',')).join('\r\n');
}

/** Defensive JSON body reader with a hard size cap. */
export function readJsonBody(req, limitBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limitBytes) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

/** URLSearchParams for a raw request URL. */
export function queryOf(req) {
  return new URL(req.url, 'http://localhost').searchParams;
}

/** Paginated int query param with bounds. */
export function pageParams(req, { defPage = 1, defPer = 20, maxPer = 50 } = {}) {
  const q = queryOf(req);
  const page = Math.max(1, Math.min(1_000_000, parseInt(q.get('page'), 10) || defPage));
  const per = Math.min(maxPer, Math.max(1, parseInt(q.get('per'), 10) || defPer));
  return { page, per, q };
}
