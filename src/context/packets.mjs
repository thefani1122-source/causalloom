/**
 * Adaptive context packets.
 *
 * A packet is the smallest useful bundle of source-backed context for a
 * question about specific symbols, a review unit, or a line range. Depth
 * controls *what kind* of context is considered; the character budget
 * controls *how much* is included. Items are added in priority order and
 * whatever does not fit is listed in `omitted` with a handle, so the model can
 * request it explicitly instead of receiving everything at once.
 *
 * Depths (each includes the previous):
 *   symbol        – the target's code (and its diff hunks when it changed)
 *   direct        – call sites of direct callers, resolved callee signatures, type contracts
 *   impact        – transitive impact summary, related tests, importers, entry points
 *   investigation – source-to-effect candidates and effect call sites touching the target
 *   architecture  – (separate axis) package, module imports/importers, sibling symbols
 */
import { EVIDENCE, RESOLUTION } from '../languages/contract.mjs';

export const PACKET_SCHEMA = 'causalloom.context-packet.v1';
export const DEPTHS = ['symbol', 'direct', 'impact', 'investigation', 'architecture'];
const DEPTH_RANK = { symbol: 0, direct: 1, impact: 2, investigation: 3, architecture: 1 };
const MAX_SYMBOL_LINES = 160;

export function numberedLines(content, startLine, endLine) {
  if (typeof content !== 'string') return null;
  const lines = content.split('\n');
  const start = Math.max(1, startLine);
  const end = Math.min(lines.length, endLine);
  const out = [];
  for (let line = start; line <= end; line++) out.push(`${String(line).padStart(5, ' ')} | ${lines[line - 1]}`);
  return out.join('\n');
}

function diffForSymbol(changeSet, changed) {
  if (!changeSet || !changed) return null;
  const file = changeSet.files.find(item => item.path === changed.file || item.oldPath === changed.file);
  const hunkInfo = changeSet.hunksByFile.get(file?.path) ?? changeSet.hunksByFile.get(file?.oldPath);
  if (!hunkInfo) return null;
  const newRange = changed.new?.lines;
  const oldRange = changed.old?.lines;
  const relevant = hunkInfo.hunks.filter(hunk => {
    const newHit = newRange && hunk.newStart <= newRange[1] && hunk.newStart + Math.max(hunk.newCount, 1) - 1 >= newRange[0];
    const oldHit = oldRange && hunk.oldStart <= oldRange[1] && hunk.oldStart + Math.max(hunk.oldCount, 1) - 1 >= oldRange[0];
    return newHit || oldHit;
  });
  const baseText = changeSet.baseContents.get(file?.oldPath ?? '');
  return relevant.slice(0, 12).map(hunk => ({
    old: hunk.oldCount ? { lines: [hunk.oldStart, hunk.oldStart + hunk.oldCount - 1], text: numberedLines(baseText, hunk.oldStart, Math.min(hunk.oldStart + hunk.oldCount - 1, hunk.oldStart + 40)) } : null,
    newLines: hunk.newCount ? [hunk.newStart, hunk.newStart + hunk.newCount - 1] : null
  }));
}

/**
 * @param {{ index, engine, changeSet?, impactFor?: Function }} env
 * @param {{ symbols?: string[], unit?: string, file?: string, lines?: [number,number] }} target
 */
const MAX_LISTED_OMISSIONS = 30;
const MAX_LISTED_UNKNOWNS = 12;

export async function buildContextPacket(env, target, { depth = 'direct', budgetChars = 24_000, includeArchitecture = false } = {}) {
  if (!DEPTHS.includes(depth)) throw new Error(`depth must be one of ${DEPTHS.join(', ')}`);
  if (!Number.isInteger(budgetChars) || budgetChars < 2000 || budgetChars > 400_000) throw new Error('budgetChars must be an integer between 2000 and 400000');
  const { index, changeSet } = env;
  const rank = DEPTH_RANK[depth];
  const withArchitecture = includeArchitecture || depth === 'architecture';

  // Resolve targets to symbol ids.
  let symbolIds = [...(target.symbols ?? [])];
  const unit = target.unit && changeSet ? changeSet.units.find(item => item.id === target.unit) : null;
  if (target.unit && !unit) throw new Error(`Unknown review unit ${target.unit}; call analyze_change first.`);
  if (unit) symbolIds.push(...unit.symbols);
  if (target.file) {
    const [start, end] = target.lines ?? [1, Number.MAX_SAFE_INTEGER];
    for (const id of index.fileSymbols.get(target.file) ?? []) {
      const symbol = index.symbols.get(id);
      if (symbol.kind !== 'module' && symbol.startLine <= end && symbol.endLine >= start) symbolIds.push(id);
    }
    if (!symbolIds.length && index.fileSymbols.has(target.file)) symbolIds.push(index.fileSymbols.get(target.file)[0]);
  }
  symbolIds = [...new Set(symbolIds)];
  // Prefer innermost symbols: drop containers whose members are also targets.
  const targetSet = new Set(symbolIds);
  symbolIds = symbolIds.filter(id => !(index.children.get(id) ?? []).some(child => targetSet.has(child)) || index.symbols.get(id)?.kind !== 'class');
  const changedById = new Map((changeSet?.symbols ?? []).map(symbol => [symbol.id, symbol]));

  const packet = {
    schema: PACKET_SCHEMA, snapshot: index.snapshot.id, depth,
    ...(changeSet ? { changeSet: changeSet.id, comparison: { base: changeSet.comparison.base.effective, head: changeSet.comparison.head.commit ?? 'WORKTREE' } } : {}),
    budget: { requestedChars: budgetChars, usedChars: 0, truncated: false },
    targets: [], sections: { source: [], removed: [], callSites: [], callees: [], typeContracts: [], tests: [], impact: null, dataFlow: [], effects: [], architecture: null },
    omitted: [], unknowns: [], evidenceClasses: {
      [EVIDENCE.OBSERVED]: 'source text and syntax at the cited span',
      [EVIDENCE.STATIC]: 'compiler/checker-derived relationship',
      [EVIDENCE.HEURISTIC]: 'pattern, naming or convention based; verify before relying on it'
    }
  };
  // `omitted` and `unknowns` count against the budget too, so each lists a bounded
  // number of entries; the rest are counted by section/kind in `notListed`.
  const notListed = { omitted: {}, unknowns: {} };
  const omit = entry => {
    if (packet.omitted.length < MAX_LISTED_OMISSIONS) packet.omitted.push(entry);
    else notListed.omitted[entry.section] = (notListed.omitted[entry.section] ?? 0) + 1;
  };
  const unknown = (text, kind) => {
    if (packet.unknowns.length < MAX_LISTED_UNKNOWNS) packet.unknowns.push(text);
    else notListed.unknowns[kind] = (notListed.unknowns[kind] ?? 0) + 1;
  };
  const size = () => JSON.stringify(packet).length;
  // Room kept for what is added after the sections: notListed counts, the closing caveat, usedChars.
  const fillLimit = budgetChars - Math.min(1200, Math.floor(budgetChars * 0.1));
  const tryAdd = (list, item, omittedEntry) => {
    list.push(item);
    if (size() <= fillLimit) return true;
    list.pop();
    packet.budget.truncated = true;
    if (omittedEntry) omit(omittedEntry);
    return false;
  };

  const removed = (unit ? (changeSet.symbols.filter(symbol => unit.files.includes(symbol.file) && symbol.status === 'removed')) : [])
    .concat((target.symbols ?? []).map(id => changedById.get(id)).filter(symbol => symbol?.status === 'removed'));
  for (const id of symbolIds) {
    const brief = index.brief(id);
    if (!brief.missing) packet.targets.push({ ...brief, ...(changedById.has(id) ? { change: { status: changedById.get(id).status, changes: changedById.get(id).changes } } : {}) });
  }
  if (!packet.targets.length && !removed.length) {
    return fitToBudget({ ...packet, status: 'no-targets', unknowns: ['No indexed symbol matched the request. Use find_symbols to locate a symbol id.'] }, budgetChars);
  }
  if (size() > fillLimit) packet.targets = packet.targets.slice(0, 20);

  // 1. Target source (+ diff hunks). Changed and smaller symbols first.
  const ordered = symbolIds.map(id => index.symbols.get(id)).filter(Boolean)
    .sort((a, b) => Number(changedById.has(b.id)) - Number(changedById.has(a.id)) || (a.endLine - a.startLine) - (b.endLine - b.startLine));
  for (const symbol of ordered) {
    if (symbol.kind === 'module' && ordered.length > 1) continue;
    const span = symbol.kind === 'module' ? [1, Math.min(symbol.endLine, 80)] : [symbol.startLine, Math.min(symbol.endLine, symbol.startLine + MAX_SYMBOL_LINES - 1)];
    const item = {
      handle: symbol.id, name: symbol.qualifiedName, file: symbol.file, lines: span,
      truncated: symbol.endLine > span[1], evidence: EVIDENCE.OBSERVED,
      code: numberedLines(index.snapshot.contents[symbol.file], span[0], span[1]),
      ...(changedById.has(symbol.id) ? { diff: diffForSymbol(changeSet, changedById.get(symbol.id)), change: changedById.get(symbol.id).changes } : {})
    };
    if (!tryAdd(packet.sections.source, item, { section: 'source', handle: symbol.id, file: symbol.file, lines: [symbol.startLine, symbol.endLine], expandWith: { tool: 'read_source', args: { path: symbol.file, startLine: symbol.startLine, endLine: Math.min(symbol.endLine, symbol.startLine + 119), ...(changeSet ? { changeSetId: changeSet.id } : {}) } } })) {
      // Try a header-only version so the model still sees the signature.
      tryAdd(packet.sections.source, { ...item, code: numberedLines(index.snapshot.contents[symbol.file], span[0], Math.min(span[1], span[0] + 4)), truncated: true, diff: undefined });
    }
  }
  for (const symbol of removed) {
    tryAdd(packet.sections.removed, { handle: symbol.id, name: symbol.qualifiedName, file: symbol.file, oldLines: symbol.old.lines, signature: symbol.old.signature,
      code: numberedLines(changeSet.baseContents.get(symbol.file), symbol.old.lines[0], Math.min(symbol.old.lines[1], symbol.old.lines[0] + 60)), evidence: EVIDENCE.OBSERVED });
  }

  const contents = index.snapshot.contents;
  if (rank >= 1) {
    // 2. Direct call sites, resolved first, with ±2 lines of context.
    for (const id of symbolIds) {
      const callers = index.callers(id, { limit: 40 });
      if (!callers) continue;
      for (const site of callers.items) {
        const caller = index.brief(site.from);
        const item = { target: id, caller: { id: site.from, name: caller.qualifiedName, file: site.file, role: caller.role }, line: site.line, resolution: site.resolution, method: site.method, evidence: site.evidence, code: numberedLines(contents[site.file], site.line - 2, site.line + 2) };
        tryAdd(packet.sections.callSites, item, { section: 'callSites', handle: site.from, file: site.file, line: site.line });
      }
      if (callers.truncated) omit({ section: 'callSites', target: id, more: callers.total - callers.items.length, expandWith: { tool: 'symbol_relations', args: { symbol: id, relation: 'callers' } } });
      if (callers.nameOnly.total) unknown(`${callers.nameOnly.total} unresolved call site(s) use the name "${index.symbols.get(id)?.name}"; they may or may not reach ${index.symbols.get(id)?.qualifiedName} (symbol_relations relation=callers lists them as name-only).`, 'name-only-callers');
    }
    // Resolved callees: signatures only.
    for (const id of symbolIds) {
      const callees = index.callees(id, { limit: 60 });
      const seen = new Set();
      for (const call of callees.items) {
        if (!call.to || seen.has(call.to)) continue;
        seen.add(call.to);
        const brief = index.brief(call.to);
        tryAdd(packet.sections.callees, { from: id, to: call.to, name: brief.qualifiedName, file: brief.file, lines: brief.lines, signature: brief.signature, callLine: call.line, consumption: call.consumption, resolution: call.resolution, ...(call.possibleTargets ? { possibleImplementations: call.possibleTargets.map(impl => index.brief(impl).qualifiedName) } : {}), evidence: call.evidence }, { section: 'callees', handle: call.to });
      }
      const unresolved = (callees.byResolution.unresolved ?? 0) + (callees.byResolution.ambiguous ?? 0);
      if (unresolved) unknown(`${index.symbols.get(id)?.qualifiedName}: ${unresolved} outgoing call(s) are unresolved or ambiguous (dynamic values, library types or untyped receivers).`, 'unresolved-callees');
    }
    // Type contracts: supertypes and implementations.
    for (const id of symbolIds) {
      const symbol = index.symbols.get(id);
      const typeId = ['class', 'interface', 'struct', 'trait'].includes(symbol?.kind) ? id : symbol?.container;
      for (const superEdge of typeId ? index.supertypesOf(typeId) : []) {
        if (!superEdge.to) continue;
        const brief = index.brief(superEdge.to);
        tryAdd(packet.sections.typeContracts, { of: typeId, relation: superEdge.kind, to: superEdge.to, name: brief.qualifiedName, file: brief.file, lines: brief.lines, signature: brief.signature, evidence: EVIDENCE.STATIC }, { section: 'typeContracts', handle: superEdge.to });
      }
      const impls = index.implementationsOf(id);
      for (const implId of impls.members.slice(0, 10)) {
        const brief = index.brief(implId);
        tryAdd(packet.sections.typeContracts, { of: id, relation: 'implemented-or-overridden-by', to: implId, name: brief.qualifiedName, file: brief.file, lines: brief.lines, signature: brief.signature, evidence: EVIDENCE.STATIC, resolution: RESOLUTION.POSSIBLE }, { section: 'typeContracts', handle: implId });
      }
    }
  }

  if (rank >= 2) {
    const targets = symbolIds.map(id => changedById.get(id) ?? { id }).concat(removed);
    const impact = await env.engine.impact(index, changeSet, targets, { maxDepth: 3, limit: 25 });
    const compactImpact = {
      totals: { impacted: impact.impacted.total, unchangedFiles: impact.unchangedFilesAffected.total, tests: impact.tests.total, entryPoints: impact.entryPoints.total, dangling: impact.danglingReferences.length },
      nearest: impact.impacted.items.slice(0, 25).map(item => ({ id: item.id, name: item.qualifiedName, file: item.file, depth: item.depth, resolution: item.resolution, reasons: item.reasons, changedInThisDiff: item.changedInThisDiff })),
      entryPoints: impact.entryPoints.items.slice(0, 10).map(item => ({ id: item.id, name: item.qualifiedName, file: item.file, kind: item.kind, detail: item.detail, depth: item.depth, evidence: item.evidence })),
      danglingReferences: impact.danglingReferences.slice(0, 10),
      truncated: impact.impacted.truncated
    };
    packet.sections.impact = compactImpact;
    if (size() > fillLimit) {
      compactImpact.nearest = compactImpact.nearest.slice(0, 8);
      compactImpact.entryPoints = compactImpact.entryPoints.slice(0, 3);
      omit({ section: 'impact', reason: 'budget', expandWith: { tool: 'change_impact', args: { symbols: symbolIds.slice(0, 20) } } });
      if (size() > fillLimit) { packet.sections.impact = { totals: compactImpact.totals }; packet.budget.truncated = true; }
    }
    for (const test of impact.tests.items.slice(0, 15)) {
      const testSymbols = (index.fileSymbols.get(test.file) ?? []).map(id => index.symbols.get(id));
      // Show the test lines that call one of the targets, when a direct call exists.
      const directSite = symbolIds.flatMap(id => index.callers(id, { limit: 200, includeNameOnly: false })?.items ?? []).find(site => site.file === test.file);
      tryAdd(packet.sections.tests, { file: test.file, depth: test.depth, resolution: test.resolution, reason: test.reason, testCount: testSymbols.filter(symbol => symbol.kind !== 'module').length,
        ...(directSite ? { directCall: { line: directSite.line, code: numberedLines(contents[test.file], directSite.line - 3, directSite.line + 3) } } : {}), evidence: test.reason === 'test-imports-changed-module' ? EVIDENCE.STATIC : EVIDENCE.STATIC }, { section: 'tests', file: test.file });
    }
    if (!impact.tests.total) packet.unknowns.push('No test file reaches the target through resolved calls or imports. Tests that exercise it dynamically (dependency injection, HTTP-level, reflection) are not traced.');
  }

  if (rank >= 3) {
    const analysis = await env.engine.taintAnalysis({ symbolIds });
    packet.dataFlowScope = analysis.scope;
    if (analysis.scope?.files !== 'all') packet.unknowns.push(`Source-to-effect analysis covered ${analysis.scope.files} file(s) around the target (${analysis.scope.basis})${analysis.scope.truncated ? ', truncated' : ''}; flows entering from outside that neighbourhood are not traced.`);
    const spans = ordered.map(symbol => ({ file: symbol.file, start: symbol.startLine, end: symbol.endLine }));
    const inSpan = evidence => evidence && spans.some(span => span.file === evidence.file && evidence.startLine >= span.start && evidence.startLine <= span.end);
    for (const finding of analysis.findings) {
      if (!(inSpan(finding.source) || inSpan(finding.sink) || finding.path.some(step => inSpan(step.evidence)))) continue;
      tryAdd(packet.sections.dataFlow, {
        findingId: finding.id, status: finding.status, statusDetail: finding.statusDetail, effect: finding.effect, summary: finding.summary,
        source: { file: finding.source.file, line: finding.source.startLine, excerpt: finding.source.excerpt },
        sink: { file: finding.sink.file, line: finding.sink.startLine, excerpt: finding.sink.excerpt },
        gates: finding.gates.map(gate => ({ file: gate.file, line: gate.startLine, excerpt: gate.excerpt })),
        evidence: EVIDENCE.HEURISTIC, expandWith: { tool: 'investigate_finding', args: { findingId: finding.id } }
      }, { section: 'dataFlow', findingId: finding.id });
    }
    const { effectSitesReachable } = await import('../investigate/concerns.mjs');
    for (const site of effectSitesReachable(index, symbolIds, { maxDepth: 2, limit: 20 })) {
      tryAdd(packet.sections.effects, site, { section: 'effects', file: site.file, line: site.line });
    }
  }

  if (withArchitecture) {
    const files = [...new Set(ordered.map(symbol => symbol.file))].slice(0, 5);
    packet.sections.architecture = files.map(file => ({
      file, package: index.packageOf(file), role: index.snapshot.entries.get(file)?.primary,
      imports: index.importsOf(file).slice(0, 25),
      importedBy: index.importersOf(file).slice(0, 25),
      symbols: (index.fileSymbols.get(file) ?? []).slice(1, 40).map(id => { const brief = index.brief(id); return { id, name: brief.qualifiedName, kind: brief.kind, lines: brief.lines, exported: brief.exported }; })
    }));
    if (size() > fillLimit) {
      for (const entry of packet.sections.architecture) { entry.imports = entry.imports.slice(0, 8); entry.importedBy = entry.importedBy.slice(0, 8); entry.symbols = entry.symbols.slice(0, 10); }
      packet.budget.truncated = true;
      if (size() > fillLimit) packet.sections.architecture = null;
    }
  }

  packet.unknowns.push(STATIC_ONLY);
  for (const key of Object.keys(packet.sections)) {
    const value = packet.sections[key];
    if (value === null || (Array.isArray(value) && value.length === 0)) delete packet.sections[key];
  }
  return fitToBudget(packet, budgetChars, notListed);
}

const STATIC_ONLY = 'Static analysis only: no code was executed. Dynamic dispatch through untyped values, reflection, dependency injection containers and configuration-driven wiring may add relationships not shown here.';
const NOT_LISTED_HINT = 'More items were omitted, unknown or dropped than are listed. Request fewer symbolIds, one file range (path+startLine+endLine), or a smaller review unit to see them.';
// Sections given up first when the packet is over budget (last = kept longest).
const SHRINK_ORDER = ['architecture', 'effects', 'dataFlow', 'tests', 'typeContracts', 'callees', 'callSites', 'impact', 'removed', 'source'];

/**
 * Enforce the budget as a hard limit on the final serialization (JSON.stringify(packet),
 * which is exactly the text an MCP client receives), including omissions, unknowns and
 * the budget fields themselves. Content is given up in a fixed order and every removal is
 * counted in `notListed`, so truncation is never silent.
 */
export function fitToBudget(packet, budgetChars, notListed = { omitted: {}, unknowns: {} }) {
  const count = (bucket, key, n = 1) => { bucket[key] = (bucket[key] ?? 0) + n; };
  const dropped = {};
  const sync = () => {
    const hasCounts = Object.keys(notListed.omitted).length || Object.keys(notListed.unknowns).length || Object.keys(dropped).length;
    if (hasCounts) packet.notListed = { omitted: notListed.omitted, unknowns: notListed.unknowns, ...(Object.keys(dropped).length ? { dropped } : {}), hint: NOT_LISTED_HINT };
    else delete packet.notListed;
    if (Object.keys(dropped).length || Object.keys(notListed.omitted).length) packet.budget.truncated = true;
    // usedChars is part of what it measures; two passes settle the digit count.
    for (let i = 0; i < 3; i++) packet.budget.usedChars = JSON.stringify(packet).length;
    return packet.budget.usedChars;
  };
  const over = () => sync() > budgetChars;
  if (!over()) return packet;
  // 1. Listed omissions down to 5, then listed unknowns down to the static-analysis caveat.
  while (packet.omitted.length > 5 && over()) count(notListed.omitted, packet.omitted.pop().section);
  while (packet.unknowns.length > 1 && over()) { packet.unknowns.splice(packet.unknowns.length - 2, 1); count(notListed.unknowns, 'trimmed'); }
  // 2. Section items, lowest priority first; each section keeps its first item until the last pass.
  for (const keepOne of [true, false]) {
    for (const key of SHRINK_ORDER) {
      const value = packet.sections?.[key];
      if (value == null) continue;
      if (!Array.isArray(value)) {
        if (!keepOne && over()) { delete packet.sections[key]; count(dropped, key); }
        continue;
      }
      while (value.length > (keepOne ? 1 : 0) && over()) { value.pop(); count(dropped, key); }
      if (!value.length) delete packet.sections[key];
    }
  }
  // 3. Remaining listed omissions, extra targets, then target details.
  while (packet.omitted.length && over()) count(notListed.omitted, packet.omitted.pop().section);
  while (packet.targets.length > 1 && over()) { packet.targets.pop(); count(dropped, 'targets'); }
  if (over()) packet.targets = packet.targets.map(item => ({ id: item.id, name: item.qualifiedName ?? item.name, file: item.file, lines: item.lines }));
  if (over()) { delete packet.evidenceClasses; count(dropped, 'evidenceClasses'); }
  if (over()) { delete packet.dataFlowScope; }
  if (over()) { packet.unknowns = ['Static analysis only; most of this packet did not fit the budget.']; }
  if (!over()) return packet;
  // 4. The budget cannot hold even the skeleton (only possible with very long ids or paths).
  const skeleton = { schema: packet.schema, snapshot: packet.snapshot, depth: packet.depth, status: 'budget-too-small', budget: { requestedChars: budgetChars, usedChars: 0, truncated: true }, targets: [], hint: 'Nothing but this notice fits; raise budgetChars or request fewer symbols.' };
  for (const item of packet.targets) {
    skeleton.targets.push(item.id);
    if (JSON.stringify(skeleton).length > budgetChars - 40) { skeleton.targets.pop(); break; }
  }
  for (let i = 0; i < 3; i++) skeleton.budget.usedChars = JSON.stringify(skeleton).length;
  return skeleton;
}

