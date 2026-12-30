/**
 * The review dossier: everything a reviewer needs to judge a change, in the
 * order they need it, as one text.
 *
 * A diff shows hunks. Judging them takes the whole function after the change,
 * the lines that were taken out, how callers use it, and what parallel code
 * does. The dossier prints each changed function in full with the change
 * marked, and puts those facts directly under it.
 */
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { coChanges, endsIn, lastCoverage, linksOf, matches } from '../intel/links.mjs';
import { CALLABLE_KINDS } from '../languages/contract.mjs';
import { linkNotes } from '../notes/notes.mjs';
import { diffHunks, readBlobs, WORKTREE } from './git-revisions.mjs';
import { findDeviations, siblingsOf, twinsOf } from './deviations.mjs';

const PAGE = 45_000;
const FULL_FUNCTION = 170;
const AROUND = 12;
const LISTED_ONLY = /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|poetry\.lock|uv\.lock)$|\.(?:min\.(?:js|css)|map|snap|svg|png|jpe?g|gif|ico|woff2?|ttf|pdf|po|pot|mo|csv|lock|ipynb)$|(?:^|\/)(?:dist|vendor|node_modules|third_party)\//i;
const PROSE = /\.(?:md|mdx|rst|txt|adoc)$/i;
const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const cut = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const GUARD = /\b(?:if|elif|guard|throw|raise|except|catch|try|finally|assert|await|return|unless|match|case|default)\b|&&|\|\||\?\?|[!=]==?|[<>]=?/;

export const METHOD = `HOW TO USE THIS
Most missed bugs sit in code the reviewer read: a trigger they did not think of, an effect they did not follow, or a doubt they talked themselves out of. So:
1. Go through every numbered block. Do not stop after the first bugs.
2. For each new or changed condition, early return, loop, conversion and default, name a concrete input that would make it go wrong: empty, missing, zero, first or last element, the root or boundary value, duplicates, other letter case, other type, a second call, state restored from an earlier session, another option switched on, another platform or working directory.
3. "removed" lines did something. Find what does it now.
4. Read what callers pass and what siblings do. If siblings honour an option, a case or an error that this code does not, that is a candidate.
5. Keep a candidate unless a line you can quote refutes it. "Unlikely" and "probably intended" do not refute it.
6. Rank by how soon a real user would run into it.`;

/** Regions of the new file to print: whole functions when they are short enough, windows otherwise. */
function regionsOf(hunks, lines, callables) {
  const wanted = [];
  for (const hunk of hunks) {
    const from = Math.max(1, hunk.newCount ? hunk.newStart : hunk.newStart);
    const to = Math.max(from, hunk.newStart + Math.max(hunk.newCount, 1) - 1);
    const around = callables.filter(item => item.startLine <= from && item.endLine >= to && item.endLine - item.startLine < FULL_FUNCTION).sort((a, b) => a.startLine - b.startLine || b.endLine - a.endLine)[0];
    wanted.push(around ? [Math.max(1, around.startLine - 1), around.endLine] : [Math.max(1, from - AROUND), Math.min(lines.length, to + AROUND)]);
  }
  wanted.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [from, to] of wanted) {
    const last = merged.at(-1);
    if (last && from <= last[1] + 4) last[1] = Math.max(last[1], to); else merged.push([from, to]);
  }
  return merged;
}

function printRegion([from, to], lines, oldLines, hunks) {
  const out = [];
  const starts = new Map(hunks.map(hunk => [hunk.newCount ? hunk.newStart : hunk.newStart + 1, hunk]));
  const added = new Set();
  for (const hunk of hunks) for (let i = 0; i < hunk.newCount; i++) added.add(hunk.newStart + i);
  const removed = hunk => { for (let i = 0; i < Math.min(hunk.oldCount, 60); i++) out.push(`      - ${cut(oldLines[hunk.oldStart - 1 + i] ?? '', 220)}`); if (hunk.oldCount > 60) out.push(`      - … ${hunk.oldCount - 60} more removed lines`); };
  for (let n = from; n <= Math.min(to, lines.length); n++) {
    if (starts.has(n)) removed(starts.get(n));
    out.push(`${String(n).padStart(5)} ${added.has(n) ? '+' : ' '} ${cut(lines[n - 1], 240)}`.trimEnd());
  }
  if (starts.has(to + 1) && !starts.get(to + 1).newCount) removed(starts.get(to + 1));
  return out;
}

export async function reviewDossier({ engine, root, changeSet, index, view, path: only, page = 1 }) {
  const { comparison, summary } = changeSet;
  const isTest = file => view.isTest(index, file) || /(?:^|\/)(?:tests?|__tests__|spec|testing|e2e)\/|[._-](?:test|spec)\.[a-z]+$/i.test(file);
  const hunksByFile = changeSet.hunksByFile ?? diffHunks(root, comparison);
  const inScope = changeSet.files.filter(file => !only || file.path === only || file.path.startsWith(`${only.replace(/\/$/, '')}/`));
  const shown = [];
  const listed = [];
  // Generated mirrors (src/ and a published copy of it) repeat the same change; one copy is enough to read.
  const changes = new Map();
  const mirrorOf = new Map();
  for (const file of [...inScope].sort((a, b) => Number(/(?:^|\/)(?:dist|deno_dist|lib|build|out)\//.test(a.path)) - Number(/(?:^|\/)(?:dist|deno_dist|lib|build|out)\//.test(b.path)))) {
    const text = index.snapshot.contents[file.path];
    const hunks = hunksByFile.get(file.path)?.hunks ?? [];
    if (text === undefined || file.linesAdded < 3) continue;
    const lines = text.split('\n');
    const key = `${file.path.split('/').pop()}\0${hunks.flatMap(hunk => lines.slice(hunk.newStart - 1, hunk.newStart - 1 + hunk.newCount)).filter(line => !/^\s*(?:import|export)\b.*\bfrom\b|^\s*\}? ?from\b/.test(line)).join('\n').replace(/\s+/g, '')}`;
    if (changes.has(key)) mirrorOf.set(file.path, changes.get(key)); else changes.set(key, file.path);
  }
  for (const file of inScope) {
    const hunks = hunksByFile.get(file.path)?.hunks ?? [];
    const quiet = mirrorOf.has(file.path) || file.binary || !hunks.length || LISTED_ONLY.test(file.path) || PROSE.test(file.path) || isTest(file.path) || ['generated', 'vendored', 'build-output'].includes(file.category) || /(?:locales?|i18n|translations?|lang)\/.*\.(?:json|ya?ml|properties)$/i.test(file.path);
    (quiet && only !== file.path ? listed : shown).push({ ...file, hunks });
  }
  const missingHead = shown.filter(file => file.status !== 'deleted' && index.snapshot.contents[file.path] === undefined).map(file => file.path);
  const headBlobs = comparison.head?.ref === WORKTREE || !comparison.head?.commit ? null : readBlobs(root, comparison.head.commit, missingHead);
  const { readFile } = await import('node:fs/promises');
  const headText = async file => index.snapshot.contents[file] ?? headBlobs?.get(file) ?? await readFile(path.join(root, file), 'utf8').catch(() => '');
  const missingBase = shown.filter(file => file.oldPath && !changeSet.baseContents.has(file.oldPath)).map(file => file.oldPath);
  const baseBlobs = missingBase.length ? readBlobs(root, comparison.base.effective ?? comparison.base.commit, missingBase) : new Map();

  const changedIds = new Set(changeSet.symbols.map(symbol => symbol.id));
  const deviations = findDeviations({ index, changeSet, isTest: file => isTest(file) || mirrorOf.has(file) });
  const fields = await engine.fieldChanges(changeSet).then(result => result.fields.filter(field => field.headReferences.total && field.change !== 'type-changed'), () => []);
  const asyncItems = engine.asyncChanges(changeSet).results.filter(item => item.classification !== 'likely-equivalent');

  const partners = [];
  const report = comparison.head?.ref === WORKTREE ? await lastCoverage(root) : null;
  const newest = report ? Math.max(0, ...await Promise.all(shown.map(file => stat(path.join(root, file.path)).then(info => info.mtimeMs, () => 0)))) : 0;
  const coverage = report && report.at >= newest ? report : null; // an older report counts other lines
  const blocks = [];
  for (const file of shown) {
    const oldLines = file.oldPath ? (changeSet.baseContents.get(file.oldPath) ?? baseBlobs.get(file.oldPath) ?? '').split('\n') : [];
    if (file.status === 'deleted') { blocks.push({ file: file.path, head: `${file.path} (deleted, ${plural(oldLines.length, 'line')})`, body: oldLines.slice(0, 80).map(line => `      - ${cut(line, 200)}`) }); continue; }
    const lines = (await headText(file.path)).split('\n');
    const symbols = (index.fileSymbols.get(file.path) ?? []).map(id => index.symbols.get(id)).filter(Boolean);
    const callables = symbols.filter(item => CALLABLE_KINDS.has(item.kind));
    const fresh = file.status === 'added';
    const regions = fresh ? chunks(lines, callables) : regionsOf(file.hunks, lines, callables);
    for (const region of regions) {
      const body = fresh ? lines.slice(region[0] - 1, region[1]).map((line, i) => `${String(region[0] + i).padStart(5)}   ${cut(line, 240)}`.trimEnd()) : printRegion(region, lines, oldLines, file.hunks);
      const inside = changeSet.symbols.filter(symbol => symbol.file === file.path && symbol.new && symbol.status !== 'formatting-only' && index.symbols.has(symbol.id)).map(symbol => ({ change: symbol, symbol: index.symbols.get(symbol.id) })).filter(({ symbol }) => symbol.startLine >= region[0] && symbol.startLine <= region[1] && CALLABLE_KINDS.has(symbol.kind) && !['field', 'variable'].includes(symbol.kind) && view.visible(index, symbol.id).id === symbol.id);
      const facts = [];
      for (const item of inside.slice(0, 12)) facts.push(...factsFor({ index, view, isTest, changedIds, ...item }));
      facts.push(...linkNotes(index, file.path, region[0], region[1]).slice(0, 8));
      if (coverage && !fresh) { const dead = (coverage.missed(file.path) ?? []).filter(line => file.hunks.some(hunk => line >= hunk.newStart && line < hunk.newStart + hunk.newCount) && line >= region[0] && line <= region[1]); if (dead.length) facts.push(`changed lines the last test run did not execute (${coverage.name}): ${dead.slice(0, 12).join(', ')}${dead.length > 12 ? ` +${dead.length - 12}` : ''}`); }
      if (!fresh) facts.push(...lostGuards(region, file.hunks, lines, oldLines));
      for (const item of deviations) if (item.file === file.path && item.line >= region[0] && item.line <= region[1]) { item.used = true; facts.push(`CHECK ${item.line}: ${item.text}`); }
      for (const item of asyncItems) { const at = item.head?.line ?? item.symbol.lines?.[0]; if (item.symbol.file === file.path && at >= region[0] && at <= region[1]) facts.push(`CHECK ${at}: ${item.kind}: ${cut(item.newBehaviour ?? '', 200)}`); }
      blocks.push({ file: file.path, head: `${file.path}:${region[0]}-${region[1]}${fresh ? ' (new file)' : ''}`, body, facts });
    }
  }
  const leftovers = [...brokenLinks({ index, changeSet, baseContents: new Map([...baseBlobs, ...changeSet.baseContents]), files: inScope.filter(file => !isTest(file.path)) }), ...deviations.filter(item => !item.used && (!only || item.file.startsWith(only))).map(item => `${item.file}:${item.line} ${item.text}`)];
  const byType = ref => !['name-only', 'textual-name'].includes(ref.match?.kind) && !isTest(ref.file);
  for (const field of fields.filter(item => item.headReferences.items.some(byType)).slice(0, 12)) leftovers.push(`field ${field.owner}.${field.oldName}${field.newName && field.newName !== field.oldName ? ` → ${field.newName}` : ` (${field.change})`} is still used by its old name or type at ${field.headReferences.items.filter(byType).slice(0, 6).map(ref => `${ref.file}:${ref.line}`).join(', ')}`);
  const history = await coChanges(root);
  const inChange = new Set(changeSet.files.map(file => file.path));
  for (const file of shown) for (const item of history.partners(file.path).filter(other => !inChange.has(other.file) && index.snapshot.entries.has(other.file) && other.together >= 5 && other.together >= other.of * 0.7).slice(0, 2)) partners.push(`${file.path} was changed together with ${item.file} in ${item.together} of its ${item.of} recent commits; not in this change`);
  const removed = changeSet.symbols.filter(symbol => symbol.status === 'removed' && !isTest(symbol.file));
  if (removed.length) {
    const impact = await engine.impact(index, changeSet, removed.map(symbol => ({ ...symbol })), { maxDepth: 1 });
    // By name alone only counts when the name is distinctive and nothing else still defines it.
    const dangling = impact.danglingReferences.filter(item => !item.kind.startsWith('unresolved') || (item.name.length > 5 && !/^__/.test(item.name) && !index.byName.has(item.name.toLowerCase())));
    if (dangling.length) leftovers.push(`still refers to something this change removed: ${dangling.slice(0, 12).map(item => `${item.name} ${item.file}:${item.line}`).join(', ')}`);
  }

  // Pages hold whole blocks, so no function is split between two answers.
  const pages = [[]];
  let size = 0;
  blocks.forEach((block, i) => {
    const text = `### ${i + 1}. ${block.head}\n${block.body.join('\n')}${block.facts?.length ? `\n${block.facts.map(fact => `  > ${fact}`).join('\n')}` : ''}`;
    if (size + text.length > PAGE && pages.at(-1).length) { pages.push([]); size = 0; }
    pages.at(-1).push(text.length > PAGE * 1.5 ? `${text.slice(0, PAGE * 1.5)}\n… cut; read the rest of ${block.file}` : text);
    size += text.length;
  });
  const number = Math.min(Math.max(1, page), pages.length);
  const out = [];
  out.push(`${comparison.base?.ref ?? 'base'} → ${comparison.head?.ref === WORKTREE ? 'working tree' : comparison.head?.ref}: ${plural(summary.files, 'file')}, +${summary.linesAdded} -${summary.linesDeleted}. ${plural(blocks.length, 'block')} to review${pages.length > 1 ? `, page ${number} of ${pages.length}` : ''}. "+" added, "-" removed; each block shows the whole function after the change.`);
  if (number === 1 && listed.length) out.push(`Not printed: ${listed.slice(0, 25).map(file => `${file.path} (+${file.linesAdded} -${file.linesDeleted}${file.status === 'modified' ? '' : `, ${file.status}`}${mirrorOf.has(file.path) ? `, same change as ${mirrorOf.get(file.path)}` : ''})`).join(', ')}${listed.length > 25 ? ` +${listed.length - 25}` : ''}`);
  out.push(...pages[number - 1].map(text => `\n${text}`));
  if (number === pages.length && leftovers.length) out.push(`\n### Across files\n${leftovers.map(item => `  > CHECK ${item}`).join('\n')}`);
  if (number === pages.length && partners.length) out.push(`\n### History\n${partners.slice(0, 5).map(item => `  > ${item}`).join('\n')}`);
  if (summary.dependencyChanges && number === 1) out.push(`\nDependencies: ${changeSet.dependencies.slice(0, 10).map(item => `${item.name} ${item.from ?? item.before ?? '(none)'} → ${item.to ?? item.after ?? '(none)'}`).join(', ')}`);
  if (number < pages.length) out.push(`\nPAGE ${number} OF ${pages.length}. Call review again with page: ${number + 1}; the review is not complete without it.`);
  out.push(`\n${METHOD}`);
  return out.join('\n');
}

/** A new file in pieces that end between functions. */
function chunks(lines, callables) {
  if (lines.length <= 260) return [[1, lines.length]];
  const out = [];
  let from = 1;
  while (from <= lines.length) {
    let to = Math.min(lines.length, from + 219);
    if (to < lines.length) { const ends = callables.filter(item => item.endLine > from + 60 && item.endLine <= to && !callables.some(other => other !== item && other.startLine < item.startLine && other.endLine > item.endLine)).map(item => item.endLine); if (ends.length) to = Math.max(...ends); }
    out.push([from, to]);
    from = to + 1;
  }
  return out;
}

function factsFor({ index, view, isTest, changedIds, change, symbol }) {
  const facts = [];
  const name = symbol.qualifiedName;
  const source = file => (index.snapshot.contents[file] ?? '').split('\n');
  const sites = [];
  const tests = new Set();
  for (const site of index.incoming(view.callTarget(index, symbol))) { if (isTest(site.file)) tests.add(site.file); else if (!sites.some(other => other.file === site.file && other.line === site.line)) sites.push(site); }
  if (change.status === 'interface-changed' && change.old?.signature) facts.push(`${name} signature was: ${cut(change.old.signature.replace(/\s+/g, ' '), 220)}`);
  const outside = sites.filter(site => !changedIds.has(view.visible(index, site.from).id));
  const order = [...outside, ...sites.filter(site => !outside.includes(site))];
  if (order.length) {
    const max = change.status === 'interface-changed' ? 10 : 5;
    facts.push(`${name} is called from ${plural(order.length, 'place')}${outside.length ? ` (${outside.length} in functions this change does not touch)` : ''}:`);
    for (const site of order.slice(0, max)) facts.push(`   ${site.file}:${site.line} ${cut((source(site.file)[site.line - 1] ?? '').trim(), 150)}`);
    if (order.length > max) facts.push(`   +${order.length - max} more: trace ${name}`);
  } else if (symbol.exported === false || !symbol.exported) facts.push(`${name}: no caller found${tests.size ? ' outside tests' : ''}`);
  for (const twin of twinsOf(index, symbol)) facts.push(`CHECK ${symbol.startLine}: ${twin.text}`);
  const siblings = siblingsOf(index, symbol, changedIds);
  if (siblings?.unchanged.length) {
    facts.push(`${plural(siblings.unchanged.length, 'sibling')} of ${name} (${siblings.relation}) not changed here: ${siblings.unchanged.slice(0, 5).map(item => `${item.qualifiedName} ${item.file}:${item.startLine}`).join(', ')}${siblings.unchanged.length > 5 ? ` +${siblings.unchanged.length - 5}` : ''}`);
    if (siblings.missing.length) facts.push(`CHECK ${symbol.startLine}: most siblings of ${name} use these, it does not: ${siblings.missing.join(', ')}`);
  }
  return facts;
}

function stillNamed(links, key) {
  const [table, column] = key.split('.');
  const still = links.readersOf(table, column).filter(item => item.near).map(item => `${item.file}:${item.line}`);
  return still.length ? `still named at ${still.slice(0, 5).join(', ')}${still.length > 5 ? ` +${still.length - 5}` : ''}` : '';
}

/** Names this change took away on one side while the other side of the link still uses them. */
function brokenLinks({ index, changeSet, baseContents, files }) {
  const links = linksOf(index);
  const out = [];
  const seen = new Set();
  for (const file of files) {
    const before = file.oldPath ? endsIn(file.oldPath, baseContents.get(file.oldPath) ?? '') : [];
    // The routes of the base get the mount prefix that the routes of this file have now.
    const after = endsIn(file.path, index.snapshot.contents[file.path] ?? '');
    const isRoute = end => end.kind === 'http' && end.side === 'def';
    const mounted = links.ends(file.path).filter(isRoute).map(end => { const plain = after.find(other => isRoute(other) && other.line === end.line); return plain && end.parts.slice(0, end.parts.length - plain.parts.length); }).find(Boolean) ?? [];
    for (const end of before) {
      const key = `${end.kind}\0${end.side}\0${end.method}\0${end.key}`;
      if (!end.key || seen.has(key)) continue;
      seen.add(key);
      if (end.kind === 'column' && !links.named('column', end.key).def.length) { const text = stillNamed(links, end.key); if (text) out.push(`${file.path} no longer has column ${end.key}, ${text}`); }
      if (isRoute(end)) {
        if (after.some(other => isRoute(other) && other.key === end.key && (other.method === end.method || !other.method))) continue;
        end.parts = [...mounted, ...end.parts];
        if (mounted.length) end.text = `/${mounted.join('/')}/${end.text}`.replace(/\/{2,}/g, '/');
        const uses = links.routes.use.filter(use => use.file !== file.path && (!use.method || !end.method || use.method === end.method) && matches(end.parts, use.parts) && (use.sure || end.parts.filter(part => part !== '*').length > 1) && !links.partners(use).length);
        if (uses.length) out.push(`route ${end.method ? `${end.method} ` : ''}${end.text} is gone, still requested at ${uses.slice(0, 4).map(use => `${use.file}:${use.line}`).join(', ')}`);
      } else if (end.kind === 'event') {
        const now = links.named('event', end.key);
        const other = end.side === 'def' ? now.use : now.def;
        if (!(end.side === 'def' ? now.def : now.use).length && other.length) out.push(`"${end.key}" is no longer ${end.side === 'def' ? 'handled' : 'sent'} anywhere, still ${end.side === 'def' ? 'sent' : 'expected'} at ${other.slice(0, 3).map(item => `${item.file}:${item.line}`).join(', ')}`);
      }
    }
    const now = links.ends(file.path);
    const added = line => (changeSet.hunksByFile?.get(file.path)?.hunks ?? []).some(hunk => line >= hunk.newStart && line < hunk.newStart + hunk.newCount);
    for (const end of now) {
      if (!added(end.line)) continue;
      if (end.kind === 'env' && end.side === 'use' && !before.some(old => old.kind === 'env' && old.key === end.key)) {
        const documented = [...links.byFile.values()].flat().filter(item => item.kind === 'env' && item.side === 'def');
        // Only where the project keeps such a list and lists most of what it reads.
        if (documented.length >= 3 && !documented.some(item => item.key === end.key) && !seen.has(end.key)) { seen.add(end.key); out.push(`${file.path}:${end.line} reads ${end.key}, which ${documented[0].file} does not list`); }
      } else if (end.kind === 'column-gone') {
        const text = stillNamed(links, end.key);
        if (text) out.push(`${file.path}:${end.line} removes or renames column ${end.key}, ${text}`);
      }
    }
  }
  return out;
}

/** Conditions and error handling that left the function and did not come back in any form. */
function lostGuards([from, to], hunks, lines, oldLines) {
  const now = lines.slice(from - 1, to).join('\n').replace(/\s+/g, '');
  const lost = [];
  for (const hunk of hunks) {
    if (hunk.newStart + Math.max(hunk.newCount, 1) - 1 < from || hunk.newStart > to) continue;
    for (let i = 0; i < hunk.oldCount; i++) {
      const line = (oldLines[hunk.oldStart - 1 + i] ?? '').trim();
      if (line.length < 8 || !GUARD.test(line) || /^(?:\/\/|#|\*|\/\*|import|from|use )/.test(line) || now.includes(line.replace(/\s+/g, ''))) continue;
      lost.push(cut(line, 110));
    }
  }
  return lost.length ? [`removed conditions, returns or error handling: ${lost.slice(0, 6).join('  |  ')}${lost.length > 6 ? `  | +${lost.length - 6}` : ''}`] : [];
}
