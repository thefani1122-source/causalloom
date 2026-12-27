/**
 * Places where changed code departs from what the rest of the repository does.
 *
 * None of these is a defect by itself. Each is a fact a reviewer rarely has in
 * front of them when reading a diff: how the other callers treat the same
 * result, what the parallel implementations do, where an identifier that
 * should be unique already exists. Every fact names the lines it rests on.
 */
import { CALLABLE_KINDS } from '../languages/contract.mjs';

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const FAMILY = { typescript: 'js', javascript: 'js', python: 'python', rust: 'rust', java: 'jvm', kotlin: 'jvm', c: 'c', cpp: 'c', go: 'go', csharp: 'csharp', php: 'php', ruby: 'ruby', swift: 'swift' };
const COMMON_CALLS = new Set(['get', 'set', 'len', 'str', 'int', 'list', 'dict', 'map', 'filter', 'push', 'require', 'String', 'Number', 'Boolean', 'Object', 'Array', 'print', 'log', 'open', 'join', 'split', 'append', 'format', 'parse', 'stringify', 'new', 'Some', 'Ok', 'Err', 'vec', 'clone', 'iter', 'collect', 'unwrap', 'super', 'min', 'max', 'round', 'keys', 'values', 'entries', 'then', 'find', 'match', 'exec', 'slice', 'substring', 'substr', 'indexOf', 'trim', 'replace', 'pop', 'shift', 'splice', 'concat', 'next', 'iter_mut', 'items', 'copy', 'sorted', 'super']);

/** Line numbers a diff added or rewrote, per file (head side). */
export function addedLines(hunks) {
  const lines = new Set();
  for (const hunk of hunks) for (let i = 0; i < hunk.newCount; i++) lines.add(hunk.newStart + i);
  return lines;
}

/** Index of the line on which the call that starts on `start` closes. */
function callEnd(lines, start) {
  let depth = 0;
  for (let i = start; i < Math.min(lines.length, start + 40); i++) {
    for (const char of lines[i]) { if (char === '(') depth++; else if (char === ')') depth--; }
    if (depth <= 0) return i;
  }
  return start;
}

/** Whether the variable assigned on lines[start] is checked before its first use, and where; null when unclear. */
function treatment(lines, start, variable) {
  const v = escape(variable);
  const guard = new RegExp(`(?:\\bif\\b|\\bwhile\\b|\\bunless\\b|\\belif\\b)[^\\n]*\\b${v}\\b(?!\\s*[.([])|!${v}\\b|\\bnot ${v}\\b(?!\\s*[.([])|\\b${v}\\b\\s*(?:\\?\\.|\\?\\?|&&|\\|\\||[!=]==?\\s*(?:null|undefined|None)|is (?:not )?None|and\\b|or\\b)|assert[^\\n]*\\b${v}\\b`);
  const use = new RegExp(`\\b${v}\\s*(?:\\.|\\[)`);
  const end = callEnd(lines, start);
  const indent = /^\s*/.exec(lines[start])[0].length;
  for (let i = end + 1, seen = 0; i < lines.length && seen < 8; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    if (/^\s*/.exec(line)[0].length < indent && !/^\s*[)}\]]/.test(line)) return null;
    seen++;
    if (guard.test(line)) return { how: 'guarded', line: i + 1 };
    if (use.test(line)) return { how: 'unguarded', line: i + 1 };
  }
  return null;
}

const ASSIGN = /(?:^|[\s;{(])(?:const|let|var)?\s*([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:await\s+)?((?:[A-Za-z_$][\w$]*\s*(?:\.|\?\.)\s*)*)([A-Za-z_$][\w$]*)\s*\(/;

/** A result every other caller checks before use, used unchecked on a changed line. */
function uncheckedResults({ sources, changed }) {
  const wanted = new Map();
  for (const { file, lines, added } of changed) {
    // The assignment may be old: what counts is that the unchecked use, or the call, is part of the change.
    const nearby = new Set([...added].flatMap(number => Array.from({ length: 45 }, (_, i) => number - i)).filter(number => number > 0));
    for (const number of nearby) {
      const match = ASSIGN.exec(lines[number - 1] ?? '');
      if (!match || COMMON_CALLS.has(match[3]) || match[3].length < 4) continue;
      const found = treatment(lines, number - 1, match[1]);
      if (found?.how !== 'unguarded' || !(added.has(number) || added.has(found.line))) continue;
      if (!wanted.has(match[3])) wanted.set(match[3], []);
      wanted.get(match[3]).push({ file, line: found.line, call: number });
    }
  }
  if (!wanted.size) return [];
  const names = new RegExp(`=\\s*(?:await\\s+)?[\\w$.?\\s]*\\b(${[...wanted.keys()].map(escape).join('|')})\\s*\\(`);
  const others = new Map();
  for (const [file, { lines, family }] of sources) {
    for (let i = 0; i < lines.length; i++) {
      if (!names.test(lines[i])) continue;
      const match = ASSIGN.exec(lines[i]);
      if (!match || !wanted.has(match[3]) || wanted.get(match[3]).some(site => site.file === file && site.call === i + 1)) continue;
      const how = treatment(lines, i, match[1])?.how;
      if (!how) continue;
      if (!others.has(match[3])) others.set(match[3], { guarded: [], unguarded: 0, family });
      const entry = others.get(match[3]);
      if (how === 'guarded') entry.guarded.push(`${file}:${i + 1}`); else entry.unguarded++;
    }
  }
  const out = [];
  for (const [name, sites] of wanted) {
    const seen = others.get(name);
    if (!seen || seen.guarded.length < 4 || seen.guarded.length < 9 * seen.unguarded) continue;
    for (const site of sites) out.push({ kind: 'unchecked-result', file: site.file, line: site.line, text: `uses the result of ${name}() without a check; ${seen.guarded.length} of ${seen.guarded.length + seen.unguarded} other places check it first (e.g. ${seen.guarded.slice(0, 2).join(', ')})` });
  }
  return out;
}

const LITERAL_USE = /(?:\b([A-Za-z_$][\w$]*)\s*\(\s*|\b(id|ID|Id|name|key|code|slug|command|route|event|type|testId|htmlFor|dest)\s*[:=]\s*\{?\s*)(['"`])([^'"`\n$]{3,80})\3/g;

/** A literal that is unique wherever this call or key is used, except here. */
function repeatedIdentifiers({ sources, changed }) {
  const uses = [];
  const wanted = new Set();
  for (const { file, lines, added } of changed) for (const number of added) {
    for (const match of (lines[number - 1] ?? '').matchAll(LITERAL_USE)) {
      const via = match[1] ? `${match[1]}(` : `${match[2]}:`;
      if ((match[1] && COMMON_CALLS.has(match[1])) || /\s/.test(match[4])) continue; // sentences repeat for good reasons
      uses.push({ file, line: number, via, literal: match[4] });
      wanted.add(via);
    }
  }
  if (!uses.length) return [];
  const table = new Map();
  const quick = new RegExp([...wanted].map(via => via.endsWith('(') ? `\\b${escape(via.slice(0, -1))}\\s*\\(` : `\\b${escape(via.slice(0, -1))}\\s*[:=]`).join('|'));
  for (const [file, { lines }] of sources) for (let i = 0; i < lines.length; i++) {
    if (lines[i].length > 400 || !quick.test(lines[i])) continue;
    for (const match of lines[i].matchAll(LITERAL_USE)) {
      const via = match[1] ? `${match[1]}(` : `${match[2]}:`;
      if (!wanted.has(via)) continue;
      if (!table.has(via)) table.set(via, new Map());
      const literals = table.get(via);
      if (!literals.has(match[4])) literals.set(match[4], []);
      literals.get(match[4]).push({ file, line: i + 1 });
    }
  }
  const out = [];
  const reported = new Set();
  for (const use of uses) {
    const literals = table.get(use.via);
    const places = literals?.get(use.literal) ?? [];
    const key = `${use.via}${use.literal}`;
    if (places.length !== 2 || reported.has(key)) continue;
    // Unique across the repository, or else within this one file.
    const everywhere = [...literals.values()];
    const here = everywhere.map(list => list.filter(place => place.file === use.file)).filter(list => list.length);
    const local = here.length >= 5 && here.filter(list => list.length === 1).length >= 0.85 * here.length && places.filter(place => place.file === use.file).length > 1;
    const wide = everywhere.length >= 8 && everywhere.filter(list => list.length === 1).length >= 0.9 * everywhere.length;
    if (!local && !wide) continue;
    reported.add(key);
    const other = places.filter(place => place.file !== use.file || place.line !== use.line).slice(0, 2).map(place => `${place.file}:${place.line}`);
    const call = use.via.endsWith('(') ? `${use.via}"${use.literal}")` : `${use.via.slice(0, -1)} "${use.literal}"`;
    out.push({ kind: 'repeated-identifier', file: use.file, line: use.line, text: `${call} also appears at ${other.join(', ')}; almost every other value passed there is used once${local && !wide ? ' in this file' : ''}` });
  }
  return out;
}

/** A bare `return` inside a loop ends the whole function, not one iteration. */
function loopExits({ changed }) {
  const out = [];
  for (const { file, lines, added } of changed) for (const number of added) {
    const line = lines[number - 1] ?? '';
    if (!/^\s*(?:if\b.*\)\s*)?\{?\s*return\s*;?\s*\}?$/.test(line)) continue;
    let indent = /^\s*/.exec(line)[0].length;
    for (let i = number - 2; i >= 0 && i > number - 120; i--) {
      if (!lines[i].trim()) continue;
      const own = /^\s*/.exec(lines[i])[0].length;
      if (own >= indent) continue;
      indent = own;
      if (/\bfunction\b|=>|^\s*(?:async\s+)?def |^\s*(?:pub\s+)?(?:async\s+)?fn |^\s*(?:async\s+)?[\w$]+\([^)]*\)\s*\{$/.test(lines[i]) && !/^\s*(?:if|for|while|switch|catch)\b/.test(lines[i])) break;
      if (/^\s*(?:for|while)\b/.test(lines[i])) { out.push({ kind: 'loop-exit', file, line: number, text: `return leaves the loop that starts on line ${i + 1}; the remaining items are not processed` }); break; }
    }
  }
  return out;
}

const NOT_WORDS = new Set(['for', 'while', 'switch', 'catch', 'return', 'function', 'length', 'await', 'async', 'typeof', 'not', 'and', 'constructor', 'Error', 'TypeError', 'ValueError', 'toString', 'hasOwnProperty']);
const WORD = /(?:\.|\?\.)\s*([A-Za-z_$][\w$]{2,})|\b([A-Za-z_$][\w$]{2,})\s*\(/g;
const vocabulary = text => new Set([...text.matchAll(WORD)].map(match => match[1] ?? match[2]).filter(word => !NOT_WORDS.has(word) && !COMMON_CALLS.has(word)));

/** Unchanged implementations of the same contract, and what most of them use that this one does not. */
const wordsOf = name => new Set(name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(word => word.length > 1));
/**
 * Members of the same type with nearly the same name (`add_api_route`,
 * `add_api_websocket_route`) that pass on state of the object this one does not.
 */
export function twinsOf(index, symbol) {
  const owner = index.symbols.get(symbol.container);
  if (!CALLABLE_KINDS.has(symbol.kind) || !owner || owner.kind === 'module') return [];
  const words = wordsOf(symbol.name);
  if (words.size < 2) return [];
  const lines = (index.snapshot.contents[symbol.file] ?? '').split('\n');
  const state = item => new Set([...lines.slice(item.startLine - 1, item.endLine).join('\n').matchAll(/\b(?:self|this|\$this)(?:\.|->)(\w+)\b(?!\s*\()/g)].map(match => match[1]));
  const own = state(symbol);
  const out = [];
  for (const id of index.children.get(owner.id) ?? []) {
    const other = index.symbols.get(id);
    if (other.id === symbol.id || other.kind !== symbol.kind || other.file !== symbol.file) continue;
    const theirs = wordsOf(other.name);
    const shared = [...words].filter(word => theirs.has(word)).length;
    if (shared < 2 || shared / new Set([...words, ...theirs]).size < 0.6) continue;
    const missing = [...state(other)].filter(name => !own.has(name));
    if (missing.length && missing.length <= 3) out.push({ other, missing, text: `${other.name} (line ${other.startLine}), the counterpart of ${symbol.name}, uses ${missing.join(', ')} of the object; ${symbol.name} does not` });
  }
  return out.length <= 2 ? out : [];
}

export function siblingsOf(index, symbol, changedIds) {
  if (!CALLABLE_KINDS.has(symbol.kind)) return null;
  const above = index.superMembers.get(symbol.id) ?? [];
  let list = [...new Set(above.flatMap(id => [...(index.implementations.get(id) ?? []), ...(index.overrides.get(id) ?? [])]))];
  let relation = 'implement the same member';
  if (!list.length && symbol.exported && symbol.name.length > 3) {
    const folder = symbol.file.split('/').slice(0, -1);
    const near = folder.slice(0, Math.max(1, folder.length - 1)).join('/');
    list = (index.byName.get(symbol.name.toLowerCase()) ?? []).map(id => index.symbols.get(id)).filter(other => other && other.name === symbol.name && other.kind === symbol.kind && other.file !== symbol.file && other.exported && other.file.startsWith(`${near}/`)).map(other => other.id);
    relation = 'have the same name nearby';
  }
  const text = item => (index.snapshot.contents[item.file] ?? '').split('\n').slice(item.startLine - 1, item.endLine).join('\n');
  const items = list.filter(id => id !== symbol.id).map(id => index.symbols.get(id)).filter(item => item && !index.isTestSymbol(item.id));
  if (!items.length || items.length > 40) return null;
  let missing = [];
  if (items.length >= 2 && above.length) {
    const own = vocabulary(text(symbol));
    const counts = new Map();
    for (const item of items) for (const word of vocabulary(text(item))) counts.set(word, (counts.get(word) ?? 0) + 1);
    missing = [...counts].filter(([word, count]) => count >= 2 && count >= 0.66 * items.length && !own.has(word)).map(([word]) => word).slice(0, 8);
  }
  return { relation, unchanged: items.filter(item => !changedIds.has(item.id)), changed: items.filter(item => changedIds.has(item.id)).length, missing };
}

/** Files that enumerate the neighbours of something new, but not the new thing. */
function missingRegistrations({ index, changeSet, sources, isTest }) {
  const out = [];
  const touched = new Set(changeSet.files.map(file => file.path));
  const added = changeSet.symbols.filter(symbol => symbol.status === 'added' && !isTest(symbol.file) && symbol.name.length > 3 && ['class', 'enum-member', 'variable', 'constant', 'function', 'struct'].includes(symbol.kind)).slice(0, 25);
  for (const symbol of added) {
    const current = index.symbols.get(symbol.id);
    if (!current) continue;
    const parents = new Set((index.supertypes.get(symbol.id) ?? []).map(edge => edge.to).filter(Boolean));
    let kin = [...new Set([...parents].flatMap(id => (index.subtypes.get(id) ?? []).map(edge => edge.from)))].map(id => index.symbols.get(id));
    if (kin.length < 4) {
      const container = index.symbols.get(current.container);
      if (container?.kind === 'enum') kin = (index.children.get(container.id) ?? []).map(id => index.symbols.get(id));
    }
    kin = kin.filter(item => item && item.id !== symbol.id && item.name.length > 3 && !isTest(item.file)).slice(0, 30);
    if (kin.length < 3 || kin.length > 15) continue;
    const names = kin.map(item => new RegExp(`\\b${escape(item.name)}\\b`));
    const own = new RegExp(`\\b${escape(symbol.name)}\\b`);
    const lists = [];
    for (const [file, { text }] of sources) {
      if (touched.has(file) || own.test(text)) continue;
      const count = names.filter(name => name.test(text)).length;
      if (count >= 3 && count >= 0.6 * kin.length) lists.push(`${file} (${count} of ${kin.length})`);
    }
    if (lists.length) out.push({ kind: 'not-registered', file: symbol.file, line: symbol.new?.startLine ?? current.startLine, text: `${symbol.name} is new, but these unchanged files list its siblings (${kin.slice(0, 3).map(item => item.name).join(', ')}…) without it: ${lists.slice(0, 4).join(', ')}` });
  }
  return out;
}

/** Options and fields a change declares that no code reads. */
function unreadOptions({ changed, sources }) {
  const wanted = new Map();
  for (const { file, lines, added } of changed) for (const number of added) {
    const match = /^\s*(?:readonly\s+)?([a-z][\w$]{3,})\?\s*:\s*\S/.exec(lines[number - 1] ?? '');
    if (match && !wanted.has(match[1])) wanted.set(match[1], { file, line: number });
  }
  const out = [];
  for (const [name, site] of [...wanted].slice(0, 60)) {
    const word = new RegExp(`\\b${escape(name)}\\b`, 'g');
    let count = 0;
    for (const { text } of sources.values()) { count += (text.match(word) ?? []).length; if (count > 1) break; }
    if (count === 1) out.push({ kind: 'unread-option', file: site.file, line: site.line, text: `option "${name}" is declared but nothing in the repository reads it` });
  }
  return out;
}

export function findDeviations({ index, changeSet, isTest }) {
  const families = new Set();
  const changed = [];
  for (const file of changeSet.files) {
    const text = index.snapshot.contents[file.path];
    if (text === undefined || file.status === 'deleted' || isTest(file.path) || !FAMILY[file.language]) continue;
    families.add(FAMILY[file.language]);
    changed.push({ file: file.path, lines: text.split('\n'), added: addedLines(changeSet.hunksByFile.get(file.path)?.hunks ?? []) });
  }
  if (!changed.length) return [];
  const sources = new Map();
  for (const [file, entry] of index.snapshot.entries) {
    const family = FAMILY[entry.language];
    const text = index.snapshot.contents[file];
    if (!family || !families.has(family) || text === undefined || isTest(file) || text.length > 600_000) continue;
    let lines;
    sources.set(file, { text, family, get lines() { return lines ??= text.split('\n'); } });
  }
  const context = { index, changeSet, sources, changed, isTest };
  return [...uncheckedResults(context), ...repeatedIdentifiers(context), ...loopExits(context), ...missingRegistrations(context), ...unreadOptions(context)]
    .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
}
