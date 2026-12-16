/**
 * Change-aware field analysis: which fields (properties) a change removed,
 * renamed or retyped, and which references to the old field remain.
 *
 * Inputs are the change set (base contents of changed files) and the head
 * index. For TypeScript/JavaScript:
 *   - field declarations of base and head are extracted with the same
 *     syntactic function and compared per owner (interface, class, type,
 *     function returning an object literal…);
 *   - a rename is proposed only with stated evidence: one field removed and one
 *     added in the same owner, an identical declared type, and/or references
 *     updated from the old to the new name in the same change;
 *   - head references come from the checker-backed property facts of the head
 *     index; base references from a bounded checker run over the base versions
 *     of the changed files and the unchanged files that mention the old name.
 * Python and Rust: field declarations are adapter `field` symbols and every
 * reference is a name-only text match; dynamic access (getattr, macros) is
 * listed as unknown, never matched.
 *
 * Nothing here says a remaining reference is a bug. Each one carries how it was
 * matched (checker declaration, type lacks the property, name only) so the
 * reviewer can decide.
 */
import { EVIDENCE } from '../languages/contract.mjs';
import { typescriptAdapter } from '../languages/typescript.mjs';
import { extractPropertyDecls } from '../languages/ts-properties.mjs';
import { classifyPath } from '../snapshot.mjs';
import ts from 'typescript';
import { scriptKindFor } from '../parser.mjs';

export const FIELD_CHANGES_SCHEMA = 'causalloom.field-changes.v1';
const TS_LANGUAGES = new Set(['typescript', 'javascript']);
const DEFAULTS = { maxFields: 25, maxRefsPerField: 30, maxBaseFiles: 250, maxScanFiles: 4000 };

const escapeRe = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const lineText = (content, line) => (content?.split('\n')[line - 1] ?? '').trim().slice(0, 200);

function declsOf(filePath, content, language, adapters) {
  if (typeof content !== 'string') return [];
  if (TS_LANGUAGES.has(language)) {
    const sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, scriptKindFor(filePath));
    return extractPropertyDecls(sourceFile, filePath);
  }
  const adapter = adapters.get(language);
  if (!adapter) return [];
  try {
    const { symbols } = adapter.extractFile(filePath, content);
    const byId = new Map(symbols.map(symbol => [symbol.id, symbol]));
    return symbols.filter(symbol => symbol.kind === 'field').map(symbol => ({
      key: `${filePath}#${byId.get(symbol.container)?.qualifiedName ?? '<module>'}.${symbol.name}`,
      name: symbol.name, owner: byId.get(symbol.container)?.qualifiedName ?? '<module>', kind: 'field',
      line: symbol.startLine, column: symbol.startColumn, type: symbol.signature ?? null
    }));
  } catch { return []; }
}

const byOwner = decls => {
  const map = new Map();
  for (const decl of decls) {
    if (!map.has(decl.owner)) map.set(decl.owner, new Map());
    const names = map.get(decl.owner);
    if (!names.has(decl.name)) names.set(decl.name, []);
    names.get(decl.name).push(decl);
  }
  return map;
};

const countMatches = (content, re) => (typeof content === 'string' ? (content.match(re) ?? []).length : 0);
const memberRe = name => new RegExp(`(?:\\.|\\?\\.)${escapeRe(name)}\\b|\\[\\s*['"\`]${escapeRe(name)}['"\`]\\s*\\]|\\{[^{}]*\\b${escapeRe(name)}\\b[^{}]*\\}\\s*=`, 'g');

/** Compare field declarations of base and head for every changed file. */
export function diffFieldDeclarations(changeSet, index, adapters) {
  const baseContents = changeSet.baseContents ?? new Map();
  const changes = [];
  for (const file of changeSet.files) {
    if (!['typescript', 'javascript', 'python', 'rust'].includes(file.language)) continue;
    if (file.status === 'added' || !file.oldPath || !baseContents.has(file.oldPath)) continue;
    const baseDecls = declsOf(file.oldPath, baseContents.get(file.oldPath), file.language, adapters);
    const headContent = file.status === 'deleted' ? null : index.snapshot.contents[file.path];
    const headDecls = file.status === 'deleted' ? [] : (TS_LANGUAGES.has(file.language) ? (index.facts.get(file.path)?.propertyDecls ?? declsOf(file.path, headContent, file.language, adapters)) : declsOf(file.path, headContent, file.language, adapters));
    const baseOwners = byOwner(baseDecls);
    const headOwners = byOwner(headDecls);
    for (const [owner, baseNames] of baseOwners) {
      const headNames = headOwners.get(owner);
      if (!headNames) continue; // the owner itself went away: reported as a removed symbol
      const removed = [...baseNames.keys()].filter(name => !headNames.has(name));
      const added = [...headNames.keys()].filter(name => !baseNames.has(name));
      const pairs = new Map();
      if (removed.length === 1 && added.length === 1) pairs.set(removed[0], { to: added[0], evidence: ['only field removed and only field added in this owner'] });
      for (const name of removed) {
        const oldType = baseNames.get(name)[0].type;
        if (!oldType) continue;
        const sameType = added.filter(candidate => headNames.get(candidate)[0].type === oldType);
        if (sameType.length === 1) {
          const existing = pairs.get(name);
          if (existing && existing.to === sameType[0]) existing.evidence.push(`same declared type (${oldType})`);
          else if (!existing) pairs.set(name, { to: sameType[0], evidence: [`same declared type (${oldType})`] });
        }
      }
      for (const name of removed) {
        const pair = pairs.get(name);
        const baseDecl = baseNames.get(name)[0];
        changes.push({
          change: pair ? 'renamed' : 'removed', owner, oldName: name, newName: pair?.to ?? null,
          file: file.path, oldFile: file.oldPath, language: file.language, declarationKind: baseDecl.kind,
          renameEvidence: pair?.evidence ?? [],
          base: { file: file.oldPath, line: baseDecl.line, ...(baseDecl.type ? { type: baseDecl.type } : {}), ...(baseDecl.init ? { init: baseDecl.init } : {}), key: baseDecl.key },
          head: pair ? { file: file.path, line: headNames.get(pair.to)[0].line, ...(headNames.get(pair.to)[0].type ? { type: headNames.get(pair.to)[0].type } : {}), key: headNames.get(pair.to)[0].key } : null
        });
      }
      for (const [name, baseList] of baseNames) {
        const headList = headNames.get(name);
        if (!headList) continue;
        const before = baseList[0];
        const after = headList[0];
        if ((before.type ?? null) !== (after.type ?? null) && before.type && after.type) {
          changes.push({ change: 'type-changed', owner, oldName: name, newName: name, file: file.path, oldFile: file.oldPath, language: file.language, declarationKind: before.kind, renameEvidence: [], base: { file: file.oldPath, line: before.line, type: before.type, key: before.key }, head: { file: file.path, line: after.line, type: after.type, key: after.key } });
        } else if (!!before.optional !== !!after.optional) {
          changes.push({ change: after.optional ? 'became-optional' : 'became-required', owner, oldName: name, newName: name, file: file.path, oldFile: file.oldPath, language: file.language, declarationKind: before.kind, renameEvidence: [], base: { file: file.oldPath, line: before.line, key: before.key }, head: { file: file.path, line: after.line, key: after.key } });
        }
      }
    }
  }
  return changes;
}

/** A bounded checker run over base versions: changed files plus unchanged files that mention the names. */
function baseReferenceFacts(changeSet, index, names, { maxBaseFiles }) {
  const baseContents = changeSet.baseContents ?? new Map();
  const changed = new Set(changeSet.files.map(file => file.path));
  const files = {};
  const paths = [];
  const add = (filePath, content) => {
    if (files[filePath] !== undefined || typeof content !== 'string' || paths.length >= maxBaseFiles) return false;
    files[filePath] = content;
    if (/\.(?:[cm]?[jt]sx?)$/i.test(filePath)) paths.push(filePath);
    return true;
  };
  for (const file of changeSet.files) if (file.oldPath && TS_LANGUAGES.has(file.language) && baseContents.has(file.oldPath)) add(file.oldPath, baseContents.get(file.oldPath));
  const wordRe = new RegExp(`\\b(?:${names.map(escapeRe).join('|')})\\b`);
  const mentioning = [];
  for (const [filePath, content] of Object.entries(index.snapshot.contents)) {
    if (changed.has(filePath) || !/\.(?:[cm]?[jt]sx?)$/i.test(filePath) || typeof content !== 'string') continue;
    if (wordRe.test(content)) mentioning.push(filePath);
  }
  let truncated = false;
  for (const filePath of mentioning) if (!add(filePath, index.snapshot.contents[filePath])) truncated = true;
  // Their direct imports (unchanged ones read from head, which equals base for them).
  for (const filePath of [...paths]) {
    for (const item of index.importsOut.get(filePath) ?? []) {
      if (!item.resolvedFile || files[item.resolvedFile] !== undefined) continue;
      const changedFile = changeSet.files.find(file => file.path === item.resolvedFile);
      const content = changedFile ? baseContents.get(changedFile.oldPath) : index.snapshot.contents[item.resolvedFile];
      if (!add(item.resolvedFile, content)) truncated = true;
    }
  }
  for (const [filePath, content] of Object.entries(index.snapshot.contents)) if (/(?:^|\/)(?:package\.json|[tj]sconfig[^/]*\.json)$/.test(filePath)) files[filePath] ??= content;
  return { files, paths, truncated, mentioning: mentioning.length };
}

/**
 * Field changes with base/head references.
 * @returns {Promise<object>} causalloom.field-changes.v1
 */
export async function analyzeFieldChanges({ changeSet, index, adapters, limits = {} }) {
  const options = { ...DEFAULTS, ...limits };
  const started = performance.now();
  const declarationChanges = diffFieldDeclarations(changeSet, index, adapters);
  const relevant = declarationChanges.filter(change => change.change === 'renamed' || change.change === 'removed' || change.change === 'type-changed' || change.change === 'became-optional');
  const fields = relevant.slice(0, options.maxFields);
  const notes = [];
  if (relevant.length > fields.length) notes.push(`${relevant.length - fields.length} more field change(s) not analyzed (limit ${options.maxFields}).`);
  const changedPaths = new Map(changeSet.files.map(file => [file.path, file]));
  const baseContents = changeSet.baseContents ?? new Map();
  const contents = index.snapshot.contents;

  // Base references, once for all TS/JS names.
  const tsNames = [...new Set(fields.filter(field => TS_LANGUAGES.has(field.language)).map(field => field.oldName))];
  let base = null;
  if (tsNames.length) {
    const input = baseReferenceFacts(changeSet, index, tsNames, options);
    try {
      const { facts } = await typescriptAdapter.indexFiles({ files: input.files, paths: input.paths, hashes: new Map() });
      base = { facts, ...input };
    } catch (error) {
      notes.push(`Base references could not be computed: ${error.message}`);
    }
    if (base?.truncated) notes.push(`Base reference analysis was limited to ${options.maxBaseFiles} files; base references in other files are not listed.`);
  }
  const baseRefsFor = field => {
    if (!base) return null;
    const resolved = [];
    const byName = [];
    for (const [filePath, facts] of base.facts) {
      for (const ref of facts.propertyRefs ?? []) {
        if (ref.name !== field.oldName) continue;
        const entry = { file: filePath, line: ref.line, column: ref.column, access: ref.access, resolution: ref.resolution, ...(ref.basis ? { basis: ref.basis } : {}), ...(ref.targets ? { targets: ref.targets } : {}) };
        if (ref.targets?.includes(field.base.key)) resolved.push(entry);
        else byName.push(entry);
      }
    }
    return { resolved, byName };
  };

  const results = [];
  for (const field of fields) {
    const unknowns = [];
    const remaining = [];
    const otherDeclarations = [];
    let changedFileRefs = 0;
    const headPathOfBase = filePath => {
      const file = changeSet.files.find(item => item.oldPath === filePath);
      return file ? file.path : filePath;
    };
    const classifyFile = filePath => (changedPaths.has(filePath) ? 'changed-in-this-diff' : 'unchanged');

    if (TS_LANGUAGES.has(field.language)) {
      const baseRefs = baseRefsFor(field);
      const baseResolvedAt = new Set((baseRefs?.resolved ?? []).map(ref => `${headPathOfBase(ref.file)}:${ref.line}:${ref.column}`));
      const head = index.propertyReferences({ name: field.oldName, limit: 2000 });
      for (const ref of head.items) {
        if (field.change !== 'renamed' && field.change !== 'removed') {
          // Type changes: references that the checker still resolves to the field.
          if (!ref.targets?.includes(field.head?.key)) continue;
        }
        const where = classifyFile(ref.file);
        const wasConsumer = baseResolvedAt.has(`${ref.file}:${ref.line}:${ref.column}`) && where === 'unchanged';
        const item = {
          file: ref.file, line: ref.line, column: ref.column, access: ref.access, fileStatus: where,
          from: ref.from ? index.brief(ref.from)?.qualifiedName ?? null : null, code: lineText(contents[ref.file], ref.line)
        };
        if (field.change === 'renamed' || field.change === 'removed') {
          const targets = ref.targets ?? [];
          if (targets.length && !targets.some(target => target.endsWith(`#${field.owner}.${field.oldName}`))) {
            otherDeclarations.push({ ...item, resolvesTo: targets, resolution: ref.resolution });
            continue;
          }
          if (targets.length) item.match = { kind: 'checker-declaration', note: 'the head program still has a declaration with this owner and name', evidence: EVIDENCE.STATIC };
          else if (ref.basis === 'missing-on-type') item.match = { kind: 'type-lacks-property', receiverType: ref.receiverType, note: `the checker types the receiver as ${ref.receiverType}, which has no property ${field.oldName}`, evidence: EVIDENCE.STATIC };
          else item.match = { kind: 'name-only', note: ref.indexSignature ? 'receiver has an index signature; only the name matches' : 'receiver type unknown (any/untyped); only the name matches', evidence: EVIDENCE.HEURISTIC };
          if (wasConsumer) item.baseResolution = { resolvedTo: field.base.key, method: 'typescript-checker on base', evidence: EVIDENCE.STATIC };
        } else {
          item.match = { kind: 'checker-declaration', evidence: EVIDENCE.STATIC };
        }
        if (where === 'changed-in-this-diff') changedFileRefs++;
        remaining.push(item);
      }
      if (head.truncated) unknowns.push(`More than ${head.items.length} head references named ${field.oldName}; the rest are not listed.`);
      // Dynamic element access on values whose type mentions the owner.
      const ownerType = field.owner.split('.')[0];
      let dynamicCount = 0;
      for (const facts of index.facts.values()) for (const ref of facts.propertyRefs ?? []) if (ref.basis === 'computed-key' && ref.receiverType && new RegExp(`\\b${escapeRe(ownerType)}\\b`).test(ref.receiverType)) dynamicCount++;
      if (dynamicCount) unknowns.push(`${dynamicCount} computed-key access(es) (obj[expr]) on values typed with ${ownerType}: which field they read cannot be determined statically.`);
      if (baseRefs) {
        field.baseReferences = {
          resolvedToField: baseRefs.resolved.length,
          sample: baseRefs.resolved.slice(0, 8).map(ref => ({ file: ref.file, line: ref.line, access: ref.access, fileStatus: changeSet.files.some(file => file.oldPath === ref.file) ? 'changed-in-this-diff' : 'unchanged' })),
          nameOnly: baseRefs.byName.filter(ref => !ref.targets).length,
          method: 'typescript-checker over the base revision of changed files and unchanged files mentioning the name',
          scope: { files: base.paths.length, truncated: base.truncated }
        };
      } else unknowns.push('Base references were not computed.');
    } else {
      // Python / Rust: name-only matches in files of the same language.
      const re = new RegExp(`\\.${escapeRe(field.oldName)}\\b`);
      const dynamicRe = field.language === 'python' ? new RegExp(`(?:getattr|setattr|hasattr|delattr)\\s*\\([^)]*['"]${escapeRe(field.oldName)}['"]`) : null;
      let scanned = 0;
      let dynamic = 0;
      for (const [filePath, content] of Object.entries(contents)) {
        if (typeof content !== 'string' || classifyPath(filePath).language !== field.language) continue;
        if (++scanned > options.maxScanFiles) { unknowns.push(`Name scan stopped after ${options.maxScanFiles} files.`); break; }
        if (!content.includes(field.oldName)) continue;
        content.split('\n').forEach((text, i) => {
          if (re.test(text)) {
            const where = classifyFile(filePath);
            if (where === 'changed-in-this-diff') changedFileRefs++;
            remaining.push({ file: filePath, line: i + 1, fileStatus: where, code: text.trim().slice(0, 200), match: { kind: 'name-only', note: `text match on .${field.oldName}; ${field.language} attribute access is not resolved to a declaration`, evidence: EVIDENCE.HEURISTIC } });
          }
          if (dynamicRe?.test(text)) dynamic++;
        });
      }
      if (dynamic) unknowns.push(`${dynamic} getattr/setattr/hasattr call(s) name '${field.oldName}' as a string: dynamic access, not matched.`);
      unknowns.push(field.language === 'python'
        ? 'Python attribute references are name-only: monkeypatching, setattr, __getattr__, descriptors and star imports are not modelled.'
        : 'Rust field references are name-only: macros, derives and cfg-gated code are not expanded.');
    }

    // What the change itself did to references in changed files.
    let removedInChange = 0;
    let updatedToNewName = 0;
    const re = memberRe(field.oldName);
    const reNew = field.newName && field.newName !== field.oldName ? memberRe(field.newName) : null;
    for (const file of changeSet.files) {
      if (!file.oldPath || file.language !== field.language) continue;
      const before = countMatches(baseContents.get(file.oldPath), re);
      const after = countMatches(file.status === 'deleted' ? null : contents[file.path], re);
      if (before > after) removedInChange += before - after;
      if (reNew) {
        const newBefore = countMatches(baseContents.get(file.oldPath), reNew);
        const newAfter = countMatches(file.status === 'deleted' ? null : contents[file.path], reNew);
        if (newAfter > newBefore && before > after) updatedToNewName += Math.min(newAfter - newBefore, before - after);
      }
    }
    if (field.change === 'renamed' && updatedToNewName) field.renameEvidence.push(`${updatedToNewName} reference(s) changed from .${field.oldName} to .${field.newName} in this diff`);

    // Implementations of a changed interface/type that still declare the old name.
    const implementations = [];
    if (TS_LANGUAGES.has(field.language) && (field.declarationKind === 'interface-property' || field.declarationKind === 'type-literal-property')) {
      const ownerName = field.owner.split('.')[0];
      const ownerSymbol = (index.fileSymbols.get(field.file) ?? []).map(id => index.symbols.get(id)).find(symbol => symbol?.name === ownerName && ['interface', 'type', 'class'].includes(symbol.kind));
      for (const edge of ownerSymbol ? (index.subtypes.get(ownerSymbol.id) ?? []) : []) {
        const sub = index.symbols.get(edge.from);
        if (!sub) continue;
        const decls = index.facts.get(sub.file)?.propertyDecls ?? [];
        const own = decls.filter(decl => decl.owner === sub.qualifiedName);
        const declaresOld = own.find(decl => decl.name === field.oldName);
        const declaresNew = field.newName ? own.find(decl => decl.name === field.newName) : null;
        implementations.push({
          symbol: sub.qualifiedName, file: sub.file, line: sub.startLine, relation: edge.kind, fileStatus: classifyFile(sub.file),
          declaresOldName: declaresOld ? { line: declaresOld.line } : null,
          ...(field.newName && field.newName !== field.oldName ? { declaresNewName: declaresNew ? { line: declaresNew.line } : null } : {}),
          evidence: EVIDENCE.STATIC
        });
      }
    }

    const unchangedRemaining = remaining.filter(item => item.fileStatus === 'unchanged');
    const strength = item => (item.baseResolution ? 0 : item.match.kind === 'type-lacks-property' ? 1 : item.match.kind === 'checker-declaration' ? 2 : 3);
    remaining.sort((a, b) => (a.fileStatus === b.fileStatus ? 0 : a.fileStatus === 'unchanged' ? -1 : 1) || strength(a) - strength(b) || a.file.localeCompare(b.file) || a.line - b.line);
    results.push({
      change: field.change, owner: field.owner, oldName: field.oldName, newName: field.newName,
      language: field.language, declarationKind: field.declarationKind,
      declaration: { base: field.base, head: field.head },
      ...(field.change === 'renamed' ? { renameEvidence: field.renameEvidence } : {}),
      ...(field.baseReferences ? { baseReferences: field.baseReferences } : {}),
      headReferences: {
        total: remaining.length,
        inUnchangedFiles: unchangedRemaining.length,
        inChangedFiles: changedFileRefs,
        items: remaining.slice(0, options.maxRefsPerField),
        ...(remaining.length > options.maxRefsPerField ? { notListed: remaining.length - options.maxRefsPerField } : {})
      },
      ...(otherDeclarations.length ? { sameNameOtherDeclarations: { total: otherDeclarations.length, note: `the checker resolves these .${field.oldName} references to a different declaration; they are not references to this field`, items: otherDeclarations.slice(0, 5) } } : {}),
      referencesChangedInThisDiff: { oldNameRemoved: removedInChange, ...(field.newName && field.newName !== field.oldName ? { changedToNewName: updatedToNewName } : {}), method: 'occurrence counts of the member name in base vs head of each changed file' },
      ...(implementations.length ? { implementations } : {}),
      unknowns
    });
  }
  return {
    schema: FIELD_CHANGES_SCHEMA,
    fields: results,
    otherDeclarationChanges: declarationChanges.filter(change => !relevant.includes(change)).slice(0, 20).map(change => ({ change: change.change, owner: change.owner, name: change.oldName, file: change.file })),
    notes,
    interpretation: 'A remaining reference is a place to look, not a defect: a field can be renamed on one type while another type keeps the old name, and name-only matches may refer to anything with that name.',
    elapsedMs: Math.round(performance.now() - started)
  };
}
