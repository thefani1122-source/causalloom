/**
 * Change-set analysis: what changed, at symbol granularity, and how a large
 * change decomposes into reviewable units.
 *
 * Base-side symbols are extracted syntactically from the base blob with the
 * same adapter used for the head index, so symbol keys (qualified name, kind,
 * ordinal) line up across revisions and renames. Classification of a symbol
 * change is derived from exact text comparison (whitespace-normalized body
 * hash, signature text, export flag, parameter shape); it says *what* changed,
 * not whether the change is correct.
 */
import path from 'node:path';
import { CALLABLE_KINDS, EVIDENCE } from '../languages/contract.mjs';
import { classifyPath, INDEXED_LANGUAGES, packageFor } from '../snapshot.mjs';
import { diffHunks, diffNameStatus, readBlobs, resolveComparison, WORKTREE } from './git-revisions.mjs';

export const CHANGESET_SCHEMA = 'causalloom.changeset.v1';
const CONTAINER_KINDS = new Set(['module', 'class', 'namespace', 'impl', 'trait']);
const MAX_UNIT_FILES = 30;

function keyed(symbols) {
  const counts = new Map();
  const map = new Map();
  for (const symbol of symbols) {
    const base = `${symbol.qualifiedName}\0${symbol.kind}`;
    const ordinal = counts.get(base) ?? 0;
    counts.set(base, ordinal + 1);
    map.set(`${base}\0${ordinal}`, symbol);
  }
  return map;
}

function rangesOverlap(aStart, aEnd, bStart, bEnd) { return aStart <= bEnd && bStart <= aEnd; }

/** Lines touched by hunks on one side: [[start,end], ...]. Pure deletions/insertions mark the adjacent line. */
function sideRanges(hunks, side) {
  return hunks.map(hunk => {
    const start = side === 'new' ? hunk.newStart : hunk.oldStart;
    const count = side === 'new' ? hunk.newCount : hunk.oldCount;
    return count === 0 ? [Math.max(1, start), Math.max(1, start)] : [start, start + count - 1];
  });
}

function touched(symbol, ranges) {
  return ranges.some(([start, end]) => rangesOverlap(symbol.startLine, symbol.endLine, start, end));
}

/** Lines inside a container that are not inside any of its children. */
function ownLinesTouched(symbol, children, ranges) {
  for (const [start, end] of ranges) {
    for (let line = Math.max(start, symbol.startLine); line <= Math.min(end, symbol.endLine); line++) {
      if (!children.some(child => line >= child.startLine && line <= child.endLine)) return true;
    }
  }
  return false;
}

function paramsKey(params) { return params ? `${params.min}:${params.max ?? '*'}:${(params.names ?? []).join(',')}` : ''; }

function summarizeSide(symbol) {
  return symbol ? { file: symbol.file, lines: [symbol.startLine, symbol.endLine], signature: symbol.signature, exported: symbol.exported ?? null, ...(symbol.params ? { params: symbol.params } : {}) } : null;
}

function parseManifestDependencies(filePath, text) {
  if (typeof text !== 'string') return null;
  try {
    if (/package\.json$/.test(filePath)) {
      const json = JSON.parse(text);
      const out = {};
      for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
        for (const [name, version] of Object.entries(json[field] ?? {})) out[`${field}:${name}`] = String(version);
      }
      return out;
    }
    if (/Cargo\.toml$/.test(filePath)) {
      const out = {};
      let section = null;
      for (const line of text.split('\n')) {
        const header = /^\s*\[([^\]]+)\]/.exec(line);
        if (header) { section = header[1].trim(); continue; }
        if (!section || !/dependencies$/.test(section)) continue;
        const match = /^\s*([A-Za-z0-9_-]+)\s*=\s*(.+?)\s*$/.exec(line);
        if (match) out[`${section}:${match[1]}`] = match[2];
      }
      return out;
    }
    if (/(?:requirements[^/]*\.txt)$/.test(filePath)) {
      const out = {};
      for (const line of text.split('\n')) {
        const match = /^\s*([A-Za-z0-9_.-]+)\s*(.*?)\s*(?:#.*)?$/.exec(line);
        if (match && match[1]) out[`requirements:${match[1].toLowerCase()}`] = match[2] || '*';
      }
      return out;
    }
  } catch { return null; }
  return null;
}

function dependencyChanges(filePath, oldText, newText) {
  const before = parseManifestDependencies(filePath, oldText) ?? {};
  const after = parseManifestDependencies(filePath, newText) ?? {};
  const changes = [];
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const [scope, name] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
    if (!(key in before)) changes.push({ manifest: filePath, scope, name, change: 'added', to: after[key] });
    else if (!(key in after)) changes.push({ manifest: filePath, scope, name, change: 'removed', from: before[key] });
    else if (before[key] !== after[key]) changes.push({ manifest: filePath, scope, name, change: 'version-changed', from: before[key], to: after[key] });
  }
  return changes;
}

function categoryOf(filePath, index) {
  const { primary } = index.snapshot.entries.get(filePath) ?? classifyPath(filePath);
  if (primary === 'dependency-manifest' || primary === 'dependency-lock') return 'dependencies';
  if (primary === 'migration' || primary === 'schema') return 'database-and-schema';
  if (primary === 'build-output') return 'generated';
  return primary;
}

/** Files that make up a package's public surface: entry files and everything they re-export. */
export function packagePublicFiles(index) {
  const publicFiles = new Set();
  for (const pkg of index.snapshot.packages) {
    if (pkg.ecosystem !== 'npm') continue;
    const prefix = pkg.dir ? `${pkg.dir}/` : '';
    const entries = ['index.ts', 'index.js', 'src/index.ts', 'src/index.js', 'index.mts', 'src/index.mts']
      .map(file => prefix + file).filter(file => index.facts.has(file));
    const queue = [...entries];
    while (queue.length) {
      const file = queue.shift();
      if (publicFiles.has(file)) continue;
      publicFiles.add(file);
      for (const item of index.importsOut.get(file) ?? []) {
        if (item.kind === 're-export' && item.resolvedFile && !publicFiles.has(item.resolvedFile)) queue.push(item.resolvedFile);
      }
    }
  }
  return publicFiles;
}

/**
 * Analyze a change between base and head.
 * @param {{ root: string, index: CodeIndex, adapters: Map<string,object>, base?: string, head?: string, useMergeBase?: boolean }} options
 */
export function analyzeChange({ root, index, adapters, base, head = WORKTREE, useMergeBase = true }) {
  const comparison = resolveComparison(root, { base, head, useMergeBase });
  const nameStatus = diffNameStatus(root, comparison);
  const hunksByFile = diffHunks(root, comparison);
  const headContents = index.snapshot.contents;
  // `git diff` leaves files out that are not added yet; all of their lines are new.
  for (const file of nameStatus) if (file.untracked && !hunksByFile.has(file.path) && headContents[file.path]) {
    const count = headContents[file.path].replace(/\n$/, '').split('\n').length;
    hunksByFile.set(file.path, { path: file.path, oldPath: null, hunks: [{ oldStart: 0, oldCount: 0, newStart: 1, newCount: count }], binary: false });
  }
  const basePaths = nameStatus.filter(file => file.oldPath).map(file => file.oldPath);
  const baseContents = readBlobs(root, comparison.base.effective, basePaths.filter(filePath => {
    const { language } = classifyPath(filePath);
    return INDEXED_LANGUAGES.has(language) || /(?:package\.json|Cargo\.toml|requirements[^/]*\.txt)$/.test(filePath);
  }));
  const publicFiles = packagePublicFiles(index);

  const files = [];
  const symbols = [];
  const moduleLevel = [];
  const dependencies = [];
  const notes = [];
  for (const entry of nameStatus) {
    const filePath = entry.path;
    const hunkInfo = hunksByFile.get(filePath) ?? hunksByFile.get(entry.oldPath) ?? { hunks: [], binary: false };
    const classification = classifyPath(filePath);
    const added = hunkInfo.hunks.reduce((sum, hunk) => sum + hunk.newCount, 0);
    const deleted = hunkInfo.hunks.reduce((sum, hunk) => sum + hunk.oldCount, 0);
    const file = {
      path: filePath, oldPath: entry.oldPath, status: entry.status, ...(entry.similarity ? { similarity: entry.similarity } : {}),
      category: categoryOf(filePath, index), language: classification.language, roles: classification.roles,
      linesAdded: added, linesDeleted: deleted, binary: hunkInfo.binary, hunks: hunkInfo.hunks.length,
      package: packageFor(index.snapshot.packages, filePath)?.name ?? null,
      symbolChanges: 0
    };
    files.push(file);
    if (file.category === 'dependencies') dependencies.push(...dependencyChanges(filePath, entry.oldPath ? baseContents.get(entry.oldPath) : undefined, headContents[filePath]));

    const adapter = adapters.get(classification.language);
    if (!adapter) continue;
    const newFacts = entry.status === 'deleted' ? null : index.facts.get(filePath);
    let oldSymbols = [];
    if (entry.oldPath && baseContents.has(entry.oldPath)) {
      try { oldSymbols = adapter.extractFile(entry.oldPath, baseContents.get(entry.oldPath)).symbols; }
      catch (error) { notes.push(`Base revision of ${entry.oldPath} could not be parsed: ${error.message}`); }
    }
    const newSymbols = newFacts?.symbols ?? [];
    if (entry.status !== 'deleted' && !newFacts) notes.push(`Head file ${filePath} is not in the index (too large, unreadable or unsupported).`);
    const newRanges = sideRanges(hunkInfo.hunks, 'new');
    const oldRanges = sideRanges(hunkInfo.hunks, 'old');
    const oldByKey = keyed(oldSymbols);
    const newByKey = keyed(newSymbols);
    const childrenOf = list => {
      const map = new Map();
      for (const symbol of list) if (symbol.container) { if (!map.has(symbol.container)) map.set(symbol.container, []); map.get(symbol.container).push(symbol); }
      return map;
    };
    const newChildren = childrenOf(newSymbols);
    const oldChildren = childrenOf(oldSymbols);
    const fileStart = symbols.length;

    for (const [key, newSymbol] of newByKey) {
      const oldSymbol = oldByKey.get(key);
      const isPublic = publicFiles.has(filePath);
      const base = {
        id: newSymbol.id, name: newSymbol.name, qualifiedName: newSymbol.qualifiedName, kind: newSymbol.kind, language: newSymbol.language,
        file: filePath, role: index.symbols.get(newSymbol.id)?.role ?? classification.primary,
        exported: newSymbol.exported ?? null, packagePublic: isPublic && newSymbol.exported === true
      };
      if (!oldSymbol) {
        if (newSymbol.kind === 'module') continue;
        symbols.push({ ...base, status: 'added', changes: ['added'], new: summarizeSide(newSymbol), old: null, evidence: EVIDENCE.OBSERVED });
        continue;
      }
      const changes = [];
      if (oldSymbol.signature !== newSymbol.signature) changes.push('signature');
      if ((oldSymbol.exported ?? null) !== (newSymbol.exported ?? null)) changes.push(newSymbol.exported ? 'now-exported' : 'no-longer-exported');
      if (paramsKey(oldSymbol.params) !== paramsKey(newSymbol.params)) changes.push('parameters');
      if ((oldSymbol.visibility ?? null) !== (newSymbol.visibility ?? null)) changes.push('visibility');
      if (!!oldSymbol.async !== !!newSymbol.async) changes.push('async');
      const isContainer = CONTAINER_KINDS.has(newSymbol.kind);
      const bodyChanged = oldSymbol.bodyHash !== newSymbol.bodyHash;
      if (isContainer) {
        if (ownLinesTouched(newSymbol, newChildren.get(newSymbol.id) ?? [], newRanges) || ownLinesTouched(oldSymbol, oldChildren.get(oldSymbol.id) ?? [], oldRanges)) {
          if (bodyChanged && newSymbol.kind !== 'module') changes.push('own-members-or-structure');
          if (newSymbol.kind === 'module') {
            moduleLevel.push({ file: filePath, symbol: newSymbol.id, ranges: newRanges.filter(([start, end]) => !newSymbols.some(symbol => symbol.kind !== 'module' && rangesOverlap(symbol.startLine, symbol.endLine, start, end))) });
          }
        }
      } else if (bodyChanged) changes.push('body');
      // A renamed file moves every symbol in it: new id, new import path for its users.
      if (entry.oldPath && entry.oldPath !== filePath && newSymbol.kind !== 'module') {
        const interfaceChange = changes.includes('signature') || changes.includes('parameters') || changes.includes('no-longer-exported');
        symbols.push({ ...base, baseId: oldSymbol.id, status: interfaceChange ? 'moved-and-changed' : 'moved', changes: ['moved', ...changes], new: summarizeSide(newSymbol), old: { ...summarizeSide(oldSymbol), file: entry.oldPath }, evidence: EVIDENCE.OBSERVED });
        continue;
      }
      if (!changes.length) {
        if (touched(newSymbol, newRanges) && !isContainer) symbols.push({ ...base, status: 'formatting-only', changes: ['whitespace'], new: summarizeSide(newSymbol), old: summarizeSide(oldSymbol), evidence: EVIDENCE.OBSERVED });
        continue;
      }
      const status = changes.includes('signature') || changes.includes('parameters') || changes.includes('no-longer-exported') ? 'interface-changed' : 'modified';
      symbols.push({ ...base, status, changes, new: summarizeSide(newSymbol), old: summarizeSide(oldSymbol), evidence: EVIDENCE.OBSERVED });
    }
    for (const [key, oldSymbol] of oldByKey) {
      if (newByKey.has(key) || oldSymbol.kind === 'module') continue;
      symbols.push({
        id: `removed:${oldSymbol.id}`, baseId: oldSymbol.id, name: oldSymbol.name, qualifiedName: oldSymbol.qualifiedName, kind: oldSymbol.kind, language: oldSymbol.language,
        file: entry.oldPath, role: classification.primary, exported: oldSymbol.exported ?? null,
        packagePublic: publicFiles.has(filePath) && oldSymbol.exported === true,
        status: 'removed', changes: ['removed'], old: summarizeSide(oldSymbol), new: null, evidence: EVIDENCE.OBSERVED
      });
    }
    file.symbolChanges = symbols.length - fileStart;
  }

  // Renamed files: a removed + added pair with the same qualified name and kind is a move.
  const removedByQName = new Map(symbols.filter(symbol => symbol.status === 'removed').map(symbol => [`${symbol.qualifiedName}\0${symbol.kind}`, symbol]));
  for (const symbol of symbols) {
    if (symbol.status !== 'added') continue;
    const twin = removedByQName.get(`${symbol.qualifiedName}\0${symbol.kind}`);
    if (!twin || twin.file === symbol.file) continue;
    symbol.status = twin.old.signature === symbol.new.signature ? 'moved' : 'moved-and-changed';
    symbol.changes = ['moved', ...(symbol.status === 'moved-and-changed' ? ['signature'] : [])];
    symbol.old = twin.old;
    twin.status = 'moved-away';
  }
  const finalSymbols = symbols.filter(symbol => symbol.status !== 'moved-away');
  for (const symbol of finalSymbols) {
    symbol.apiSurface = symbol.role !== 'test' && (symbol.exported === true || symbol.old?.exported === true);
  }
  const units = buildReviewUnits(index, files, finalSymbols);
  const result = {
    schema: CHANGESET_SCHEMA,
    comparison,
    headSnapshot: index.snapshot.id,
    files, symbols: finalSymbols, moduleLevel, dependencies, units,
    summary: summarize(files, finalSymbols, dependencies, units),
    notes,
    method: 'git diff (zero-context hunks, rename detection) mapped onto adapter symbols of base and head'
  };
  // Raw material for context packets; kept off the serialized result.
  Object.defineProperty(result, 'baseContents', { value: baseContents, enumerable: false });
  Object.defineProperty(result, 'hunksByFile', { value: hunksByFile, enumerable: false });
  return result;
}

function summarize(files, symbols, dependencies, units) {
  const byStatus = {};
  for (const file of files) byStatus[file.status] = (byStatus[file.status] ?? 0) + 1;
  const byCategory = {};
  for (const file of files) byCategory[file.category] = (byCategory[file.category] ?? 0) + 1;
  const symbolStatus = {};
  for (const symbol of symbols) symbolStatus[symbol.status] = (symbolStatus[symbol.status] ?? 0) + 1;
  return {
    files: files.length, filesByStatus: byStatus, filesByCategory: byCategory,
    linesAdded: files.reduce((sum, file) => sum + file.linesAdded, 0),
    linesDeleted: files.reduce((sum, file) => sum + file.linesDeleted, 0),
    symbols: symbols.length, symbolsByStatus: symbolStatus,
    apiSurfaceChanges: symbols.filter(symbol => symbol.apiSurface && symbol.status !== 'added' && symbol.status !== 'formatting-only').length,
    packagePublicChanges: symbols.filter(symbol => symbol.packagePublic && symbol.status !== 'formatting-only').length,
    dependencyChanges: dependencies.length,
    units: units.length
  };
}

/**
 * Decompose a change into review units:
 *   - non-source categories (dependencies, database/schema, config, docs, generated) each form a unit;
 *   - source files are grouped by package, then by connected components of the
 *     import graph restricted to changed files, then split by directory if large;
 *   - test files form per-package units linked to the source units they import.
 * Relationships between units are preserved as `links`.
 */
export function buildReviewUnits(index, files, symbols) {
  const symbolsByFile = new Map();
  for (const symbol of symbols) {
    if (!symbolsByFile.has(symbol.file)) symbolsByFile.set(symbol.file, []);
    symbolsByFile.get(symbol.file).push(symbol);
  }
  const changed = new Set(files.map(file => file.path));
  const units = [];
  const unitOf = new Map();
  const addUnit = (category, title, unitFiles, extra = {}) => {
    const id = `u${units.length + 1}`;
    const unitSymbols = unitFiles.flatMap(file => symbolsByFile.get(file.path) ?? []).filter(symbol => symbol.status !== 'formatting-only');
    const unit = {
      id, category, title, package: extra.package ?? null,
      files: unitFiles.map(file => file.path),
      stats: {
        files: unitFiles.length,
        linesAdded: unitFiles.reduce((sum, file) => sum + file.linesAdded, 0),
        linesDeleted: unitFiles.reduce((sum, file) => sum + file.linesDeleted, 0),
        symbolsChanged: unitSymbols.length,
        interfaceChanges: unitSymbols.filter(symbol => ['interface-changed', 'removed', 'moved-and-changed'].includes(symbol.status)).length,
        apiSurface: unitSymbols.filter(symbol => symbol.apiSurface && symbol.status !== 'added').length
      },
      symbols: unitSymbols.slice(0, 200).map(symbol => symbol.id),
      links: []
    };
    units.push(unit);
    for (const file of unitFiles) unitOf.set(file.path, id);
    return unit;
  };

  const byCategory = new Map();
  for (const file of files) {
    if (!byCategory.has(file.category)) byCategory.set(file.category, []);
    byCategory.get(file.category).push(file);
  }
  // Source: package → import-connected components → directory split.
  const sourceFiles = byCategory.get('source') ?? [];
  const byPackage = new Map();
  for (const file of sourceFiles) {
    const key = file.package ?? '(root)';
    if (!byPackage.has(key)) byPackage.set(key, []);
    byPackage.get(key).push(file);
  }
  for (const [pkg, pkgFiles] of [...byPackage].sort(([a], [b]) => a.localeCompare(b))) {
    const inPkg = new Set(pkgFiles.map(file => file.path));
    const parent = new Map(pkgFiles.map(file => [file.path, file.path]));
    const find = node => { while (parent.get(node) !== node) { parent.set(node, parent.get(parent.get(node))); node = parent.get(node); } return node; };
    for (const file of pkgFiles) {
      for (const item of index.importsOut.get(file.path) ?? []) {
        if (item.resolvedFile && inPkg.has(item.resolvedFile)) parent.set(find(file.path), find(item.resolvedFile));
      }
    }
    const components = new Map();
    for (const file of pkgFiles) {
      const root = find(file.path);
      if (!components.has(root)) components.set(root, []);
      components.get(root).push(file);
    }
    for (const component of components.values()) {
      const chunks = component.length > MAX_UNIT_FILES ? splitByDirectory(component) : [component];
      for (const chunk of chunks) addUnit('source', `${pkg === '(root)' ? '' : `${pkg}: `}${commonDirectory(chunk.map(file => file.path))}`, chunk, { package: pkg === '(root)' ? null : pkg });
    }
  }
  // Tests per package.
  const tests = byCategory.get('test') ?? [];
  const testsByPackage = new Map();
  for (const file of tests) {
    const key = file.package ?? '(root)';
    if (!testsByPackage.has(key)) testsByPackage.set(key, []);
    testsByPackage.get(key).push(file);
  }
  for (const [pkg, pkgTests] of testsByPackage) {
    for (const chunk of pkgTests.length > MAX_UNIT_FILES ? splitByDirectory(pkgTests) : [pkgTests]) {
      addUnit('test', `tests${pkg === '(root)' ? '' : ` (${pkg})`}: ${commonDirectory(chunk.map(file => file.path))}`, chunk, { package: pkg === '(root)' ? null : pkg });
    }
  }
  const titles = { dependencies: 'dependency manifests and lockfiles', 'database-and-schema': 'database migrations and schemas', config: 'build, CI and runtime configuration', docs: 'documentation', generated: 'generated or build output', vendored: 'vendored code', other: 'other files' };
  for (const [category, catFiles] of byCategory) {
    if (category === 'source' || category === 'test') continue;
    addUnit(category, titles[category] ?? category, catFiles);
  }
  // Links: import edges between units (head index), in both directions.
  const linkCounts = new Map();
  for (const filePath of changed) {
    const from = unitOf.get(filePath);
    for (const item of index.importsOut.get(filePath) ?? []) {
      const to = item.resolvedFile && unitOf.get(item.resolvedFile);
      if (!to || to === from) continue;
      const key = `${from}\0${to}`;
      linkCounts.set(key, (linkCounts.get(key) ?? 0) + 1);
    }
  }
  const byId = new Map(units.map(unit => [unit.id, unit]));
  for (const [key, count] of linkCounts) {
    const [from, to] = key.split('\0');
    const fromUnit = byId.get(from);
    const toUnit = byId.get(to);
    const testEdge = fromUnit.category === 'test';
    fromUnit.links.push({ unit: to, relation: testEdge ? 'tests' : 'imports', importEdges: count });
    toUnit.links.push({ unit: from, relation: testEdge ? 'tested-by' : 'imported-by', importEdges: count });
  }
  return units;
}

function commonDirectory(paths) {
  if (!paths.length) return '';
  const split = paths.map(filePath => path.posix.dirname(filePath).split('/'));
  const prefix = [];
  for (let index = 0; index < split[0].length; index++) {
    const part = split[0][index];
    if (split.every(parts => parts[index] === part)) prefix.push(part); else break;
  }
  return prefix.length && prefix.join('/') !== '.' ? `${prefix.join('/')}/` : paths.length === 1 ? paths[0] : '(repository root)';
}

function splitByDirectory(files) {
  const depth = Math.max(1, Math.min(...files.map(file => file.path.split('/').length - 1)));
  const groups = new Map();
  for (const file of files) {
    const key = file.path.split('/').slice(0, Math.min(depth + 1, file.path.split('/').length - 1)).join('/');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(file);
  }
  const out = [];
  for (const group of groups.values()) {
    for (let index = 0; index < group.length; index += MAX_UNIT_FILES) out.push(group.slice(index, index + MAX_UNIT_FILES));
  }
  return out;
}
