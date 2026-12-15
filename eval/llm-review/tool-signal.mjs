#!/usr/bin/env node
/**
 * Tool-only signal on the review cases (no language model).
 *
 * For each case, runs what an agent in condition B would most likely call
 * first: analyze_change, change_impact over the changed symbols, and every
 * investigation concern over the changed symbols. It then checks whether any
 * located item in those outputs (a call site, an evidence item with file and
 * line) points at each seeded defect, and how much it says overall.
 *
 * This measures whether the evidence needed to find a defect is surfaced and
 * at what volume, not whether a reviewer would act on it. Items are counted per
 * concern so that "surfaced somewhere among 200 items" is distinguishable from
 * "the only item".
 */
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp } from 'node:fs/promises';
import { Engine } from '../../src/engine.mjs';
import { IntelTools, validateIntelArgs } from '../../src/mcp/intel-tools.mjs';
import { CONCERNS } from '../../src/investigate/concerns.mjs';
import { REVIEW_CASES } from './cases.mjs';
import { materializeCase } from './harness.mjs';

const TOLERANCE = 3;
// Near the defect's primary span or one of its accepted alternative locations (e.g. the root cause in another file).
const near = (item, defect) => Number.isFinite(item.line) && [defect, ...(defect.alsoAtSpans ?? [])].some(span => item.file === span.file && item.line >= span.startLine - TOLERANCE && item.line <= span.endLine + TOLERANCE);
const nearPrimary = (item, defect) => item.file === defect.file && Number.isFinite(item.line) && item.line >= defect.startLine - TOLERANCE && item.line <= defect.endLine + TOLERANCE;

export async function toolSignal({ cases = REVIEW_CASES } = {}) {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'tool-signal-'));
  const results = [];
  try {
    for (const testCase of cases) {
      const { root, defects } = await materializeCase(testCase, scratch);
      const tools = new IntelTools(new Engine(root, { cacheDir: false }));
      const call = (name, args) => tools.call(name, validateIntelArgs(name, args));
      const change = await call('analyze_change', { base: 'main', head: 'HEAD' });
      const located = []; // { source, file, line, claim }
      const impact = await call('change_impact', { changeSetId: change.changeSetId });
      const symbols = (await call('list_changes', { changeSetId: change.changeSetId, includeTests: false, limit: 200 })).items.filter(item => item.status !== 'formatting-only' && item.kind !== 'module');
      for (const symbol of symbols.filter(item => item.status !== 'added' && item.status !== 'removed')) {
        const callers = await call('symbol_relations', { changeSetId: change.changeSetId, symbolId: symbol.id, relation: 'callers' });
        for (const site of callers.items ?? []) located.push({ source: 'symbol_relations:callers', file: site.file, line: site.line, claim: `calls ${symbol.name}` });
      }
      for (const item of impact.danglingReferences ?? []) located.push({ source: 'change_impact:dangling', file: item.file, line: item.line, claim: item.kind });
      const perConcern = {};
      for (const concern of CONCERNS) {
        const result = await call('investigate', { changeSetId: change.changeSetId, concern, symbolIds: symbols.map(item => item.id).slice(0, 20) });
        perConcern[concern] = result.evidence.length;
        for (const item of result.evidence) if (item.file && item.line) located.push({ source: `investigate:${concern}`, file: item.file, line: item.line, claim: item.claim });
      }
      results.push({
        case: testCase.id,
        kinds: testCase.kinds ?? [],
        changedSymbols: symbols.length,
        evidenceItems: perConcern, locatedItems: located.length,
        defects: defects.map(defect => {
          const hits = located.filter(item => near(item, defect));
          return { id: defect.id, category: defect.category, surfaced: hits.length > 0, atPrimaryLocation: hits.some(hit => nearPrimary(hit, defect)), by: [...new Set(hits.map(hit => hit.source))], claims: [...new Set(hits.map(hit => hit.claim))].slice(0, 6) };
        })
      });
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  const all = results.flatMap(item => item.defects);
  const seeded = results.filter(item => item.kinds.includes('written-with-detectors')).flatMap(item => item.defects);
  const later = results.filter(item => !item.kinds.includes('written-with-detectors')).flatMap(item => item.defects);
  return {
    schema: 'causalloom.tool-signal.v2', tolerance: TOLERANCE, defects: all.length, surfaced: all.filter(item => item.surfaced).length,
    // The first cases were written alongside the detectors; the later ones were not, and no detector was changed for them.
    writtenWithDetectors: { defects: seeded.length, surfaced: seeded.filter(item => item.surfaced).length },
    writtenAfterDetectors: { defects: later.length, surfaced: later.filter(item => item.surfaced).length },
    results
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  console.log(JSON.stringify(await toolSignal(), null, 2));
}
