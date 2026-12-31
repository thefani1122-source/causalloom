const EFFECT_KINDS = new Set([
  'database-write', 'network', 'file-write', 'queue-publish', 'process-execution', 'unknown-effect'
]);

const normalizeSelector = value => String(value).replace(/\s+/g, '').replace(/;$/, '');

/**
 * Validate the declarative project model. It deliberately accepts exact AST
 * selectors rather than executable plugins or user-supplied regular expressions.
 */
export function validateProjectConfig(input) {
  if (input == null) return { schema: 'causalloom.project.v1', include: [], exclude: [], sources: [], effects: [], invariants: [] };
  if (typeof input !== 'object' || Array.isArray(input)) throw new TypeError('.causalloom.json must contain a JSON object.');
  if (input.schema && input.schema !== 'causalloom.project.v1') throw new TypeError('Unsupported CausalLoom project config schema.');

  const paths = key => {
    const list = input[key] ?? [];
    if (!Array.isArray(list) || list.length > 200) throw new TypeError(`${key} must be an array of at most 200 paths.`);
    return list.map((item, index) => {
      if (typeof item !== 'string' || !item.trim() || item.length > 240) throw new TypeError(`${key}[${index}] must be a path or a pattern with * and ** (max 240 chars).`);
      return item.trim().replace(/^\.?\//, '');
    });
  };
  const include = paths('include');
  const exclude = paths('exclude');

  const sources = (input.sources ?? []).map((selector, index) => {
    if (typeof selector !== 'string' || selector.trim().length === 0 || selector.length > 240) {
      throw new TypeError(`sources[${index}] must be a non-empty AST expression selector (max 240 chars).`);
    }
    return normalizeSelector(selector);
  });

  const effects = (input.effects ?? []).map((rule, index) => {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) throw new TypeError(`effects[${index}] must be an object.`);
    if (typeof rule.callee !== 'string' || rule.callee.trim().length === 0 || rule.callee.length > 240) {
      throw new TypeError(`effects[${index}].callee must be a non-empty exact callee selector (max 240 chars).`);
    }
    if (!EFFECT_KINDS.has(rule.kind)) throw new TypeError(`effects[${index}].kind must be one of: ${[...EFFECT_KINDS].join(', ')}.`);
    return { callee: normalizeSelector(rule.callee), kind: rule.kind, label: typeof rule.label === 'string' ? rule.label.slice(0, 120) : normalizeSelector(rule.callee) };
  });

  const invariants = (input.invariants ?? []).map((rule, index) => {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) throw new TypeError(`invariants[${index}] must be an object.`);
    if (typeof rule.id !== 'string' || !/^[a-zA-Z0-9._:-]{1,80}$/.test(rule.id)) throw new TypeError(`invariants[${index}].id must be a stable identifier.`);
    if (typeof rule.statement !== 'string' || rule.statement.trim().length === 0 || rule.statement.length > 1000) {
      throw new TypeError(`invariants[${index}].statement must be non-empty (max 1000 chars).`);
    }
    return { id: rule.id, statement: rule.statement.trim(), severity: ['critical', 'high', 'medium', 'low'].includes(rule.severity) ? rule.severity : 'high' };
  });

  return { schema: 'causalloom.project.v1', include, exclude, sources: [...new Set(sources)], effects, invariants };
}

/** `docs/`, `src/legacy` and `**\/*.gen.ts` as one test on repository paths, or null for an empty list. */
export function pathMatcher(patterns) {
  if (!patterns?.length) return null;
  const tests = patterns.map(pattern => {
    const body = pattern.replace(/\/+$/, '').split(/(\*\*\/|\*\*|\*|\?)/).map(part => ({ '**/': '(?:[^/]+/)*', '**': '.*', '*': '[^/]*', '?': '[^/]' }[part] ?? part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('');
    return new RegExp(`^${body}(?:/|$)`);
  });
  return file => tests.some(test => test.test(file));
}
