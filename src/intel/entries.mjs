/** Where a program starts, which route a line answers, and what the tests reach. */
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { linksOf } from './links.mjs';

const CODE = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|cs|php|rb|swift|vue|svelte)$/;
const TEXT_WITH_PATHS = /(?:^|\/)(?:Dockerfile[^/]*|[^/]*\.Dockerfile|Makefile|Procfile|justfile)$|\.(?:ya?ml|toml|html|sh|jsonc?)$/i;
const isTest = (index, file) => ['test', 'fixture'].includes(index.snapshot.entries.get(file)?.primary);

const cache = new WeakMap();
/** Files something other than an import starts, with the reason. */
export function entryFiles(index) {
  if (!cache.has(index)) cache.set(index, findEntries(index));
  return cache.get(index);
}
async function findEntries(index) {
  const { contents, entries, root } = index.snapshot;
  const out = new Map();
  const files = [...entries.keys()].filter(file => CODE.test(file));
  const known = new Set(files);
  const add = (file, reason) => { if (!out.has(file)) out.set(file, reason); };
  const stem = file => file.replace(/\.(?:d\.)?[cm]?[jt]sx?$/, '');
  const byStem = new Map();
  for (const file of files) { const key = stem(file); if (!byStem.has(key)) byStem.set(key, []); byStem.get(key).push(file); }
  /** `dist/cli/bin.js` is built from `src/cli/bin.ts`. */
  const sourceOf = (value, dir) => {
    const plain = path.posix.join(dir, value.replace(/^\.\//, ''));
    if (known.has(plain)) return [plain];
    const inner = value.replace(/^\.\//, '').replace(/^(?:dist|build|lib|out)\/(?:esm\/|cjs\/)?/, '');
    for (const candidate of [value.replace(/^\.\//, ''), `src/${inner}`, inner]) { const found = byStem.get(stem(path.posix.join(dir, candidate))); if (found) return found; }
    return [];
  };
  const deps = new Set();
  for (const [file, text] of Object.entries(contents)) {
    if (!/(?:^|\/)package\.json$/.test(file)) continue;
    let json; try { json = JSON.parse(text); } catch { continue; }
    const dir = path.posix.dirname(file) === '.' ? '' : path.posix.dirname(file);
    for (const name of Object.keys({ ...json.dependencies, ...json.devDependencies })) deps.add(name);
    const strings = value => (typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : []);
    for (const value of strings(json.bin)) for (const found of sourceOf(value, dir)) add(found, `bin of ${file}`);
    for (const value of strings([json.main, json.module, json.types, json.exports, json.browser])) for (const found of sourceOf(value, dir)) add(found, `public API in ${file}`);
    for (const [name, command] of Object.entries(json.scripts ?? {})) for (const word of String(command).split(/[\s"'=]+/)) if (/\.[cm]?[jt]sx?$|\.py$/.test(word)) for (const found of sourceOf(word, dir)) add(found, `npm script ${name}`);
  }
  const has = (...names) => names.some(name => deps.has(name));
  for (const file of files) {
    if (/(?:^|\/)[^/]+\.config\.[cm]?[jt]s$|(?:^|\/)\.[^/]+rc\.[cm]?js$/.test(file)) add(file, 'config file');
    else if (/\.stories\.[jt]sx?$/.test(file)) add(file, 'story');
    else if (has('next') && (/(?:^|\/)app\/(?:.*\/)?(?:page|layout|route|loading|error|not-found|template|default|global-error|sitemap|robots|manifest|icon|opengraph-image)\.[jt]sx?$/.test(file) || /(?:^|\/)pages\//.test(file) || /(?:^|\/)(?:middleware|proxy|instrumentation(?:-client)?)\.[jt]s$/.test(file))) add(file, 'Next.js convention');
    else if (has('@tanstack/react-router', '@tanstack/react-start', '@remix-run/react', 'react-router', '@react-router/dev', '@sveltejs/kit', 'astro', 'nuxt', 'expo-router', 'vike') && /(?:^|\/)(?:src\/|app\/)(?:routes|pages)\//.test(file)) add(file, 'file route');
    else if (has('expo-router') && /(?:^|\/)app\/.*\.[jt]sx?$/.test(file)) add(file, 'file route');
    else if (/^#!/.test(contents[file] ?? '')) add(file, 'script with #!');
    else if (/(?:^|\/)(?:main|__main__|manage|wsgi|asgi|setup|conftest)\.py$|(?:^|\/)main\.(?:go|rs)$|(?:^|\/)(?:lib|build)\.rs$|(?:^|\/)src\/bin\//.test(file)) add(file, 'program entry');
    else if (/(?:^|\/)(?:migrations?|migrate|seeds?)\//.test(file)) add(file, 'migration');
  }
  // Paths written in build files, workflows, HTML and config modules.
  const texts = [...entries.keys()].filter(file => TEXT_WITH_PATHS.test(file) && !/(?:^|\/)(?:package(?:-lock)?|tsconfig[^/]*)\.json$|lock\.ya?ml$/.test(file)).slice(0, 400);
  const read = async file => { if (contents[file] !== undefined) return contents[file]; try { const info = await lstat(path.join(root, file)); return info.isFile() && info.size < 200_000 ? await readFile(path.join(root, file), 'utf8') : ''; } catch { return ''; } };
  for (const file of [...texts, ...[...out].filter(([, reason]) => reason === 'config file').map(([name]) => name)]) {
    const text = await read(file);
    const dir = path.posix.dirname(file) === '.' ? '' : path.posix.dirname(file);
    for (const match of text.matchAll(/[\w@./-]+\.(?:[cm]?[jt]sx?|py)\b/g)) for (const base of new Set([dir, ''])) for (const found of sourceOf(match[0].replace(/^\//, ''), base)) if (found !== file) add(found, `named in ${file}`);
  }
  return out;
}

/** The route whose registration surrounds a line: `app.post('/x', … line …)`. */
export function routeAround(index, file, line) {
  const ends = linksOf(index).ends(file).filter(end => end.kind === 'http' && end.side === 'def' && end.line <= line && line - end.line < 400);
  const text = (index.snapshot.contents[file] ?? '').split('\n');
  for (const end of ends.reverse()) {
    let depth = 0;
    let open = true;
    for (let at = end.line; at < line && open; at++) {
      const plain = text[at - 1].replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|\/\/.*$/g, '');
      depth += (plain.match(/[([{]/g)?.length ?? 0) - (plain.match(/[)\]}]/g)?.length ?? 0);
      if (depth <= 0) open = false;
    }
    if (open) return end;
  }
  return null;
}
export const routeName = end => `${end.method ?? 'any'} ${end.text}`;

/**
 * The test nearest to `id`, walking callers backwards (calls, dispatch through
 * an interface, value uses and the closures that run on a function's behalf):
 * `{ file, path }` with `path` from the test's symbol down to `id`, or null.
 * `testReach` says WHETHER a test reaches a symbol; this says WHICH, so an
 * answer can say "covered by X" instead of saying nothing (2026-12-31).
 */
export function nearestTest(index, id, { maxNodes = 20000 } = {}) {
  const prev = new Map([[id, null]]);
  const queue = [id];
  const files = new Set();
  let found = null;
  for (let at = 0; at < queue.length && prev.size < maxNodes; at++) {
    const current = queue[at];
    const symbol = index.symbols.get(current);
    if (current !== id && symbol && isTest(index, symbol.file)) {
      files.add(symbol.file);
      if (!found) found = current;
      if (files.size >= 6) break;
      continue;
    }
    const next = [
      ...index.incoming(current).map(site => site.from),
      ...index.valueReferences(current).map(use => use.from),
      ...(index.enclosingRunners?.(current) ?? []).map(run => run.id ?? run.from ?? run),
      // A member of `const handlers = { a: () => … }` runs when the object is
      // read (testReach pushes the children of a reached variable).
      ...(symbol?.container && index.symbols.get(symbol.container)?.kind === 'variable' ? [symbol.container] : []),
    ];
    for (const from of next) if (from && !prev.has(from)) { prev.set(from, current); queue.push(from); }
  }
  if (!found) return null;
  const chain = [];
  for (let step = found; step; step = prev.get(step)) chain.push(step);
  return { file: index.symbols.get(found).file, path: chain, otherFiles: [...files].filter(file => file !== index.symbols.get(found).file) };
}

const reachCache = new WeakMap();
/** Every symbol some test reaches: by calls, by values it passes on, and by the routes it requests. */
export function testReach(index) {
  if (reachCache.has(index)) return reachCache.get(index);
  const reached = new Set();
  const queue = [];
  const push = id => { if (id && !reached.has(id)) { reached.add(id); queue.push(id); } };
  const values = new Map();
  for (const [to, uses] of index.usesIn) for (const use of uses) { if (!values.has(use.from)) values.set(use.from, []); values.get(use.from).push(to); }
  for (const symbol of index.symbols.values()) if (isTest(index, symbol.file)) push(symbol.id);
  const links = linksOf(index);
  for (const ends of links.byFile.values()) for (const end of ends) if (end.side === 'def' && (end.kind === 'http' || end.kind === 'event') && links.testsOf(end).length) {
    const next = (links.ends(end.file).find(other => other.line > end.line && other.kind === end.kind && other.side === 'def')?.line ?? end.line + 60) - 1;
    for (const id of index.fileSymbols.get(end.file) ?? []) { const symbol = index.symbols.get(id); if (symbol.kind !== 'module' && symbol.startLine >= end.line - 1 && symbol.startLine <= end.line + 3) push(id); }
    for (const call of index.facts.get(end.file)?.calls ?? []) if (call.to && call.line >= end.line && call.line <= next && routeAround(index, end.file, call.line) === end) push(call.to);
  }
  while (queue.length) {
    const id = queue.pop();
    for (const site of index.outgoing(id)) push(site.to);
    for (const to of values.get(id) ?? []) push(to);
    // A class that is built, and an interface that is called, run their members.
    for (const other of [...(index.implementations.get(id) ?? []), ...(index.overrides.get(id) ?? [])]) push(other);
    for (const child of index.children.get(id) ?? []) if (index.symbols.get(id)?.kind !== 'module' && index.symbols.get(id)?.kind !== 'class') push(child);
  }
  reachCache.set(index, reached);
  return reached;
}
