#!/usr/bin/env node
/**
 * Performance benchmark on one repository. Works on a temporary local clone
 * (`git clone --local`), so the source repository is never modified, and on a
 * fresh cache directory, so "cold" really is cold.
 *
 * Measures: cold index, unchanged refresh, a new engine reading the disk cache,
 * incremental refresh after (a) a leaf-file edit, (b) a body edit in the most
 * imported file, (c) an exported-surface edit in that file; change analysis,
 * impact and a context packet over real revision ranges of increasing size;
 * response sizes of the agent tools for the largest range; peak RSS.
 */
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Engine } from '../src/engine.mjs';
import { IntelTools, validateIntelArgs } from '../src/mcp/intel-tools.mjs';
import { git, peakRssMb, rssMb } from './lib.mjs';

const time = async fn => { const started = performance.now(); const value = await fn(); return [value, Math.round(performance.now() - started)]; };
const buildStats = index => ({ files: index.stats.files, extracted: index.stats.extracted, fromMemory: index.stats.fromMemory, fromCache: index.stats.fromCache, unsupported: index.stats.unsupported });

export async function perfBenchmark(source, { ranges = [1, 10, 50, 200], log = () => {} } = {}) {
  const work = await mkdtemp(path.join(os.tmpdir(), 'causalloom-bench-'));
  const clone = path.join(work, 'repo');
  const cacheDir = path.join(work, 'cache');
  git(work, ['clone', '-q', '--local', source, clone]);
  const result = { schema: 'causalloom.bench.perf.v1', repository: path.basename(source), head: git(clone, ['rev-parse', 'HEAD']).trim(), node: process.version, cpu: os.cpus()[0]?.model, cpus: os.cpus().length };
  try {
    let engine = new Engine(clone, { cacheDir });
    const [cold, coldMs] = await time(() => engine.refresh());
    const summary = cold.summary();
    result.repositoryStats = { filesListed: cold.snapshot.entries.size, filesIndexed: cold.facts.size, symbols: cold.symbols.size, calls: summary.calls, imports: summary.imports, typeHierarchyEdges: summary.typeHierarchyEdges, byLanguage: Object.fromEntries(Object.entries(cold.snapshot.entries.values().reduce((acc, entry) => { if (entry.language) acc[entry.language] = (acc[entry.language] ?? 0) + 1; return acc; }, {}))) };
    result.index = { coldMs, cold: buildStats(cold), timings: cold.stats.timings, rssAfterColdMb: rssMb() };
    log(`cold index ${coldMs} ms (${cold.facts.size} files)`);
    const [, unchangedMs] = await time(() => engine.refresh());
    result.index.unchangedRefreshMs = unchangedMs;
    const fromDisk = new Engine(clone, { cacheDir });
    const [diskIndex, diskMs] = await time(() => fromDisk.refresh());
    result.index.newEngineFromDiskCacheMs = diskMs;
    result.index.fromDisk = buildStats(diskIndex);
    log(`unchanged ${unchangedMs} ms, from disk ${diskMs} ms`);

    // Change analysis over real revision ranges (committed head, so later edits do not interfere).
    const commits = Number(git(clone, ['rev-list', '--count', '--first-parent', 'HEAD']).trim());
    result.changes = [];
    const tools = new IntelTools(engine);
    for (const n of ranges) {
      if (n >= commits) continue;
      const base = git(clone, ['rev-parse', `HEAD~${n}`]).trim();
      const [{ changeSet, index }, changeMs] = await time(() => engine.changeSet({ base, head: 'HEAD', useMergeBase: false }));
      const targets = changeSet.symbols.filter(symbol => symbol.role !== 'test' && !['added', 'formatting-only'].includes(symbol.status));
      const [impact, impactMs] = await time(() => engine.impact(index, changeSet, targets, { maxDepth: 3, limit: 60 }));
      const largestUnit = [...changeSet.units].sort((a, b) => b.symbols.length - a.symbols.length)[0];
      const sizes = {};
      const [analyze, analyzeToolMs] = await time(() => tools.call('analyze_change', validateIntelArgs('analyze_change', { base, head: 'HEAD', useMergeBase: false })));
      sizes.analyze_change = JSON.stringify(analyze).length;
      const [list] = await time(() => tools.call('list_changes', validateIntelArgs('list_changes', { changeSetId: analyze.changeSetId })));
      sizes.list_changes_page = JSON.stringify(list).length;
      const [impactTool, impactToolMs] = await time(() => tools.call('change_impact', validateIntelArgs('change_impact', { changeSetId: analyze.changeSetId })));
      sizes.change_impact = JSON.stringify(impactTool).length;
      let packetMs = null;
      if (largestUnit) {
        const [packet, ms] = await time(() => tools.call('get_context', validateIntelArgs('get_context', { changeSetId: analyze.changeSetId, unit: largestUnit.id, depth: 'impact' })));
        packetMs = ms;
        sizes.get_context_unit_impact = JSON.stringify(packet).length;
      }
      const [coverage] = await time(() => tools.call('review_coverage', validateIntelArgs('review_coverage', { changeSetId: analyze.changeSetId })));
      sizes.review_coverage = JSON.stringify(coverage).length;
      const record = {
        range: `HEAD~${n}..HEAD`, files: changeSet.files.length, linesChanged: changeSet.files.reduce((sum, file) => sum + file.linesAdded + file.linesDeleted, 0),
        changedSymbols: changeSet.symbols.length, units: changeSet.units.length, impactTargets: targets.length,
        impacted: impact.impacted.total, unchangedFilesAffected: impact.unchangedFilesAffected.total, testsReached: impact.tests.total, traversalTruncated: impact.bounds.traversalTruncated,
        changeSetMs: changeMs, impactMs, analyzeChangeToolMs: analyzeToolMs, changeImpactToolMs: impactToolMs, contextPacketMs: packetMs, responseChars: sizes
      };
      result.changes.push(record);
      log(`${record.range}: ${record.files} files, ${record.changedSymbols} symbols, change ${changeMs} ms, impact ${impactMs} ms`);
    }

    // Incremental edits in the working tree of the clone.
    const index = engine.index;
    const sourceFiles = [...index.facts.keys()].filter(file => index.snapshot.entries.get(file)?.primary === 'source');
    const importerCount = file => (index.importers.get(file) ?? []).length;
    const hub = [...sourceFiles].sort((a, b) => importerCount(b) - importerCount(a) || a.localeCompare(b))[0];
    const leaf = sourceFiles.filter(file => importerCount(file) === 0).sort()[0] ?? sourceFiles[0];
    const commentFor = file => /\.(?:py)$/.test(file) ? '\n# causalloom bench edit\n' : '\n// causalloom bench edit\n';
    result.incremental = [];
    const edit = async (label, file, text) => {
      await appendFile(path.join(clone, file), text);
      const [next, ms] = await time(() => engine.refresh());
      result.incremental.push({ edit: label, file, importers: importerCount(file), ms, ...buildStats(next) });
      log(`${label} ${file}: ${ms} ms, extracted ${next.stats.extracted}`);
    };
    await edit('comment in leaf file', leaf, commentFor(leaf));
    await edit('comment in most-imported file', hub, commentFor(hub));
    const language = index.snapshot.entries.get(hub)?.language;
    const exportLine = language === 'python' ? '\ndef causalloom_bench_added():\n    return 1\n' : language === 'rust' ? '\npub fn causalloom_bench_added() -> u32 { 1 }\n' : '\nexport const causalloomBenchAdded = 1;\n';
    await edit('new export in most-imported file', hub, exportLine);
    result.peakRssMb = peakRssMb();
    return result;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [source, rangesArg] = process.argv.slice(2);
  const ranges = rangesArg ? rangesArg.split(',').map(Number) : undefined;
  const result = await perfBenchmark(path.resolve(source), { ...(ranges ? { ranges } : {}), log: line => process.stderr.write(`${line}\n`) });
  console.log(JSON.stringify(result, null, 2));
}
