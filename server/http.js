/* LalaTiers — HTTP core: security headers, CORS, router, envelopes.
   Static file serving was removed in the Vercel build (Vercel serves public/
   directly); everything here handles the /api/* surface. */
import { config } from './config.js';
import { get, run } from './db.js';
import { rateLimit, rateHeaders, maybeCleanupRateLimits } from './rateLimit.js';
import { resolveSession, sameOrigin, verifyCsrf } from './sessions.js';
import { readJsonBody } from './util.js';
import { sha256, now } from './util.js';
import { CSP_SCRIPT_HASHES } from './csp.generated.js';

/** Resolve `Authorization: Bearer ltk_...` API keys and enforce scopes. */
async function resolveApiKey(req) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return null;
  const token = auth.slice(7).trim();
  if (!token.startsWith('ltk_')) {
    throw Object.assign(new Error('Invalid API key'), { status: 401 });
  }
  const key = await get('SELECT * FROM api_keys WHERE token_hash=? AND status=\'active\'', sha256(token));
  if (!key) throw Object.assign(new Error('Invalid or revoked API key'), { status: 401 });
  await run('UPDATE api_keys SET last_used_at=? WHERE id=?', now(), key.id);
  return { id: key.id, name: key.name, scopes: JSON.parse(key.scopes) };
}

/* ---------- security headers (mirrored in vercel.json for the CDN paths) ---------- */
export function securityHeaders() {
  const csp = [
    "default-src 'self'",
    // All frontend JavaScript is internal to the three HTML pages; the CSP
    // stays strict by allow-listing the exact SHA-256 hash of each inline
    // script (generated) instead of permitting 'unsafe-inline'.
    `script-src 'self' ${CSP_SCRIPT_HASHES.map((h) => `'${h}'`).join(' ')}`,
    // 'unsafe-inline' covers inline style attributes used by the design system.
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data:",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; ');
  return {
    'Content-Security-Policy': csp,
    'Strict-Transport-Security': 'max-age=63072000; includeSubDomains',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
  };
}

/* ---------- CORS (API allowlist) ---------- */
function corsOriginAllowed(origin) {
  if (!origin) return false;
  if (config.corsOrigins.includes('*')) return true;
  return config.corsOrigins.includes(origin);
}

/** Apply CORS headers for allow-listed origins; answer preflights. Returns
    true when the request was fully handled (OPTIONS preflight). */
export function cors(req, res) {
  const origin = req.headers.origin;
  if (config.corsOrigins.includes('*')) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Vary', 'Origin');
  } else if (corsOriginAllowed(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-CSRF-Token, X-Setup-Token',
      'Access-Control-Max-Age': '86400',
    });
    res.end();
    return true;
  }
  return false;
}

export function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

export function ok(res, data, meta, extraHeaders = {}) {
  sendJson(res, 200, meta ? { ok: true, data, meta } : { ok: true, data }, extraHeaders);
}

export function fail(res, status, message, issues, extraHeaders = {}) {
  const body = { ok: false, error: message };
  if (issues) body.issues = issues;
  sendJson(res, status, body, extraHeaders);
}

/* ---------- tiny router ---------- */
export class Router {
  constructor() { this.routes = []; }
  add(method, pattern, handler, opts = {}) {
    const names = [];
    const rx = new RegExp('^' + pattern.replace(/:[a-zA-Z]+/g, (m) => {
      names.push(m.slice(1));
      return '([^/]+)';
    }) + '$');
    this.routes.push({ method, rx, names, handler, opts });
  }
  get(p, h, o) { this.add('GET', p, h, o); }
  post(p, h, o) { this.add('POST', p, h, o); }
  patch(p, h, o) { this.add('PATCH', p, h, o); }
  delete(p, h, o) { this.add('DELETE', p, h, o); }

  /** Dispatch one request. Returns true if handled. */
  async handle(req, res, pathname) {
    for (const r of this.routes) {
      if (r.method !== req.method) continue;
      const m = r.rx.exec(pathname);
      if (!m) continue;
      const params = Object.fromEntries(r.names.map((n, i) => [n, decodeURIComponent(m[i + 1])]));
      await r.handler(req, res, params);
      return true;
    }
    return false;
  }
}

/* ---------- request context ---------- */
export function clientIp(req) {
  // On Vercel the platform proxy sets x-vercel-forwarded-for / x-forwarded-for.
  const fwd = req.headers['x-vercel-forwarded-for'] || req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length) return fwd.split(',')[0].trim();
  return req.socket?.remoteAddress || '';
}

export async function handleApi(req, res, router, pathname) {
  // CORS first: allow-listed origins can read the public API; preflights end here.
  if (cors(req, res)) return;
  // opportunistic cleanup (1% of requests) instead of a serverless-incompatible timer
  await maybeCleanupRateLimits();
  // global API rate limit
  const ip = clientIp(req);
  const rl = await rateLimit(`api:${ip}`, config.apiRateLimit, config.apiRateWindow);
  if (!rl.allowed) {
    return fail(res, 429, 'Too many requests', null, rateHeaders(rl));
  }
  const headers = rateHeaders(rl);
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  try {
    const apiKey = await resolveApiKey(req); // throws 401 on bad keys
    const sessionCtx = await resolveSession(req) || { session: null, user: null, csrf: null };
    const ctx = { ip, apiKey, ...sessionCtx };
    const isMutating = !['GET', 'HEAD'].includes(req.method);
    if (isMutating) {
      if (!sameOrigin(req)) return fail(res, 403, 'Cross-origin request rejected');
      let body = {};
      if (req.headers['content-type']?.includes('application/json')) {
        try { body = await readJsonBody(req); } catch (e) { return fail(res, e.status || 400, e.message); }
      }
      if (ctx.session && !verifyCsrf(req, ctx, body)) {
        return fail(res, 403, 'Missing or invalid CSRF token');
      }
      ctx.body = body;
    }
    req.ctx = ctx;
    const handled = await router.handle(req, res, pathname, ctx);
    if (!handled) fail(res, 404, 'Not found', null, headers);
  } catch (e) {
    if (res.headersSent) { try { res.end(); } catch {} return; }
    const status = e.status || 500;
    if (status >= 500 && !config.quietErrors) console.error('[api]', e);
    fail(res, status, status >= 500 && config.quietErrors ? 'Internal server error' : e.message, e.issues, headers);
  }
}

/** Rate-limit a specific handler bucket; throws 429 when exceeded. */
export async function limitBucket(req, bucket, limit, windowSec) {
  const key = `${bucket}:${req.ctx?.ip ?? clientIp(req)}`;
  const rl = await rateLimit(key, limit, windowSec);
  if (!rl.allowed) {
    throw Object.assign(new Error('Too many requests'), { status: 429, headers: rateHeaders(rl) });
  }
  return rl;
}
