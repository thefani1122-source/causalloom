#!/usr/bin/env node
/**
 * Retrieval benchmark from real history.
 *
 * Task: a reviewer is looking at one changed file of a commit (the "seed":
 * the non-test source file with the most changed lines). Which other existing
 * files did the same commit also change? Those files are a proxy for the
 * context a reviewer needs: code that had to change together with the seed.
 * The proxy is imperfect (co-change is not the same as relevance, and many
 * relevant files are never changed), so results are reported as what they are.
 *
 * Every method sees only the parent snapshot (commit^), never the commit, so
 * nothing the commit adds can leak into the candidates. Files added by the
 * commit are excluded from the ground truth because no method can retrieve
 * them from the parent.
 *
 * Methods:
 *   causalloom   relations of the changed symbols in the seed (callers, impact,
 *                tests, callees, hierarchy) and of the seed file (importers,
 *                imports), ranked by fixed weights chosen before evaluation.
 *   grep         files containing the changed symbols' names (word match),
 *                ranked by number of matches: what an agent does with rg.
 *   path         files with the same stem (foo.ts ↔ foo.spec.ts), then the same
 *                directory, then the parent directory.
 *   causalloom+grep  causalloom's list, then grep's list for the rest.
 */
import path from 'node:path';
import { Engine } from '../src/engine.mjs';
import { diffFiles, git, mean, median, oldSideRanges, peakRssMb, round } from './lib.mjs';

// Fixed before evaluation; not tuned on these commits.
const WEIGHTS = { directCaller: 3, nameImporter: 3, test: 2.5, callee: 2, hierarchy: 2, fileImporter: 1, fileImport: 1, transitive2: 1, transitive3: 0.5 };
const KS = [5, 10, 20];
const SUPPORTED = new Set(['typescript', 'javascript', 'python', 'rust']);

function seedSymbols(index, file, ranges) {
  const symbols = (index.fileSymbols.get(file) ?? []).map(id => index.symbols.get(id)).filter(symbol => symbol && symbol.kind !== 'module');
  const picked = new Set();
  for (const [start, end] of ranges) {
    let best = null;
    for (const symbol of symbols) {
      if (symbol.startLine > end || symbol.endLine < start) continue;
      if (!best || symbol.endLine - symbol.startLine < best.endLine - best.startLine) best = symbol;
    }
    if (best) picked.add(best.id);
  }
  return [...picked];
}

function rankCausalLoom(engine, index, seed, symbolIds) {
  const scores = new Map();
  const add = (file, weight) => { if (file && file !== seed) scores.set(file, (scores.get(file) ?? 0) + weight); };
  if (symbolIds.length) {
    const impact = engine.impact(index, null, symbolIds.map(id => ({ id })), { maxDepth: 3, maxNodes: 400, limit: 100_000 });
    return impact.then(result => {
      for (const item of result.impacted.items) {
        if (item.reasons.includes('imports-changed-name') || item.reasons.includes('re-exports-changed-name')) add(item.file, WEIGHTS.nameImporter);
        else if (item.reasons.some(reason => /implements|supertype|changed-type/.test(reason))) add(item.file, WEIGHTS.hierarchy);
        else if (item.depth === 1) add(item.file, WEIGHTS.directCaller);
        else if (item.depth === 2) add(item.file, WEIGHTS.transitive2);
        else add(item.file, WEIGHTS.transitive3);
      }
      for (const test of result.tests.items) add(test.file, WEIGHTS.test);
      for (const id of symbolIds) for (const callee of index.callees(id, { limit: 500 }).items) if (callee.to) add(index.symbols.get(callee.to)?.file, WEIGHTS.callee);
      return finish();
    });
  }
  return Promise.resolve(finish());
  function finish() {
    for (const importer of index.importersOf(seed)) add(importer.file, WEIGHTS.fileImporter);
    for (const item of index.importsOf(seed)) add(item.resolvedFile, WEIGHTS.fileImport);
    return [...scores].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([file]) => file);
  }
}

function rankGrep(snapshot, seed, names) {
  const words = [...new Set(names)].filter(name => name.length >= 3);
  if (!words.length) return [];
  const pattern = new RegExp(`\\b(?:${words.map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`, 'g');
  const counts = [];
  for (const [file, content] of Object.entries(snapshot.contents)) {
    if (file === seed) continue;
    const matches = content.match(pattern);
    if (matches) counts.push([file, matches.length]);
  }
  return counts.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([file]) => file);
}

const stemOf = file => path.basename(file).replace(/\.[^.]+$/, '').replace(/(?:[._-](?:spec|test|tests|e2e))$/i, '').replace(/^test_/, '').toLowerCase();

function rankPath(snapshot, seed) {
  const stem = stemOf(seed);
  const dir = path.posix.dirname(seed);
  const parent = path.posix.dirname(dir);
  const tier = file => stemOf(file) === stem ? 0 : path.posix.dirname(file) === dir ? 1 : path.posix.dirname(path.posix.dirname(file)) === parent || path.posix.dirname(file) === parent ? 2 : 3;
  return [...snapshot.entries.keys()].filter(file => file !== seed && tier(file) < 3).sort((a, b) => tier(a) - tier(b) || a.localeCompare(b));
}

function score(ranked, truth) {
  const result = { candidates: ranked.length };
  for (const k of KS) {
    const top = ranked.slice(0, k);
    const hits = top.filter(file => truth.has(file)).length;
    result[`recall@${k}`] = hits / truth.size;
    result[`precision@${k}`] = hits / k;
  }
  const first = ranked.findIndex(file => truth.has(file));
  result.reciprocalRank = first < 0 ? 0 : 1 / (first + 1);
  result.recallAll = ranked.filter(file => truth.has(file)).length / truth.size;
  return result;
}

export async function retrievalBenchmark(root, { commits = 40, maxFiles = 30, scanLimit = 600, log = () => {} } = {}) {
  const engine = new Engine(root, { maxRevisionIndexes: 1 });
  const startedAll = performance.now();
  const hashes = git(root, ['log', '--first-parent', '--no-merges', `-n${scanLimit}`, '--format=%H %P']).trim().split('\n').map(line => line.split(' ')).filter(parts => parts.length === 2);
  const cases = [];
  const skipped = { noParentInHistory: 0, tooLarge: 0, noSeed: 0, noTruth: 0, noCodeTruth: 0 };
  for (const [hash, parent] of hashes) {
    if (cases.length >= commits) break;
    let files;
    try { files = diffFiles(root, parent, hash); } catch { skipped.noParentInHistory++; continue; }
    if (files.length > maxFiles) { skipped.tooLarge++; continue; }
    if (files.length < 2) { skipped.noTruth++; continue; }
    const index = await engine.indexAtRevision(parent);
    const snapshot = index.snapshot;
    const existing = files.filter(file => file.status !== 'A' && snapshot.entries.has(file.oldPath));
    const seedCandidates = existing.filter(file => {
      const entry = snapshot.entries.get(file.oldPath);
      return entry && entry.primary === 'source' && SUPPORTED.has(entry.language) && index.facts.has(file.oldPath);
    }).sort((a, b) => (b.added + b.deleted) - (a.added + a.deleted) || a.oldPath.localeCompare(b.oldPath));
    if (!seedCandidates.length) { skipped.noSeed++; continue; }
    const seedFile = seedCandidates[0];
    const seed = seedFile.oldPath;
    const allTruth = new Set(existing.map(file => file.oldPath).filter(file => file !== seed));
    const isCode = file => { const entry = snapshot.entries.get(file); return entry && SUPPORTED.has(entry.language) && ['source', 'test'].includes(entry.primary); };
    const truth = new Set([...allTruth].filter(isCode));
    if (!truth.size) { skipped[allTruth.size ? 'noCodeTruth' : 'noTruth']++; continue; }
    const ranges = oldSideRanges(root, parent, hash, seedFile.oldPath, seedFile.path);
    const symbolIds = seedSymbols(index, seed, ranges);
    const names = symbolIds.map(id => index.symbols.get(id).name);
    const started = performance.now();
    const causalloom = await rankCausalLoom(engine, index, seed, symbolIds);
    const causalloomMs = performance.now() - started;
    const grep = rankGrep(snapshot, seed, names.length ? names : [stemOf(seed)]);
    const pathRanked = rankPath(snapshot, seed);
    const combined = [...causalloom, ...grep.filter(file => !causalloom.includes(file))];
    const record = {
      commit: hash.slice(0, 12), seed, language: snapshot.entries.get(seed).language, changedSymbols: names.length, truth: truth.size, allTruth: allTruth.size,
      addedFilesExcluded: files.filter(file => file.status === 'A').length,
      causalloomMs: Math.round(causalloomMs),
      methods: { causalloom: score(causalloom, truth), grep: score(grep, truth), path: score(pathRanked, truth), 'causalloom+grep': score(combined, truth) },
      methodsAllFiles: { causalloom: score(causalloom, allTruth), grep: score(grep, allTruth), path: score(pathRanked, allTruth), 'causalloom+grep': score(combined, allTruth) }
    };
    cases.push(record);
    log(`${record.commit} ${seed} truth=${truth.size}/${allTruth.size} cl@10=${round(record.methods.causalloom['recall@10'], 2)} grep@10=${round(record.methods.grep['recall@10'], 2)} path@10=${round(record.methods.path['recall@10'], 2)} (${record.causalloomMs} ms)`);
  }
  const methods = ['causalloom', 'grep', 'path', 'causalloom+grep'];
  const summarize = key => Object.fromEntries(methods.map(method => {
    const rows = cases.map(item => item[key][method]);
    return [method, {
      ...Object.fromEntries(KS.flatMap(k => [[`recall@${k}`, round(mean(rows.map(row => row[`recall@${k}`])))], [`precision@${k}`, round(mean(rows.map(row => row[`precision@${k}`])))]])),
      mrr: round(mean(rows.map(row => row.reciprocalRank))),
      recallAll: round(mean(rows.map(row => row.recallAll))),
      medianCandidates: median(rows.map(row => row.candidates)),
      casesWithAnyHitInTop10: rows.filter(row => row['recall@10'] > 0).length
    }];
  }));
  const summary = { codeFiles: summarize('methods'), allFiles: summarize('methodsAllFiles') };
  return {
    schema: 'causalloom.bench.retrieval.v1', repository: path.basename(root), head: git(root, ['rev-parse', 'HEAD']).trim(),
    cases: cases.length, skipped, weights: WEIGHTS, elapsedMs: Math.round(performance.now() - startedAll), peakRssMb: peakRssMb(),
    summary, medianCausalLoomMs: median(cases.map(item => item.causalloomMs)),
    caveats: [
      'Ground truth is co-change within one commit, a proxy for needed context; files that are relevant but unchanged count as misses for every method.',
      'summary.codeFiles counts only co-changed source/test files in supported languages (primary); summary.allFiles also counts manifests, lock files, CI config and docs, which no code relation can retrieve. Commits whose only co-changes are non-code files are skipped (skipped.noCodeTruth).',
      'Commits are the most recent first-parent, non-merge commits with 2 to maxFiles changed files and a supported-language seed.',
      'causalloom ranking weights were fixed before running and not tuned on these commits.'
    ],
    details: cases
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [root, commits = '40'] = process.argv.slice(2);
  const result = await retrievalBenchmark(path.resolve(root), { commits: Number(commits), log: line => process.stderr.write(`${line}\n`) });
  console.log(JSON.stringify(result, null, 2));
}
