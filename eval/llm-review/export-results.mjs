#!/usr/bin/env node
/**
 * Turns a harness output directory (one JSON file per run, with the agent's full stdout) into
 * the files that are committed: runs.json and summary.json.
 *
 * - The tool trace is recomputed from the stored stdout with the current `toolTrace`, so a
 *   change to the utilization rule can be applied to runs that already happened.
 * - Transcripts (stdout, prompt, stderr) are not exported: they are large and name the model.
 *   `agent.models` becomes a count. Keep the raw directory if the transcripts are needed.
 *
 * usage: node eval/llm-review/export-results.mjs <harness-out-dir> <export-dir> [--label text]
 */
import { readdir, readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { REVIEW_CASES } from './cases.mjs';
import { toolTrace, changedFilesOf, summarizeRuns } from './harness.mjs';

const [from, to, ...rest] = process.argv.slice(2);
if (!from || !to) { console.error('usage: export-results.mjs <harness-out-dir> <export-dir> [--label text]'); process.exit(2); }
const label = rest[0] === '--label' ? rest[1] : null;

const files = (await readdir(from)).filter(name => /\.\d+\.json$/.test(name)).sort();
const runs = [];
for (const name of files) {
  const run = JSON.parse(await readFile(path.join(from, name), 'utf8'));
  const testCase = REVIEW_CASES.find(item => item.id === run.case);
  if (!testCase) throw new Error(`${name}: unknown case ${run.case}`);
  run.toolTrace = toolTrace(run.stdout ?? '', run.findings ?? [], { changedFiles: changedFilesOf(testCase) });
  delete run.stdout; delete run.prompt; delete run.stderrTail;
  if (run.agent && Array.isArray(run.agent.models)) run.agent.models = run.agent.models.length;
  runs.push(run);
}
const conditions = [...new Set(runs.map(run => run.condition))];
const caseIds = new Set(runs.map(run => run.case));
const cases = REVIEW_CASES.filter(item => caseIds.has(item.id));
const original = JSON.parse(await readFile(path.join(from, 'summary.json'), 'utf8').catch(() => '{}'));
const summary = {
  schema: original.schema ?? 'causalloom.llm-review-eval.v1',
  label: label ?? original.label ?? null,
  conditions, cases: cases.map(item => item.id), repeat: original.repeat ?? null,
  scoring: original.scoring ?? null,
  exportedWith: 'eval/llm-review/export-results.mjs (tool trace recomputed from transcripts; transcripts and model names not exported)',
  ...summarizeRuns(runs, conditions, cases)
};
await mkdir(to, { recursive: true });
await writeFile(path.join(to, 'runs.json'), JSON.stringify(runs, null, 1));
await writeFile(path.join(to, 'summary.json'), JSON.stringify(summary, null, 2));
console.log(`${runs.length} runs, conditions ${conditions.join(',')}, ${cases.length} cases → ${to}`);
