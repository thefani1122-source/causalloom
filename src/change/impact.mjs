/**
 * Change impact: what a set of changed symbols can affect, including code
 * that was not modified.
 *
 * Every impacted item records how it was reached (call chain, dispatch,
 * import of the changed name, type hierarchy, name-only match) and the
 * weakest resolution along the way. Traversals are bounded by depth and
 * node count, and truncation is reported.
 */
import { EVIDENCE, RESOLUTION } from '../languages/contract.mjs';

const ENTRY_DECORATORS = /^(?:Get|Post|Put|Patch|Delete|Options|Head|All|Controller|MessagePattern|EventPattern|GrpcMethod|SubscribeMessage|Resolver|Query|Mutation|Subscription|Cron|Interval|Timeout|OnEvent|Process|Processor|app\.(?:route|get|post|put|delete|patch)|bp\.route|router\.\w+|route|task|shared_task|receiver|tokio::main|actix_web::main|get|post|put|delete)$/;

/** Heuristic entry-point recognition (framework decorators, main functions, exported package API). */
export function entryPointReason(index, symbolId, publicFiles) {
  const symbol = index.symbols.get(symbolId);
  if (!symbol) return null;
  const decorators = (symbol.decorators ?? []).map(decorator => decorator.name.replace(/^@/, ''));
  const routeDecorator = decorators.find(name => ENTRY_DECORATORS.test(name));
  if (routeDecorator) return { kind: 'framework-handler', detail: `decorated with ${routeDecorator}`, evidence: EVIDENCE.HEURISTIC };
  const container = symbol.container ? index.symbols.get(symbol.container) : null;
  const containerRoute = (container?.decorators ?? []).find(decorator => /^(?:Controller|Resolver|WebSocketGateway|Processor)$/.test(decorator.name));
  if (containerRoute && symbol.kind === 'method' && symbol.visibility !== 'private') return { kind: 'framework-handler', detail: `public method of @${containerRoute.name} class`, evidence: EVIDENCE.HEURISTIC };
  if (symbol.name === 'main' && ['function'].includes(symbol.kind)) return { kind: 'program-main', detail: 'main function', evidence: EVIDENCE.HEURISTIC };
  if (symbol.exported === true && publicFiles?.has(symbol.file)) return { kind: 'package-public-api', detail: 'exported from a package entry (re-export closure)', evidence: EVIDENCE.STATIC };
  return null;
}

/**
 * @param {CodeIndex} index head index
 * @param {object[]} targets changed-symbol records from analyzeChange (or { id } for an existing symbol)
 */
export function computeImpact(index, targets, { maxDepth = 3, maxNodes = 400, changedFiles = new Set(), publicFiles = new Set(), limit = 60 } = {}) {
  const perTarget = [];
  const impacted = new Map(); // symbolId -> { depth, resolution, via, reasons:Set, targets:Set }
  const tests = new Map();
  const entryPoints = new Map();
  const danglingReferences = [];
  let truncated = false;

  const note = (id, info, targetId) => {
    const existing = impacted.get(id);
    if (!existing || info.depth < existing.depth || (info.depth === existing.depth && existing.resolution !== RESOLUTION.RESOLVED && info.resolution === RESOLUTION.RESOLVED)) {
      impacted.set(id, { ...info, reasons: new Set([...(existing?.reasons ?? []), info.reason]), targets: new Set([...(existing?.targets ?? []), targetId]) });
    } else {
      existing.reasons.add(info.reason);
      existing.targets.add(targetId);
    }
  };

  for (const target of targets) {
    const targetId = target.status === 'removed' ? target.id : (target.id ?? target);
    const symbol = index.symbols.get(targetId);
    const record = { target: targetId, name: target.qualifiedName ?? symbol?.qualifiedName, status: target.status ?? 'existing', directCallers: 0, possibleCallers: 0, transitive: 0, importersOfName: 0, implementations: 0, supertypeContracts: 0, tests: 0 };

    if (target.status === 'removed' || target.status === 'moved-away') {
      // The symbol no longer exists in head: anything still naming it is a dangling reference.
      const oldFile = target.file;
      for (const importer of index.importers.get(oldFile) ?? []) {
        if ((importer.names ?? []).some(name => name.imported === target.name)) {
          danglingReferences.push({ removed: targetId, name: target.name, file: importer.file, line: importer.line, kind: 'named-import-of-removed-symbol', evidence: EVIDENCE.STATIC });
        }
      }
      const sameName = index.unresolvedByMember.get(target.name) ?? [];
      for (const ref of sameName.slice(0, 20)) {
        const call = index.call(ref);
        danglingReferences.push({ removed: targetId, name: target.name, file: ref.file, line: call.line, callee: call.name, kind: 'unresolved-call-with-same-name', evidence: EVIDENCE.HEURISTIC });
      }
      record.danglingReferences = danglingReferences.filter(item => item.removed === targetId).length;
      perTarget.push(record);
      continue;
    }
    if (!symbol) { perTarget.push({ ...record, missing: true }); continue; }

    const { nodes, truncated: walkTruncated } = index.transitiveCallers([targetId], { maxDepth, maxNodes });
    truncated ||= walkTruncated;
    for (const [id, info] of nodes) {
      if (id === targetId) continue;
      if (info.depth === 1) { if (info.resolution === RESOLUTION.RESOLVED) record.directCallers++; else record.possibleCallers++; }
      record.transitive++;
      note(id, { depth: info.depth, resolution: info.resolution, via: info.via, reason: info.depth === 1 ? 'calls-changed-symbol' : 'transitively-calls-changed-symbol' }, targetId);
    }
    // Importers of the changed name (type usage, re-exports, value references that are not calls).
    for (const importer of index.importers.get(symbol.file) ?? []) {
      const containerName = symbol.container ? index.symbols.get(symbol.container)?.name : null;
      if ((importer.names ?? []).some(name => name.imported === symbol.name || (containerName && name.imported === containerName) || name.imported === '*')) {
        record.importersOfName++;
        const moduleId = index.fileSymbols.get(importer.file)?.[0];
        if (moduleId) note(moduleId, { depth: 1, resolution: RESOLUTION.RESOLVED, via: targetId, reason: importer.kind === 're-export' ? 're-exports-changed-name' : 'imports-changed-name' }, targetId);
      }
    }
    // Implementations of a changed interface/abstract member, and contracts a changed override must honor.
    const impls = index.implementationsOf(targetId);
    for (const id of impls.members) { record.implementations++; note(id, { depth: 1, resolution: RESOLUTION.POSSIBLE, via: targetId, reason: 'implements-or-overrides-changed-member' }, targetId); }
    // Subtypes of a changed class/interface (edges carry the relationship kind: extends/implements).
    for (const edge of index.subtypes.get(targetId) ?? []) {
      if (!index.symbols.has(edge.from)) continue;
      record.implementations++;
      note(edge.from, { depth: 1, resolution: edge.resolution ?? RESOLUTION.RESOLVED, via: targetId, reason: `${edge.kind}-changed-type` }, targetId);
    }
    for (const [superMember, subs] of [...index.implementations, ...index.overrides]) {
      if (subs.includes(targetId)) { record.supertypeContracts++; note(superMember, { depth: 1, resolution: RESOLUTION.RESOLVED, via: targetId, reason: 'supertype-member-contract' }, targetId); }
    }
    perTarget.push(record);
  }

  // Tests and entry points among everything reached.
  const targetIds = new Set(targets.map(target => target.id ?? target));
  for (const [id, info] of impacted) {
    const symbol = index.symbols.get(id);
    if (!symbol) continue;
    if (symbol.role === 'test') {
      const key = symbol.file;
      const existing = tests.get(key);
      if (!existing || info.depth < existing.depth) tests.set(key, { file: symbol.file, depth: info.depth, resolution: info.resolution, via: symbol.qualifiedName, reason: [...info.reasons][0] });
      continue;
    }
    const entry = entryPointReason(index, id, publicFiles);
    if (entry) entryPoints.set(id, { ...index.brief(id), ...entry, depth: info.depth, resolution: info.resolution });
  }
  for (const id of targetIds) {
    const entry = entryPointReason(index, id, publicFiles);
    if (entry) entryPoints.set(id, { ...index.brief(id), ...entry, depth: 0, resolution: RESOLUTION.RESOLVED });
  }
  // Test files that import a changed file directly, even without a resolved call chain.
  for (const target of targets) {
    const symbol = index.symbols.get(target.id ?? target);
    if (!symbol) continue;
    for (const importer of index.importers.get(symbol.file) ?? []) {
      const entry = index.snapshot.entries.get(importer.file);
      if (entry?.primary === 'test' && !tests.has(importer.file)) tests.set(importer.file, { file: importer.file, depth: 1, resolution: RESOLUTION.RESOLVED, via: null, reason: 'test-imports-changed-module' });
    }
  }
  for (const record of perTarget) {
    const reached = new Set();
    for (const [id, info] of impacted) if (info.targets.has(record.target) && index.symbols.get(id)?.role === 'test') reached.add(index.symbols.get(id).file);
    record.tests = reached.size;
  }

  const items = [...impacted].map(([id, info]) => ({
    ...index.brief(id), depth: info.depth, resolution: info.resolution, reasons: [...info.reasons],
    via: info.via, changedInThisDiff: changedFiles.has(index.symbols.get(id)?.file)
  }));
  items.sort((a, b) => Number(a.changedInThisDiff) - Number(b.changedInThisDiff) || a.depth - b.depth || (a.resolution === RESOLUTION.RESOLVED ? 0 : 1) - (b.resolution === RESOLUTION.RESOLVED ? 0 : 1) || a.file.localeCompare(b.file));
  const unchangedFiles = [...new Set(items.filter(item => !item.changedInThisDiff && item.role !== 'test').map(item => item.file))];
  // Per-target records are bounded like everything else; when there are more than `limit`,
  // the ones with the widest reach are listed and the rest are counted.
  const reach = record => record.directCallers + record.possibleCallers + record.transitive + record.importersOfName + record.implementations + record.supertypeContracts + record.tests;
  const listedTargets = perTarget.length > limit ? [...perTarget].sort((a, b) => reach(b) - reach(a)).slice(0, limit) : perTarget;
  return {
    targets: listedTargets,
    targetsSummary: { total: perTarget.length, listed: listedTargets.length, withoutUnchangedImpact: perTarget.filter(record => reach(record) === 0).length, ...(listedTargets.length < perTarget.length ? { hint: 'Targets with the widest reach are listed. Pass unit or symbolIds for the others.' } : {}) },
    impacted: { total: items.length, items: items.slice(0, limit), truncated: items.length > limit || truncated },
    unchangedFilesAffected: { total: unchangedFiles.length, files: unchangedFiles.slice(0, 50) },
    tests: { total: tests.size, items: [...tests.values()].sort((a, b) => a.depth - b.depth || a.file.localeCompare(b.file)).slice(0, 40) },
    entryPoints: { total: entryPoints.size, items: [...entryPoints.values()].slice(0, 30) },
    danglingReferences: danglingReferences.slice(0, 40),
    bounds: { maxDepth, maxNodes, traversalTruncated: truncated },
    interpretation: 'Impact is derived from resolved calls, dispatch through type hierarchy, and imports of the changed names. "possible" entries depend on runtime dispatch. Unresolved dynamic calls are not followed, so impact can be incomplete; absence from this list is not evidence of no effect.'
  };
}
