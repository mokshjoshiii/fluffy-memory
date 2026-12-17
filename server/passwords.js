/* LalaTiers — password hashing.
   scrypt (RFC 7914) via node:crypto — a memory-hard KDF in the same family as
   Argon2id/bcrypt. Chosen because the zero-dependency runtime cannot ship native
   Argon2; parameters are configurable and the hash string records them, so
   upgrading N in the future still verifies old hashes. Format:
   scrypt$N$r$p$saltB64$hashB64 */
import crypto from 'node:crypto';
import { config } from './config.js';

const KEYLEN = 64;

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const { N, r, p } = config.scrypt;
  const hash = crypto.scryptSync(String(password), salt, KEYLEN, { N, r, p });
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifyPassword(password, stored) {
  try {
    const [algo, Ns, rs, ps, saltB64, hashB64] = String(stored).split('$');
    if (algo !== 'scrypt') return false;
    const salt = Buffer.from(saltB64, 'base64');
    const expected = Buffer.from(hashB64, 'base64');
    const actual = crypto.scryptSync(String(password), salt, expected.length, {
      N: Number(Ns), r: Number(rs), p: Number(ps),
    });
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/** Password policy: length + basic composition; rejects known-bad patterns. */
export function checkPasswordStrength(pw) {
  const p = String(pw || '');
  if (p.length < 8) return 'Password must be at least 8 characters';
  if (p.length > 128) return 'Password must be at most 128 characters';
  if (!/[a-z]/.test(p) || !/[A-Z0-9]/.test(p)) return 'Password must mix upper/lower case letters or digits';
  if (/^(?:password|admin|tester|lalatiers|12345678|qwerty)/i.test(p)) return 'Password is too common';
  return null;
}
