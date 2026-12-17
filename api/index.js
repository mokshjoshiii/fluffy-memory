/* LalaTiers — Vercel serverless function entry.
   vercel.json rewrites every /api/* request here; static assets are served
   straight from public/ by Vercel's CDN. The same handler as the local dev
   server runs, against Neon Postgres via DATABASE_URL. */
import { handleRequest } from '../server/app.js';

export default async function handler(req, res) {
  try {
    await handleRequest(req, res);
  } catch (e) {
    console.error('[function]', e);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Internal server error' }));
    } else {
      try { res.end(); } catch {}
    }
  }
}

// keep headroom for the ranking engine's transaction bursts
export const config = { maxDuration: 15 };
