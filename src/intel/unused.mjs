/**
 * Code nothing refers to, in three parts: no reference at all, referenced only
 * in its own file, and files nothing imports.
 *
 * A reference is an identifier in code. Text inside a string is never code: a
 * name found there only lowers the confidence, because `handlers[name]` or a
 * config file may still reach it.
 */
import path from 'node:path';
import ts from 'typescript';
import { computedImports } from './blind-spots.mjs';
import { entryFiles } from './entries.mjs';

const JS = /\.[cm]?[jt]sx?$/;
const COMPONENT = /\.(?:vue|svelte|astro)$/;
const KINDS = new Set(['function', 'class', 'variable', 'type', 'interface', 'enum', 'method', 'struct', 'trait']);
const WORD = /[A-Za-z_$][\w$]*/g;

const tokenCache = new Map();
/** Identifiers of one file: name → offsets, words inside its strings, and names it only passes on (`export { x } from`). */
function tokensOf(file, text, hash) {
  const key = `${file}\0${hash}`;
  if (tokenCache.has(key)) return tokenCache.get(key);
  const names = new Map();
  const strings = new Set();
  const passed = new Map();
  const aliases = new Map();
  let defaultName = null;
  const add = (name, at) => { if (!names.has(name)) names.set(name, []); names.get(name).push(at); };
  const words = value => { for (const [word] of value.matchAll(WORD)) strings.add(word); };
  if (JS.test(file)) {
    const kind = /x$/.test(file) ? ts.ScriptKind.TSX : /\.[cm]?js$/.test(file) ? ts.ScriptKind.JSX : ts.ScriptKind.TS;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, kind);
    const visit = (node, parent) => {
      if (ts.isIdentifier(node)) {
        const declares = parent && parent.name === node && !ts.isPropertyAccessExpression(parent) && !ts.isJsxAttribute(parent) && !ts.isShorthandPropertyAssignment(parent) && !ts.isImportSpecifier(parent) && !ts.isExportSpecifier(parent) && !ts.isMetaProperty(parent) && !(ts.isBindingElement(parent) && !parent.propertyName);
        if (!declares && !(ts.isLabeledStatement(parent))) add(node.text, node.getStart(source));
        return;
      }
      if (ts.isStringLiteralLike(node)) { words(node.text); return; }
      if (node.kind === ts.SyntaxKind.TemplateHead || node.kind === ts.SyntaxKind.TemplateMiddle || node.kind === ts.SyntaxKind.TemplateTail) { words(node.text); return; }
      if (ts.isExportDeclaration(node)) {
        for (const item of node.exportClause && ts.isNamedExports(node.exportClause) ? node.exportClause.elements : []) {
          const from = (item.propertyName ?? item.name).text;
          passed.set(from, item.name.text);
          if (item.name.text !== from) { if (!aliases.has(from)) aliases.set(from, []); aliases.get(from).push(item.name.text); }
        }
        return;
      }
      if (ts.isExportAssignment(node) && ts.isIdentifier(node.expression)) { defaultName = node.expression.text; return; }
      if (node.modifiers?.some(item => item.kind === ts.SyntaxKind.DefaultKeyword) && node.name) defaultName = node.name.text;
      ts.forEachChild(node, child => visit(child, node));
    };
    visit(source, undefined);
  } else {
    // Comments and strings out, offsets kept.
    const hashComments = /\.(?:py|rb|php)$/.test(file);
    const pattern = new RegExp(`${/\.py$/.test(file) ? '"""[\\s\\S]*?"""|\'\'\'[\\s\\S]*?\'\'\'|' : ''}/\\*[\\s\\S]*?\\*/|//[^\\n]*|${hashComments ? '#[^\\n]*|' : ''}"(?:[^"\\\\\\n]|\\\\.)*"|${/\.(?:rs|go|java|kt|cs|swift|c|h|cc|cpp|hpp)$/.test(file) ? '' : "'(?:[^'\\\\\\n]|\\\\.)*'|"}\`[^\`]*\``, 'g');
    const plain = COMPONENT.test(file) ? text : text.replace(pattern, part => { if (!/^(?:\/[/*]|#)/.test(part)) words(part); return part.replace(/[^\n]/g, ' '); });
    for (const match of plain.matchAll(WORD)) add(match[0], match.index);
  }
  if (tokenCache.size > 6000) tokenCache.clear();
  const result = { names, strings, passed, aliases, defaultName };
  tokenCache.set(key, result);
  return result;
}

/** @returns {Promise<{ none: object[], ownFile: object[], testsOnly: object[], files: object[], checked: object }>} */
export async function findUnused(index, { path: prefix } = {}) {
  const { contents, entries } = index.snapshot;
  const under = file => !prefix || file === prefix || file.startsWith(prefix.replace(/\/?$/, '/'));
  const isTest = file => ['test', 'fixture', 'generated'].includes(entries.get(file)?.primary);
  const starts = await entryFiles(index);
  const loads = computedImports(index).filter(item => item.folder);
  const maybeLoaded = file => loads.find(item => file.startsWith(item.folder) && item.file !== file);

  const tokens = new Map();
  /** name → files that name it in code */
  const inCode = new Map();
  const inStrings = new Map();
  for (const file of new Set([...index.facts.keys(), ...Object.keys(contents).filter(name => COMPONENT.test(name))])) {
    if (contents[file] === undefined) continue;
    const found = tokensOf(file, contents[file], entries.get(file)?.hash ?? contents[file].length);
    tokens.set(file, found);
    for (const name of found.names.keys()) { if (!inCode.has(name)) inCode.set(name, []); inCode.get(name).push(file); }
    for (const name of found.strings) { if (!inStrings.has(name)) inStrings.set(name, []); if (inStrings.get(name).length < 5) inStrings.get(name).push(file); }
  }

  // Who can see the exports of a file: its importers, and those of the files that pass them on.
  // `$lib/constants`: an alias that could not be resolved still ends in the path of the file.
  const byTail = new Map();
  for (const [file, list] of index.importsOut) for (const item of list) if (!item.resolvedFile && JS.test(file) && /^[@~$#][\w-]*\//.test(item.specifier)) {
    const tail = item.specifier.replace(/^[^/]*\//, '').replace(/\.[cm]?[jt]s$/, '').replace(/\/index$/, '');
    if (!byTail.has(tail)) byTail.set(tail, []);
    byTail.get(tail).push({ ...item, file });
  }
  const importersOf = file => {
    const direct = index.importers.get(file) ?? [];
    if (!byTail.size) return direct;
    const parts = file.replace(/\.[cm]?[jt]sx?$/, '').replace(/\/index$/, '').split('/');
    return [...direct, ...parts.flatMap((_, at) => byTail.get(parts.slice(at).join('/')) ?? [])];
  };
  const seenBy = new Map();
  const viewers = file => {
    if (seenBy.has(file)) return seenBy.get(file);
    const out = new Set();
    let isPublic = false;
    const queue = [file];
    const done = new Set(queue);
    while (queue.length) {
      const at = queue.pop();
      if (/public API/.test(starts.get(at) ?? '')) isPublic = true;
      for (const item of importersOf(at)) {
        out.add(item.file);
        const passes = item.kind === 're-export' || (tokens.get(item.file)?.passed.size ?? 0) > 0;
        if (passes && !done.has(item.file)) { done.add(item.file); queue.push(item.file); }
      }
    }
    seenBy.set(file, { files: out, isPublic });
    return seenBy.get(file);
  };

  /** `import * as schema` handed over whole: `drizzle(client, { schema })`. */
  const wholeUse = file => {
    for (const item of index.importers.get(file) ?? []) for (const entry of item.names ?? []) if (entry.imported === '*') {
      const text = contents[item.file] ?? '';
      for (const at of tokens.get(item.file)?.names.get(entry.local) ?? []) if (!/^\s*\??\./.test(text.slice(at + entry.local.length, at + entry.local.length + 10)) && !/\*\s+as\s+$/.test(text.slice(Math.max(0, at - 12), at))) return `${item.file}:${item.line}`;
    }
    return null;
  };

  const lineStarts = new Map();
  /** Offsets of a symbol; adapters that only record lines get whole lines. */
  const spanOf = symbol => {
    if (Number.isInteger(symbol.startOffset)) return [symbol.startOffset, symbol.endOffset];
    if (!lineStarts.has(symbol.file)) { const starts = [0]; for (const match of contents[symbol.file].matchAll(/\n/g)) starts.push(match.index + 1); lineStarts.set(symbol.file, starts); }
    const at = lineStarts.get(symbol.file);
    return [at[symbol.startLine - 1] ?? 0, at[symbol.endLine] ?? contents[symbol.file].length + 1];
  };
  const candidates = [];
  let checked = 0;
  for (const symbol of index.symbols.values()) {
    const { file, name } = symbol;
    if (!KINDS.has(symbol.kind) || !under(file) || isTest(file) || /\.d\.[cm]?ts$/.test(file) || !tokens.has(file) || !/^[A-Za-z_$][\w$]*$/.test(name) || /^_+$/.test(name)) continue;
    const parent = index.symbols.get(symbol.container);
    const member = symbol.kind === 'method';
    // `{ onReady() {} }`: a member of an object literal answers to whoever receives the object.
    if (JS.test(file) && (member ? !['class', 'module'].includes(parent?.kind) : symbol.kind === 'function' && parent && parent.kind !== 'module' && !new RegExp(`^(?:export\\s+)?(?:async\\s+)?function\\b|^(?:const|let|var)\\b|^${name.replace(/\$/g, '\\$')}\\s*(?::[^=]*)?=(?![=>])`).test(contents[file].slice(symbol.startOffset, symbol.startOffset + 400)))) continue;
    if (JS.test(file) && symbol.startColumn > 1 && /\bdeclare\s+(?:module|global)\b/.test(contents[file].slice(0, symbol.startOffset))) continue;
    if (!member && parent && parent.kind !== 'module' && symbol.kind !== 'function') continue;
    if (symbol.decorators?.length || (parent?.decorators?.length && member) || index.superMembers.get(symbol.id)?.size || index.superMembers.get(symbol.id)?.length) continue;
    // Called by the runtime or by a base class outside the repository.
    if (member && (/^__\w+__$/.test(name) || /^(?:toString|toJSON|valueOf|render|constructor|main|new|drop|fmt|init|setUp|tearDown|dispose|handle\w*|on[A-Z]\w*|component\w+|get\w*State\w*)$/.test(name) || parent?.kind === 'object')) continue;
    if (!member && /^(?:main|init|default|_|setup|teardown|handler)$/.test(name)) continue;
    if (/\.(?:go|java|kt|cs|swift|php|rb|c|h|cc|cpp|hpp)$/.test(file) && member && /^\s*(?:@Override|override)/m.test(symbol.signature ?? '')) continue;
    checked++;
    const reason = starts.get(file) ?? '';
    if (symbol.exported && !member && /convention|file route|config file|story|migration|public API/.test(reason)) continue;
    const own = tokens.get(file);
    const js = JS.test(file);
    const names = [name, ...(own.aliases.get(name) ?? [])];
    const view = viewers(file);
    if (symbol.exported && view.isPublic) continue;
    if (own.defaultName === name && [...view.files].some(other => (index.importsOut.get(other) ?? []).some(item => item.resolvedFile === file && (item.names?.some(entry => entry.imported === 'default' || entry.imported === '*') || /dynamic|require/.test(item.kind))))) continue;
    const span = spanOf(symbol);
    const refs = (own.names.get(name) ?? []).filter(at => at < span[0] || at >= span[1]).map(at => ({ file, at }));
    // The declaration itself is an identifier in the languages that are read as text.
    if (!js && member) refs.length = 0;
    const elsewhere = new Set();
    for (const alias of names) for (const other of inCode.get(alias) ?? []) if (other !== file && (!js || member || view.files.has(other) || COMPONENT.test(other))) elsewhere.add(other);
    if (member && !js && (own.names.get(name)?.length ?? 0) > 1) continue;
    for (const other of elsewhere) for (const alias of names) for (const at of tokens.get(other).names.get(alias) ?? []) refs.push({ file: other, at });
    if (member && js && !refs.length && inCode.get(name)?.some(other => other !== file)) continue;
    candidates.push({ symbol, refs, span });
  }

  // Code that only unused code refers to is unused as well.
  const dead = new Map();
  for (let changed = true; changed;) {
    changed = false;
    for (const item of candidates) {
      if (dead.has(item.symbol.id)) continue;
      const by = new Set();
      const live = item.refs.some(ref => { for (const other of dead.values()) if (other.symbol.file === ref.file && ref.at >= other.span[0] && ref.at < other.span[1]) { by.add(other.symbol); return false; } return true; });
      if (!live) { dead.set(item.symbol.id, { ...item, by: [...by] }); changed = true; }
    }
  }

  const files = [];
  const orphan = new Set();
  for (const file of index.facts.keys()) {
    if (!JS.test(file) || !under(file) || isTest(file) || starts.has(file) || /\.d\.[cm]?ts$/.test(file)) continue;
    const users = [...new Set(importersOf(file).map(item => item.file))].filter(other => other !== file);
    const base = path.posix.basename(file).replace(/\.[cm]?[jt]sx?$/, '');
    if (users.some(user => !isTest(user))) continue;
    if (Object.entries(contents).some(([other, text]) => COMPONENT.test(other) && new RegExp(`from\\s*["'][^"']*/${base.replace(/[$.]/g, '\\$&')}(?:\\.[jt]s)?["']`).test(text))) continue;
    const load = maybeLoaded(file);
    files.push({ file, tests: users.length, confidence: load ? 'maybe' : 'resolved', why: load ? `computed import at ${load.file}:${load.line}` : null });
    orphan.add(file);
  }

  const none = [];
  const ownFile = [];
  const testsOnly = [];
  const users = new Map();
  const rowOf = new Map();
  for (const { symbol, refs, span } of candidates) {
    // The file is reported as a whole.
    if (orphan.has(symbol.file)) continue;
    const row = { name: symbol.qualifiedName, kind: symbol.kind, file: symbol.file, line: symbol.startLine, exported: symbol.exported === true, confidence: 'resolved', why: null };
    const gone = dead.get(symbol.id);
    if (gone || refs.every(ref => isTest(ref.file))) {
      const load = symbol.exported && maybeLoaded(symbol.file);
      const text = (inStrings.get(symbol.name) ?? []).find(file => symbol.name.length > 3 && !isTest(file));
      const whole = symbol.exported && symbol.kind !== 'type' && symbol.kind !== 'interface' && wholeUse(symbol.file);
      const named = symbol.exported && /^named in /.test(starts.get(symbol.file) ?? '') && starts.get(symbol.file);
      // `export const save = register({…})`: nobody names it, but loading the file does something.
      const runs = symbol.kind === 'variable' && /^[^=]*=(?![=>])\s*(?:await\s+)?(?:new\s+)?[\w$.]+\s*(?:<[^()]*>)?\(/.test(contents[symbol.file].slice(span[0], span[0] + 400));
      if (runs) Object.assign(row, { confidence: 'maybe', why: 'its initializer runs a call when the file loads' });
      else if (whole) Object.assign(row, { confidence: 'maybe', why: `the whole module is passed on at ${whole}` });
      else if (named) Object.assign(row, { confidence: 'maybe', why: `the file is ${named}` });
      else if (load) Object.assign(row, { confidence: 'maybe', why: `computed import at ${load.file}:${load.line}` });
      else if (text) Object.assign(row, { confidence: 'maybe', why: `the name is in a string in ${text}` });
      if (gone?.by.length) { row.onlyUsedBy = gone.by.slice(0, 3).map(item => item.qualifiedName); users.set(row, gone.by.map(item => item.id)); }
      if (gone) rowOf.set(symbol.id, row);
      if (gone) none.push(row); else testsOnly.push({ ...row, tests: [...new Set(refs.map(ref => ref.file))].slice(0, 3) });
    } else if (symbol.exported && symbol.kind !== 'method' && /\.(?:[cm]?[jt]sx?|rs)$/.test(symbol.file) && refs.every(ref => ref.file === symbol.file || isTest(ref.file))) {
      ownFile.push({ ...row, tests: refs.some(ref => ref.file !== symbol.file) });
    }
  }
  // What an uncertain finding uses is uncertain too.
  for (let changed = true; changed;) {
    changed = false;
    for (const [row, ids] of users) if (row.confidence === 'resolved' && ids.some(id => rowOf.get(id)?.confidence === 'maybe')) { row.confidence = 'maybe'; changed = true; }
  }
  const order = (a, b) => (a.confidence === b.confidence ? 0 : a.confidence === 'resolved' ? -1 : 1) || a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0);
  return { none: none.sort(order), testsOnly: testsOnly.sort(order), ownFile: ownFile.sort(order), files: files.sort(order), checked: { symbols: checked, files: index.facts.size, entryFiles: starts.size } };
}
