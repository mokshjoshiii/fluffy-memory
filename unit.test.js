/* LalaTiers — unit tests for the security & ranking primitives (node:test). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hashPassword, verifyPassword, checkPasswordStrength } from '../server/passwords.js';
import { generateSecret, verifyTotp, currentCode, base32Decode, base32Encode } from '../server/totp.js';
import { validate, s, int, bool, enumOf, scores as scoresV, ValidationError } from '../server/validate.js';
import { csvField, csvOf } from '../server/util.js';
import { TIER_POINTS } from '../server/config.js';
import { pgSql } from '../server/db.js';

test('password hashing: scrypt round-trip and rejection', () => {
  const h = hashPassword('CorrectHorse1');
  assert.match(h, /^scrypt\$\d+\$/);
  assert.ok(verifyPassword('CorrectHorse1', h));
  assert.ok(!verifyPassword('correcthorse1', h));
  assert.ok(!verifyPassword('CorrectHorse1', hashPassword('Other2Password')));
});

test('password policy rejects weak passwords', () => {
  assert.ok(checkPasswordStrength('short'));
  assert.ok(checkPasswordStrength('alllowercase'));
  assert.ok(checkPasswordStrength('password123'));
  assert.equal(checkPasswordStrength('Str0ngPassword'), null);
});

test('TOTP: base32 round-trip, verification window, rejection', () => {
  const secret = generateSecret();
  assert.equal(base32Decode(secret).length, 20);
  assert.equal(base32Encode(base32Decode(secret)), secret);
  const code = currentCode(secret);
  assert.ok(verifyTotp(secret, code), 'current code verifies');
  assert.ok(verifyTotp(secret, currentCode(secret, -1)), 'previous step verifies (window)');
  assert.ok(!verifyTotp(secret, currentCode(secret, -7)), 'far past code rejected');
  assert.ok(!verifyTotp(secret, '000000'.replace(/[0-9]/g, (c) => String((+c + 1) % 10))), 'wrong code rejected');
  assert.ok(!verifyTotp(secret, 'abcdef'), 'non-numeric rejected');
});

test('validation: required, coercion, patterns, mass-assignment rejection', () => {
  const schema = {
    name: s({ min: 2, max: 16, pattern: /^[A-Za-z0-9_]+$/ }),
    page: int({ min: 1, max: 10, coerce: true, optional: true, default: 1 }),
    flag: bool({ optional: true }),
    kind: enumOf(['a', 'b']),
  };
  const out = validate(schema, { name: 'Vex_1', page: '3', flag: 'true', kind: 'a' });
  assert.equal(out.page, 3);
  assert.equal(out.flag, true);
  assert.throws(() => validate(schema, { name: 'ok', kind: 'a', hacker: 'x' }), ValidationError);
  assert.throws(() => validate(schema, { name: 'x', kind: 'a' }), /name/);
  assert.throws(() => validate(schema, { name: 'bad name!', kind: 'a' }), /format/);
});

test('validation: score maps are bounded', () => {
  const v = scoresV();
  const ok = v({ aim: 8, movement: 10 }, 'scores', []);
  assert.deepEqual(ok, { aim: 8, movement: 10 });
  const issues = [];
  v({ aim: 11, movement: 0 }, 'scores', issues);
  assert.ok(issues.length >= 2); // out-of-range scores + "at least one valid score"
  const issues2 = [];
  v({ 'bad id': 5 }, 'scores', issues2);
  assert.ok(issues2.length >= 1);
});

test('CSV export neutralizes formula injection (OWASP)', () => {
  assert.equal(csvField('=cmd|crit'), "'=cmd|crit");
  assert.equal(csvField('+SUM(A1)'), "'+SUM(A1)");
  assert.equal(csvField('-2+3'), "'-2+3");
  assert.equal(csvField('@x'), "'@x");
  assert.equal(csvField('safe,value'), '"safe,value"');
  assert.equal(csvField('he said "hi"'), '"he said ""hi"""');
  const csv = csvOf([['a', 'b'], ['=1+1', 'x']]);
  assert.match(csv, /^a,b\r\n'=1\+1,x$/);
});

test('config: tier point table matches the specification', () => {
  assert.deepEqual(TIER_POINTS, {
    HT1: 60, LT1: 45, HT2: 30, LT2: 20, HT3: 10, LT3: 6, HT4: 4, LT4: 3, HT5: 2, LT5: 1, UNR: 0,
  });
});

test('db layer: ? placeholders convert to Postgres $n in order', () => {
  assert.equal(pgSql('SELECT * FROM t WHERE a = ? AND b = ?'), 'SELECT * FROM t WHERE a = $1 AND b = $2');
  assert.equal(pgSql('INSERT INTO t (a,b) VALUES (?,?) ON CONFLICT (a) DO UPDATE SET b=excluded.b'), 'INSERT INTO t (a,b) VALUES ($1,$2) ON CONFLICT (a) DO UPDATE SET b=excluded.b');
});
