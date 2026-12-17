#!/usr/bin/env node
/* LalaTiers — create the initial Owner account directly in the database.
   Usage:
     node scripts/create-owner.js --username <id> --display <name>
   The script prompts for a password (hidden input via stdin raw mode) and a
   TOTP verification code so the owner completes 2FA enrollment immediately.
   Non-interactive mode (for one-off consoles without a TTY, e.g. a Render
   build command): append --password '<pw>' --no-verify. The TOTP secret is
   still printed — scan it immediately; sign-in requires a code from it.
   Requires DATABASE_URL (Neon) to be set, or runs on the local pglite DB. */
import readline from 'node:readline/promises';
import { open, get, run, tx } from '../server/db.js';
import { hashPassword, checkPasswordStrength } from '../server/passwords.js';
import { generateSecret, verifyTotp, otpauthUrl } from '../server/totp.js';
import { uid, now } from '../server/util.js';
import { userByName, hasOwner } from '../server/auth.js';

const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const username = arg('username');
const display = arg('display');

if (!username) {
  console.error('Usage: node scripts/create-owner.js --username <id> [--display <name>]');
  console.error('Example: node scripts/create-owner.js --username lala --display "Lala"');
  process.exit(1);
}

await open();

if (await hasOwner()) {
  console.error('An owner account already exists. The web setup is closed; use password reset instead.');
  process.exit(1);
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

function hiddenQuestion(prompt) {
  return new Promise((resolve) => {
    process.stdout.write(prompt);
    const chars = [];
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    const onData = (ch) => {
      if (ch === '\r' || ch === '\n') {
        process.stdin.setRawMode(false);
        process.stdin.pause();
        process.stdin.removeListener('data', onData);
        process.stdout.write('\n');
        resolve(chars.join(''));
      } else if (ch === '\u0003') { // Ctrl+C
        process.exit(1);
      } else if (ch === '\u007f' || ch === '\b') {
        chars.pop();
      } else {
        chars.push(ch);
        process.stdout.write('*');
      }
    };
    process.stdin.on('data', onData);
  });
}

const pwArg = arg('password');
const noVerify = args.includes('--no-verify');
let pw;
if (pwArg !== undefined) {
  pw = pwArg; // non-interactive: password passed as a flag (run once, in a private console)
} else {
  pw = await hiddenQuestion('Owner password (min 8, mixed case/digits): ');
  const pw2 = await hiddenQuestion('Confirm password: ');
  if (pw !== pw2) { console.error('\n✗ Passwords do not match'); process.exit(1); }
}
const strength = checkPasswordStrength(pw);
if (strength) { console.error(`\n✗ ${strength}`); process.exit(1); }

const secret = generateSecret();
const id = uid('u');
await tx(async () => {
  await run(`INSERT INTO users (id,username,display,password_hash,status,totp_secret,totp_enabled,created_at) VALUES (?,?,?,?,'active',?,0,?)`,
    id, username, display || username, hashPassword(pw), secret, now());
  await run('INSERT INTO user_roles (user_id,role_id) VALUES (?,?) ON CONFLICT (user_id,role_id) DO NOTHING', id, 'owner');
  console.log(`\n✓ Owner account @${username} created.`);
});
console.log('\n═══ Two-factor enrollment (mandatory for owners) ═══');
console.log(`Add this secret to your authenticator app (Aegis, 1Password, Google Authenticator…):`);
console.log(`\n    ${secret}\n`);
console.log(`Or scan this URI: ${otpauthUrl({ username, secret, issuer: 'LalaTiers' })}`);
if (noVerify) {
  console.log('--no-verify: skipping the code check. Scan the secret above NOW — sign-in will ask for a 6-digit code from it.');
} else {
  const code = await rl.question('\nEnter the 6-digit code from your app to finish enrollment: ');
  if (!verifyTotp(secret, code)) {
    console.error('✗ Code did not verify. The account exists but 2FA is NOT enabled — delete the row and retry.');
    process.exit(1);
  }
}
await run('UPDATE users SET totp_enabled=1 WHERE id=?', id);
console.log('✓ 2FA enrolled. The owner can now sign in on the website with ID + password + 2FA code.');
rl.close();
process.exit(0);
