/**
 * Short facts about the code an agent has just opened or edited, for hosts
 * that can add context to a tool result (Claude Code hooks).
 *
 * An agent asks for a relationship only when it suspects one. These notes are
 * for the ones it had no reason to suspect: the page that requests this route,
 * the query on this table, the caller in a file it never opened. The rules:
 *
 *   - only what the opened text does not show, with file and line;
 *   - a few lines, once per file or function in a conversation;
 *   - nothing to say means no output; never a warning, a demand or a refusal.
 */
import { CALLABLE_KINDS, RESOLUTION } from '../languages/contract.mjs';
import { siblingsOf, twinsOf } from '../change/deviations.mjs';
import { linksOf } from '../intel/links.mjs';

const MAX_LINES = 6;
const MAX_CHARS = 900;
const cut = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const places = (items, max = 4) => { const files = new Set(); const all = items.filter(item => !files.has(item.file) && files.add(item.file)).map(item => `${item.file}:${item.line}`); return `${all.slice(0, max).join(', ')}${all.length > max ? ` +${all.length - max}` : ''}`; };

const isTest = (index, file) => ['test', 'fixture'].includes(index.snapshot.entries.get(file)?.primary);
const codeAt = (index, file, line) => cut((index.snapshot.contents[file]?.split('\n')[line - 1] ?? '').trim(), 110);

/** What the named ends between two lines connect to, one line per relationship. */
export function linkNotes(index, file, from = 1, to = Infinity) {
  const links = linksOf(index);
  const out = [];
  const seen = new Set();
  for (const end of links.ends(file)) {
    if (end.line < from || end.line > to) continue;
    const key = `${end.kind}\0${end.side}\0${end.method ?? ''}\0${end.key}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const others = links.partners(end).filter(other => other.file !== file);
    if (!others.length) continue;
    if (end.kind === 'http' && end.side === 'def') out.push(`:${end.line} route ${end.method ? `${end.method} ` : ''}${end.text} is requested at ${places(others)}`);
    else if (end.kind === 'http') { const [route] = others; const handler = index.fileSymbols.has(route.file) ? index.enclosingSymbol(route.file, route.line) : null; out.push(`:${end.line} ${cut(end.text, 60)} is served by ${route.file}:${route.line}${handler && handler.kind !== 'module' ? ` ${handler.qualifiedName}` : ''}`); }
    else if (end.kind === 'table') { const defined = others.filter(other => other.side === 'def'); const used = others.filter(other => other.side === 'use'); out.push(`:${end.line} table ${end.key}${defined.length ? ` defined in ${places(defined.slice(-3), 3)}` : ''}${used.length ? `${defined.length ? ';' : ''} queried at ${places(used)}` : ''}`); }
    else if (end.kind === 'event') out.push(`:${end.line} "${end.key}" is ${end.side === 'use' ? 'handled' : 'sent'} at ${places(others)}`);
  }
  return out;
}

/** What one conversation has opened and been told. */
export class NoteSession {
  constructor() { this.opened = new Set(); this.edited = new Set(); this.told = new Set(); this.waiting = []; }
  once(key) { if (this.told.has(key)) return false; this.told.add(key); return true; }
}

function render(file, lines) {
  if (!lines.length) return '';
  const out = [`CausalLoom, elsewhere in this repository (${file}):`];
  let size = out[0].length;
  for (const line of lines.slice(0, MAX_LINES)) { if (size + line.length > MAX_CHARS) break; out.push(`- ${line}`); size += line.length; }
  return out.length > 1 ? out.join('\n') : '';
}

/** After a file was read, whole or in part. */
export function notesForRead({ index, history, session, file, from = 1, to = Infinity }) {
  session.opened.add(file);
  if (!index.snapshot.contents[file] || isTest(index, file)) return '';
  const found = linkNotes(index, file, from, to);
  const lines = [...found.filter(line => !/^:\d+ table /.test(line)).slice(0, 4), ...found.filter(line => /^:\d+ table /.test(line)).slice(0, 2)].slice(0, 4).filter(line => session.once(`${file}\0${line}`));
  if (session.once(`read\0${file}`)) {
    // Functions that other files depend on, by how many do.
    const used = [];
    for (const id of index.fileSymbols.get(file) ?? []) {
      const symbol = index.symbols.get(id);
      if (!CALLABLE_KINDS.has(symbol.kind) || symbol.kind === 'constructor') continue;
      const sites = index.incoming(id).filter(site => site.file !== file && !isTest(index, site.file) && site.resolution === RESOLUTION.RESOLVED && !site.via);
      const files = new Set(sites.map(site => site.file));
      if (files.size) used.push({ symbol, sites, files });
    }
    used.sort((a, b) => b.files.size - a.files.size);
    if (used.length) lines.push(`used from other files: ${used.slice(0, 3).map(({ symbol, sites, files }) => `${symbol.qualifiedName} (${files.size > 1 ? `${files.size} files, e.g. ` : ''}${sites[0].file}:${sites[0].line})`).join('; ')}${used.length > 3 ? `; +${used.length - 3} functions` : ''}`);
    const partners = history?.partners(file).filter(item => index.snapshot.entries.has(item.file)).slice(0, 3) ?? [];
    if (partners.length) lines.push(`usually changed together with ${partners.map(item => `${item.file} (${item.together} of ${item.of} commits)`).join(', ')}`);
  }
  return render(file, lines);
}

/** After an edit. `lines` are the edited lines in the indexed (pre-edit) version. */
export function notesForEdit({ index, history, session, file, lines: touched }) {
  session.opened.add(file);
  session.edited.add(file);
  if (!index.snapshot.contents[file] || isTest(index, file)) return '';
  const out = [];
  const symbols = [...new Set(touched.map(line => index.enclosingSymbol(file, line)))].filter(symbol => symbol && CALLABLE_KINDS.has(symbol.kind));
  for (const symbol of symbols.slice(0, 3)) {
    if (!session.once(`edit\0${symbol.id}`)) continue;
    const sites = [];
    const tests = new Set();
    for (const site of index.incoming(symbol.id)) { if (isTest(index, site.file)) tests.add(site.file); else if (!sites.some(other => other.file === site.file && other.line === site.line)) sites.push(site); }
    const unseen = sites.filter(site => !session.opened.has(site.file));
    if (unseen.length) out.push(`${symbol.qualifiedName} is called in ${unseen.length} place${unseen.length === 1 ? '' : 's'} you have not opened: ${unseen.slice(0, 3).map(site => `${site.file}:${site.line} \`${codeAt(index, site.file, site.line)}\``).join('; ')}${unseen.length > 3 ? ` +${unseen.length - 3}` : ''}`);
    const siblings = siblingsOf(index, symbol, new Set());
    if (siblings?.unchanged.length) out.push(`${siblings.unchanged.length} sibling${siblings.unchanged.length === 1 ? '' : 's'} of ${symbol.qualifiedName} (${siblings.relation}): ${siblings.unchanged.slice(0, 3).map(item => `${item.file}:${item.startLine}`).join(', ')}`);
    for (const twin of twinsOf(index, symbol)) out.push(twin.text);
    out.push(...linkNotes(index, file, symbol.startLine - 6, symbol.endLine).filter(line => session.once(`${file}\0${line}`)).slice(0, 3));
    if (tests.size) out.push(`${symbol.qualifiedName} is exercised by ${[...tests].slice(0, 2).join(', ')}`);
  }
  if (!symbols.length) out.push(...linkNotes(index, file, Math.min(...touched) - 2, Math.max(...touched) + 2).filter(line => session.once(`${file}\0${line}`)).slice(0, 3));
  if (session.once(`partners\0${file}`)) {
    const partners = history?.partners(file).filter(item => index.snapshot.entries.has(item.file) && !session.opened.has(item.file)).slice(0, 2) ?? [];
    if (partners.length) out.push(`usually changed together with ${partners.map(item => `${item.file} (${item.together} of ${item.of} commits)`).join(', ')}, not opened yet`);
  }
  return render(file, out);
}
