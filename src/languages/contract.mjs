/**
 * Language adapter contract and the language-neutral fact vocabulary.
 *
 * Every adapter turns source files into the same fact records (symbols,
 * call sites, imports, type-hierarchy edges) and declares, per capability,
 * how much it can actually establish. The index and every tool built on it
 * propagate these levels instead of upgrading them: a relationship found by
 * name matching is never reported as compiler-resolved.
 *
 * Adapter shape:
 *   {
 *     id, version, languages: string[], extensions: string[],
 *     capabilities: Record<Capability, CapabilityLevel>,
 *     available(): Promise<{ ok: boolean, reason?: string }>,
 *     extractFile(path, content): FileFacts            // syntactic, single file
 *     // and one of:
 *     indexFiles(context)  // program adapters: whole-program semantic resolution
 *     resolveAll(factsByPath, context) // per-file adapters: cross-file binding resolution
 *   }
 */
import { createHash } from 'node:crypto';

/** Evidence classes. These are never merged: each result names its class. */
export const EVIDENCE = Object.freeze({
  OBSERVED: 'observed-source-fact',      // the syntax exists at this span
  STATIC: 'static-derived',              // compiler/checker-resolved relationship
  HEURISTIC: 'heuristic-inference',      // naming, convention, syntactic binding or pattern
  HYPOTHESIS: 'llm-hypothesis',          // produced by the reviewing model, never by this engine
  RUNTIME: 'runtime-verified'            // reserved; this engine performs no execution
});

/** Resolution status of a relationship target. */
export const RESOLUTION = Object.freeze({
  RESOLVED: 'resolved',       // one project target, established by the stated method
  POSSIBLE: 'possible',       // dynamic dispatch / override candidates; may or may not run
  AMBIGUOUS: 'ambiguous',     // several project targets; the analysis cannot pick one
  EXTERNAL: 'external',       // the target lives outside the snapshot (library, runtime)
  UNRESOLVED: 'unresolved'    // the analysis could not determine the target
});

/** Capability levels an adapter may claim. */
export const LEVEL = Object.freeze({
  SEMANTIC: 'semantic',       // compiler/type-checker backed
  SYNTACTIC: 'syntactic',     // exact syntax tree, names resolved only through visible bindings
  HEURISTIC: 'heuristic',     // patterns and conventions
  NONE: 'none'                // not provided
});

export const CAPABILITIES = Object.freeze([
  'symbols', 'imports', 'call-sites', 'call-resolution', 'references',
  'type-hierarchy', 'dynamic-dispatch', 'type-resolution', 'data-flow', 'control-flow'
]);

export const SYMBOL_KINDS = Object.freeze([
  'module', 'namespace', 'class', 'interface', 'trait', 'struct', 'enum', 'type', 'impl',
  'function', 'method', 'method-signature', 'constructor', 'getter', 'setter', 'field', 'variable', 'macro'
]);

export const CALLABLE_KINDS = new Set(['function', 'method', 'constructor', 'getter', 'setter', 'method-signature', 'macro']);
export const TYPE_KINDS = new Set(['class', 'interface', 'trait', 'struct', 'enum', 'type']);

/**
 * Symbol identity is (language, file, qualified name, kind, ordinal). It does
 * not include offsets, so an edit elsewhere in the file keeps the id stable —
 * that is what lets a diff say "this symbol was modified" rather than
 * "a symbol was deleted and another one added".
 */
export function symbolId(language, file, qualifiedName, kind, ordinal = 0) {
  return `s:${createHash('sha256').update([language, file, qualifiedName, kind, ordinal].join('\0')).digest('hex').slice(0, 20)}`;
}

export function moduleSymbolId(language, file) {
  return symbolId(language, file, '<module>', 'module', 0);
}

export function textHash(text) {
  return createHash('sha256').update(String(text).replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 16);
}

export function normalizeSignature(text, max = 400) {
  const collapsed = String(text).replace(/\s+/g, ' ').trim();
  return collapsed.length > max ? `${collapsed.slice(0, max)}…` : collapsed;
}

/** Assign ordinals to duplicate (qualifiedName, kind) pairs in one file, in source order. */
export function makeOrdinalCounter() {
  const counts = new Map();
  return (qualifiedName, kind) => {
    const key = `${qualifiedName}\0${kind}`;
    const value = counts.get(key) ?? 0;
    counts.set(key, value + 1);
    return value;
  };
}

/** Empty facts record for a file. */
export function emptyFacts(path, language, hash, adapter) {
  return {
    path, language, hash,
    adapter: adapter.id, adapterVersion: adapter.version,
    symbols: [], calls: [], uses: [], imports: [], heritage: [], diagnostics: []
  };
}

/** Validate an adapter object at registration time (fail loudly, not silently). */
export function assertAdapter(adapter) {
  for (const key of ['id', 'version', 'languages', 'extensions', 'capabilities', 'available', 'extractFile']) {
    if (!(key in adapter)) throw new TypeError(`Language adapter is missing "${key}"`);
  }
  // Program adapters resolve with a whole-program compiler (indexFiles);
  // per-file adapters extract each file independently and resolve across
  // files afterwards (resolveAll).
  if (typeof adapter.indexFiles !== 'function' && typeof adapter.resolveAll !== 'function') {
    throw new TypeError(`Language adapter ${adapter.id} must implement indexFiles or resolveAll`);
  }
  for (const capability of CAPABILITIES) {
    const level = adapter.capabilities[capability];
    if (!Object.values(LEVEL).includes(level)) throw new TypeError(`Adapter ${adapter.id} must declare a level for capability "${capability}"`);
  }
  return adapter;
}
