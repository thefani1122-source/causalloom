#!/usr/bin/env node
/**
 * Human adjudication for LLM review runs.
 *
 *   node eval/llm-review/adjudicate.mjs worksheet <results-dir> [--all] > worksheet.json
 *     Lists every finding whose automatic decision needs a human (a partial mechanism
 *     match), with the candidate defect, the concept groups hit and missed, and the
 *     defect's description. --all also lists automatic false positives, so a reviewer
 *     can mark real problems the ground truth lacks as `valid-unseeded`.
 *     Fill in each entry's `verdict` (match | no-match | valid-unseeded), `defect` for a
 *     match, `by` and `note`. Entries left with verdict null are ignored.
 *
 *   node eval/llm-review/adjudicate.mjs rescore <results-dir> <worksheet.json>
 *     Re-scores the stored findings of every run with the human decisions and prints the
 *     summary with strict, lenient and adjudicated scores side by side. Stored run files
 *     are not modified.
 *
 * Decisions are keyed by finding fingerprint (case, file, line, title), so the same
 * finding repeated across attempts or conditions needs one decision.
 */
import { readdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { REVIEW_CASES } from './cases.mjs';
import { materializeCase, readFindings, summarizeRuns } from './harness.mjs';
import { loadAdjudications, scoreFindings } from './score.mjs';

async function loadRuns(dir) {
  const files = (await readdir(dir)).filter(name => name.endsWith('.json') && name !== 'summary.json');
  return Promise.all(files.map(async name => JSON.parse(await readFile(path.join(dir, name), 'utf8'))));
}

async function materializedDefects() {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'adjudicate-'));
  try {
    const byCase = {};
    for (const testCase of REVIEW_CASES) byCase[testCase.id] = (await materializeCase(testCase, scratch)).defects;
    return byCase;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function worksheet(dir, { all = false } = {}) {
  const runs = await loadRuns(dir);
  const descriptions = Object.fromEntries(REVIEW_CASES.flatMap(item => item.defects.map(defect => [defect.id, defect.description])));
  const entries = new Map();
  for (const run of runs) {
    if (!run.score) continue;
    run.score.decisions.forEach((decision, index) => {
      if (decision.automatic === 'true-positive' || (decision.automatic === 'false-positive' && !all)) return;
      const finding = run.findings[index];
      const entry = entries.get(decision.fingerprint) ?? {
        fingerprint: decision.fingerprint, case: run.case, file: decision.file, line: decision.line, title: finding.title ?? null, explanation: finding.explanation ?? null,
        automatic: decision.automatic, candidateDefect: decision.defect, candidateDescription: decision.defect ? descriptions[decision.defect] : null,
        conceptsHit: decision.conceptsHit ?? null, conceptsMissing: decision.conceptsMissing ?? null, reason: decision.reason ?? null,
        seenIn: [], verdict: null, defect: null, by: null, note: null
      };
      entry.seenIn.push(`${run.condition}#${run.attempt}`);
      entries.set(decision.fingerprint, entry);
    });
  }
  return { schema: 'causalloom.adjudication-worksheet.v1', resultsDir: dir, verdicts: 'match | no-match | valid-unseeded', entries: [...entries.values()].sort((a, b) => a.case.localeCompare(b.case) || a.file.localeCompare(b.file) || a.line - b.line) };
}

export async function rescore(dir, decisions) {
  const adjudications = loadAdjudications(decisions.filter(entry => entry.verdict));
  const runs = await loadRuns(dir);
  const defects = await materializedDefects();
  // Findings are re-extracted from the stored transcript when the original extraction failed (a parser fix must not need a re-run).
  const rescored = [];
  for (const run of runs) {
    const findings = run.findings ?? (run.stdout ? await readFindings(path.join(os.tmpdir(), 'no-such-findings-file'), run.stdout) : null);
    rescored.push(findings ? { ...run, findings, findingsReported: findings.length, parseFailure: false, reExtracted: !run.findings, score: scoreFindings(findings, defects[run.case], { caseId: run.case, adjudications }) } : run);
  }
  const conditions = [...new Set(runs.map(run => run.condition))].sort();
  const cases = REVIEW_CASES.filter(item => runs.some(run => run.case === item.id));
  return { schema: 'causalloom.llm-review-eval.adjudicated.v1', humanDecisions: adjudications.size, reExtracted: rescored.filter(run => run.reExtracted).map(run => `${run.case}.${run.condition}.${run.attempt}`), ...summarizeRuns(rescored, conditions, cases) };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [command, dir, third] = process.argv.slice(2);
  if (command === 'worksheet' && dir) console.log(JSON.stringify(await worksheet(dir, { all: process.argv.includes('--all') }), null, 2));
  else if (command === 'rescore' && dir && third) console.log(JSON.stringify(await rescore(dir, JSON.parse(await readFile(third, 'utf8')).entries ?? []), null, 2));
  else { console.error('usage: adjudicate.mjs worksheet <results-dir> [--all] | rescore <results-dir> <worksheet.json>'); process.exit(2); }
}
