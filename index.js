/* LalaTiers — local development server (Node ≥ 22.13).
   Runs the exact same request handler as the Vercel function against either
   a local in-process Postgres (DB_DRIVER=pglite, the default with no
   DATABASE_URL) or a live Neon database (DATABASE_URL=…), and serves public/
   statically. Vercel does NOT use this file — see api/index.js. */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { open } from './db.js';
import { handleRequest } from './app.js';
import { securityHeaders } from './http.js';
import { seedIfDev } from './seed.js';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.json': 'application/json; charset=utf-8', '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8', '.woff2': 'font/woff2',
};
const PUBLIC_DIR = path.join(config.ROOT, 'public');

/* The three self-contained pages (parity with the Vercel rewrites in
   vercel.json) plus the static icon assets. Anything else is a real 404 —
   unknown paths are never disguised as index.html, neither locally nor on
   Vercel, so a missing asset fails loudly instead of silently. */
const PAGE_MAP = {
  '/': 'index.html',
  '/index.html': 'index.html',
  '/admin': 'admin.html',
  '/admin.html': 'admin.html',
  '/tester': 'tester.html',
  '/tester.html': 'tester.html',
};
const STATIC_PREFIXES = ['/icons/'];

function serveStatic(req, res, urlPath) {
  for (const [k, v] of Object.entries(securityHeaders())) res.setHeader(k, v); // parity with the function path (vercel.json does this for the CDN)
  const rel = PAGE_MAP[urlPath] || (STATIC_PREFIXES.some((p) => urlPath.startsWith(p)) ? urlPath : null);
  if (!rel) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
    return;
  }
  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== PUBLIC_DIR) {
    res.writeHead(404).end('Not found');
    return;
  }
  let stat;
  try { stat = fs.statSync(filePath); } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
    return;
  }
  if (!stat.isFile()) { res.writeHead(404).end('Not found'); return; }
  const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
  const immutable = rel.startsWith('/icons/');
  res.writeHead(200, {
    'Content-Type': type,
    'Cache-Control': immutable ? 'public, max-age=604800, immutable' : 'no-cache',
  });
  res.end(fs.readFileSync(filePath));
}

await open();
await seedIfDev();

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://x').pathname;
  if (pathname === '/api' || pathname.startsWith('/api/')) {
    handleRequest(req, res).catch((e) => {
      console.error('[fatal]', e);
      try { res.writeHead(500).end('Internal error'); } catch {}
    });
    return;
  }
  serveStatic(req, res, pathname);
});

const port = Number(process.env.PORT) || 8787;
const host = process.env.HOST || '127.0.0.1';
server.listen(port, host, () => {
  console.log(`LalaTiers server running at http://${host}:${port}`);
  console.log(`Environment: ${config.isProd ? 'production' : 'development'} · DB: ${config.dbUrl ? 'Postgres (DATABASE_URL)' : `pglite (${config.dbFile})`}`);
});

const shutdown = () => {
  console.log('\nShutting down…');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
