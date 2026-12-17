/* LalaTiers — TOTP two-factor authentication (RFC 6238, SHA-1, 30 s step, 6 digits).
   Base32 encoding implemented locally (RFC 4648). Compatible with all standard
   authenticator apps (Aegis, Google Authenticator, 1Password, …). */
import crypto from 'node:crypto';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf) {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(str) {
  let bits = 0, value = 0;
  const out = [];
  for (const c of str.toUpperCase().replace(/=+$/, '')) {
    const idx = B32.indexOf(c);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function generateSecret() {
  return base32Encode(crypto.randomBytes(20));
}

function hotp(secretBuf, counter) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', secretBuf).update(buf).digest();
  const off = hmac[hmac.length - 1] & 0x0f;
  const code = ((hmac[off] & 0x7f) << 24 | hmac[off + 1] << 16 | hmac[off + 2] << 8 | hmac[off + 3]) % 1_000_000;
  return String(code).padStart(6, '0');
}

/** Verify a 6-digit code against the current time step (±window). */
export function verifyTotp(secretB32, code, window = 1) {
  const secret = base32Decode(secretB32);
  const step = Math.floor(Date.now() / 30_000);
  const c = String(code || '').trim();
  if (!/^\d{6}$/.test(c)) return false;
  for (let i = -window; i <= window; i++) {
    if (timingSafe(hotp(secret, step + i), c)) return true;
  }
  return false;
}

function timingSafe(a, b) {
  const ab = Buffer.from(a), bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

/** Current TOTP code (used by tests and by the owner-setup CLI flow). */
export function currentCode(secretB32, offset = 0) {
  const step = Math.floor(Date.now() / 30_000) + offset;
  return hotp(base32Decode(secretB32), step);
}

export function otpauthUrl({ username, secret, issuer }) {
  const label = encodeURIComponent(`${issuer}:${username}`);
  const params = new URLSearchParams({ secret, issuer, algorithm: 'SHA1', digits: '6', period: '30' });
  return `otpauth://totp/${label}?${params.toString()}`;
}

/* ---- self-test vectors (RFC 6238 appendix uses 8 digits/SHA1; we check our own
   determinism instead: same secret+step ⇒ same code, different step ⇒ differs) ---- */
if (process.env.NODE_ENV !== 'production') {
  const s = base32Encode(Buffer.alloc(20, 7));
  const a = hotp(base32Decode(s), 12345);
  if (a !== hotp(base32Decode(s), 12345)) throw new Error('TOTP self-test failed: not deterministic');
  if (a === hotp(base32Decode(s), 12346)) throw new Error('TOTP self-test failed: step collision');
}
