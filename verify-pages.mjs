/* LalaTiers — frontend/deployment preflight (dev tool, not a build step).
 *
 * Run after editing any of the three HTML pages or vercel.json:
 *   node scripts/verify-pages.mjs
 *
 * Checks:
 *   1. exactly the three pages exist and are non-trivial,
 *   2. every inline <script> parses (node --check),
 *   3. the SHA-256 of each inline script matches server/csp.generated.js AND
 *      the script-src hashes inside vercel.json (so the strict CSP cannot drift),
 *   4. no external .js/.css assets sneak back into public/,
 *   5. vercel.json stays minimal and safe: /api rewrites to the function,
 *      /admin and /tester map to their pages, and there is NO catch-all
 *      rewrite that could disguise a missing asset as index.html.
 * Exit code 0 = ready to deploy.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
let failures = 0;
const fail = (m) => { console.error('✗ ' + m); failures++; };
const pass = (m) => console.log('✓ ' + m);

const pages = ['index.html', 'admin.html', 'tester.html'];
const found = readdirSync(PUBLIC).filter((f) => f.endsWith('.html')).sort();
if (JSON.stringify(found) !== JSON.stringify([...pages].sort())) fail(`public/ must contain exactly ${pages.join(', ')} — found: ${found.join(', ') || '(none)'}`);
else pass('public/ contains exactly the three pages');

const hashes = pages.map((p) => {
  const html = readFileSync(path.join(PUBLIC, p), 'utf8');
  const m = html.match(/<script>\n([\s\S]*)\n<\/script>/);
  if (!m) { fail(`${p}: inline <script> block not found`); return null; }
  const code = m[1];
  if (code.includes('</script')) fail(`${p}: inline script contains </script`);
  try {
    execFileSync(process.execPath, ['--check', '--input-type=commonjs'], { input: code });
    pass(`${p}: inline script parses (${(code.length / 1024).toFixed(1)} KiB)`);
  } catch (e) {
    fail(`${p}: inline script has a syntax error — ${e.stderr?.toString().split('\n')[0]}`);
  }
  return 'sha256-' + createHash('sha256').update('\n' + code + '\n').digest('base64');
});

let generated = [];
try {
  generated = (await import(path.join(ROOT, 'server', 'csp.generated.js'))).CSP_SCRIPT_HASHES;
  if (JSON.stringify([...generated].sort()) !== JSON.stringify([...hashes].sort())) {
    fail('server/csp.generated.js does not match the current inline scripts — regenerate it');
  } else pass('server/csp.generated.js matches the inline scripts');
} catch { fail('server/csp.generated.js missing or unreadable'); }

let vercel;
try {
  vercel = JSON.parse(readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
  const cspHeader = vercel.headers?.[0]?.headers?.find((h) => h.key === 'Content-Security-Policy')?.value || '';
  const inCsp = hashes.every((h) => cspHeader.includes(`'${h}'`));
  if (!inCsp) fail('vercel.json CSP script hashes do not match the inline scripts — regenerate vercel.json');
  else pass('vercel.json CSP hashes match the inline scripts');
  const rewrites = vercel.rewrites || [];
  const catchAll = rewrites.find((r) => r.destination === '/index.html' && /\/\(\(\?!\?\!?\(?api\/?\)?.*\)\.\*\)|\/\(\.\*\)|\/:path\*$/.test(r.source));
  if (catchAll) fail(`catch-all rewrite to /index.html found (${catchAll.source}) — missing assets would be disguised as HTML`);
  else pass('no catch-all rewrite that can disguise missing assets as index.html');
  for (const [src, dest] of [['/api/(.*)', '/api/index'], ['/api', '/api/index'], ['/admin', '/admin.html'], ['/tester', '/tester.html']]) {
    if (!rewrites.some((r) => r.source === src && r.destination === dest)) fail(`missing rewrite ${src} → ${dest}`);
  }
  pass('required rewrites present (/api, /admin, /tester)');
  if (vercel.outputDirectory !== 'public') fail('vercel.json outputDirectory should be pinned to "public"');
  else pass('outputDirectory pinned to public/');
} catch (e) { fail('vercel.json unreadable: ' + e.message); }

const stray = [];
(function walk(dir) {
  for (const f of readdirSync(dir)) {
    const p = path.join(dir, f);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.(js|mjs|css)$/.test(f)) stray.push(path.relative(PUBLIC, p));
  }
})(PUBLIC);
if (stray.length) fail(`external frontend assets must not return (internal CSS/JS policy): ${stray.join(', ')}`);
else pass('no external .js/.css files in public/ (all CSS+JS is internal)');

if (failures) { console.error(`\n${failures} check(s) failed — fix before deploying.`); process.exit(1); }
console.log('\nAll checks passed — ready to deploy.');
