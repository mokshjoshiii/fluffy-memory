/* LalaTiers — shared request handler used by BOTH the Vercel function
   (api/index.js) and the local dev server (server/index.js). */
import { config } from './config.js';
import { securityHeaders, handleApi, fail } from './http.js';
import { maintenanceGuard } from './guard.js';
import { publicApi } from './api/public.js';
import { authApi } from './api/auth.js';
import { testerApi } from './api/tester.js';
import { adminApi } from './api/admin.js';
import { ensureDb } from './db.js';

const router = [publicApi, authApi, testerApi, adminApi];
/** Combined router: delegates to every API module; first match wins. */
export const apiRouter = {
  async handle(req, res, pathname) {
    for (const api of router) {
      if (await api.handle(req, res, pathname)) return true;
    }
    return false;
  },
};

export async function handleRequest(req, res) {
  await ensureDb();

  // baseline security headers on every response
  for (const [k, v] of Object.entries(securityHeaders())) res.setHeader(k, v);

  let pathname;
  try {
    pathname = new URL(req.url, 'http://x').pathname;
  } catch {
    res.writeHead(400).end('Bad request');
    return;
  }

  try {
    if (pathname.startsWith('/api/')) {
      // maintenance gate: staff (owner/admin/tester roles) bypass
      if (!(await maintenanceGuard(req, pathname))) {
        res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': '60' });
        res.end(JSON.stringify({ ok: false, error: 'Platform is under maintenance' }));
        return;
      }
      await handleApi(req, res, apiRouter, pathname);
      return;
    }
    fail(res, 404, 'Not found');
  } catch (e) {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: config.quietErrors ? 'Internal server error' : e.message }));
    } else {
      try { res.end(); } catch {}
    }
    if (!config.quietErrors) console.error('[server]', e);
  }
}
