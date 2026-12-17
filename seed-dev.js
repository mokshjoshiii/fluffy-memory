#!/usr/bin/env node
/* LalaTiers — seed the current database with development demo data.
   Refuses in production. Requires DATABASE_URL (Neon), or runs on the local
   pglite database. */
import { config } from '../server/config.js';
import { open } from '../server/db.js';
import { seed } from '../server/seed.js';

if (config.isProd) {
  console.error('✗ Refusing to seed demo data in production (NODE_ENV=production).');
  process.exit(1);
}
await open();
await seed();
console.log('✓ dev seed complete — demo players, queue and announcements added.');
console.log('  Demo staff (password change forced on first login):');
console.log('    owner  / Owner#Demo1234');
console.log('    admin  / Admin#Demo1234');
console.log('    tester / Tester#Demo1234');
process.exit(0);
