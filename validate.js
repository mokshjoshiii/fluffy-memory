/* LalaTiers — declarative request validation (the no-dependency stand-in for Zod).
   Every API endpoint validates its input through this module; nothing reaches the
   database unvalidated. */

export class ValidationError extends Error {
  constructor(issues) {
    super(issues.map((i) => `${i.path}: ${i.msg}`).join('; '));
    this.status = 400;
    this.issues = issues;
  }
}

const str = (v) => typeof v === 'string';
const num = (v) => typeof v === 'number' && Number.isFinite(v);

function makeCheck(type, opts) {
  return (value, path, issues) => {
    if (value === undefined || value === null) {
      if (opts.optional) return opts.default;
      issues.push({ path, msg: 'required' });
      return undefined;
    }
    const coerce = opts.coerce && (typeof value === 'string' || typeof value === 'number');
    if (type === 'string') {
      if (!str(value)) { issues.push({ path, msg: 'must be a string' }); return undefined; }
      let s = value;
      if (opts.trim !== false) s = s.trim();
      if (opts.min != null && s.length < opts.min) { issues.push({ path, msg: `must be at least ${opts.min} characters` }); return undefined; }
      if (opts.max != null && s.length > opts.max) { issues.push({ path, msg: `must be at most ${opts.max} characters` }); return undefined; }
      if (opts.pattern && !opts.pattern.test(s)) { issues.push({ path, msg: opts.patternMsg || 'has an invalid format' }); return undefined; }
      if (opts.lower) s = s.toLowerCase();
      return s;
    }
    if (type === 'int') {
      let n = coerce ? Number(value) : value;
      if (!num(n) || !Number.isInteger(n)) { issues.push({ path, msg: 'must be an integer' }); return undefined; }
      if (opts.min != null && n < opts.min) { issues.push({ path, msg: `must be ≥ ${opts.min}` }); return undefined; }
      if (opts.max != null && n > opts.max) { issues.push({ path, msg: `must be ≤ ${opts.max}` }); return undefined; }
      return n;
    }
    if (type === 'float') {
      let n = coerce ? Number(value) : value;
      if (!num(n)) { issues.push({ path, msg: 'must be a number' }); return undefined; }
      if (opts.min != null && n < opts.min) { issues.push({ path, msg: `must be ≥ ${opts.min}` }); return undefined; }
      if (opts.max != null && n > opts.max) { issues.push({ path, msg: `must be ≤ ${opts.max}` }); return undefined; }
      return n;
    }
    if (type === 'bool') {
      if (typeof value === 'boolean') return value;
      if (opts.coerce !== false && (value === '1' || value === 'true' || value === '0' || value === 'false' || value === 0 || value === 1)) {
        return value === '1' || value === 'true' || value === 1;
      }
      issues.push({ path, msg: 'must be a boolean' });
      return undefined;
    }
    if (type === 'enum') {
      if (!opts.values.includes(value)) { issues.push({ path, msg: `must be one of: ${opts.values.join(', ')}` }); return undefined; }
      return value;
    }
    return undefined;
  };
}

export const s = (opts = {}) => makeCheck('string', opts);
export const int = (opts = {}) => makeCheck('int', opts);
export const float = (opts = {}) => makeCheck('float', opts);
export const bool = (opts = {}) => makeCheck('bool', opts);
export const enumOf = (values, opts = {}) => makeCheck('enum', { ...opts, values });

/** Score objects: map of criterion id → integer 1..10 */
export const scores = () => (value, path, issues) => {
  if (value === undefined || value === null) { issues.push({ path, msg: 'required' }); return undefined; }
  if (typeof value !== 'object' || Array.isArray(value)) { issues.push({ path, msg: 'must be an object' }); return undefined; }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (!/^[a-z][a-z0-9_]{1,31}$/.test(k)) { issues.push({ path: `${path}.${k}`, msg: 'invalid criterion id' }); continue; }
    if (!num(v) || !Number.isInteger(v) || v < 1 || v > 10) { issues.push({ path: `${path}.${k}`, msg: 'must be an integer 1–10' }); continue; }
    out[k] = v;
  }
  if (!Object.keys(out).length) { issues.push({ path, msg: 'at least one score is required' }); return undefined; }
  if (Object.keys(out).length > 40) { issues.push({ path, msg: 'too many criteria' }); return undefined; }
  return out;
};

/** Validate `input` against a schema object; returns the cleaned object. */
export function validate(schema, input) {
  const issues = [];
  const out = {};
  const src = (input && typeof input === 'object' && !Array.isArray(input)) ? input : {};
  for (const [key, check] of Object.entries(schema)) {
    const v = check(src[key], key, issues);
    if (v !== undefined) out[key] = v;
  }
  // reject unexpected keys (mass-assignment protection)
  for (const k of Object.keys(src)) {
    if (!(k in schema) && !k.startsWith('_')) issues.push({ path: k, msg: 'unexpected field' });
  }
  if (issues.length) throw new ValidationError(issues);
  return out;
}
