/**
 * The LLM review evaluation harness: seeded defects are verified by executing
 * them, decoys are verified correct, and the harness pipeline (materialize →
 * run agent command → read findings → score → aggregate) runs end to end with
 * a stub agent. No language model is involved in these tests.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { REVIEW_CASES } from '../eval/llm-review/cases.mjs';
import { extractUsage, materializeCase, runEvaluation } from '../eval/llm-review/harness.mjs';
import { aggregate, scoreFindings } from '../eval/llm-review/score.mjs';

const node = (cwd, code) => spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd, encoding: 'utf8' });
const caseById = id => REVIEW_CASES.find(item => item.id === id);

test('every seeded defect is real at runtime, and the case test suites still pass', async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'llm-cases-'));
  try {
    const repos = {};
    for (const testCase of REVIEW_CASES) {
      const { root, defects } = await materializeCase(testCase, scratch);
      repos[testCase.id] = root;
      assert.equal(defects.length, testCase.defects.length);
      for (const defect of defects) assert.ok(defect.startLine >= 1 && defect.endLine >= defect.startLine);
      const [command, ...args] = testCase.testCommand.split(' ');
      const run = spawnSync(command === 'node' ? process.execPath : command, args, { cwd: root, encoding: 'utf8' });
      assert.equal(run.status, 0, `${testCase.id}: its own tests pass on the change (they do not cover the defect)\n${run.stdout}${run.stderr}`);
    }

    let result = node(repos['js-signature-caller-not-updated'], "const m = await import('./src/orders.js'); try { m.checkout(10); console.log('no error'); } catch (e) { console.log(e.message); }");
    assert.match(result.stdout, /unsupported currency undefined/);

    result = node(repos['js-floating-promise-and-lost-update'], "const a = await import('./src/audit.js'); const s = await import('./src/store.js'); const ok = a.record({ id: 1 }); console.log(ok, s.load('audit:1') === undefined); const { Wallet } = await import('./src/wallet.js'); const w = new Wallet('w'); await Promise.all([w.deposit(10), w.deposit(10)]); console.log(w.balance);");
    assert.deepEqual(result.stdout.trim().split('\n'), ['true true', '10'], 'record reports success before the write; two deposits of 10 leave 10');

    result = node(repos['js-retry-without-idempotency'], "const { pay } = await import('./src/pay.js'); let posts = 0; const client = { async post() { posts++; if (posts === 1) throw new Error('timeout after processing'); return { ok: true }; } }; await pay(client, { id: 'o1', total: 500 }); console.log(posts);");
    assert.equal(result.stdout.trim(), '2', 'the payment is posted twice');

    result = node(repos['js-retry-without-idempotency'], "const { formatCents } = await import('./src/format.js'); const old = c => (c / 100).toFixed(2); const bad = []; for (let c = -1000; c <= 1000; c++) if (formatCents(c) !== old(c)) bad.push(c); console.log(bad.length);");
    assert.equal(result.stdout.trim(), '0', 'the decoy refactor of formatCents preserves behaviour');

    result = spawnSync('python3', ['-c', 'from app.greeting import greet\ntry:\n    greet(2)\n    print("no error")\nexcept TypeError as e:\n    print("TypeError")'], { cwd: repos['py-optional-return-dereferenced'], encoding: 'utf8' });
    assert.equal(result.stdout.trim(), 'TypeError');
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test('scoring matches by file and line tolerance, one-to-one', () => {
  const defects = [{ id: 'd1', file: 'a.js', startLine: 10, endLine: 10 }, { id: 'd2', file: 'b.js', startLine: 5, endLine: 7 }];
  const score = scoreFindings([
    { file: 'a.js', line: 12 }, // d1 within tolerance
    { file: 'a.js', line: 10 }, // duplicate on d1: false positive
    { file: './b.js', line: 20 }, // too far
    { file: 'c.js', line: 1 }
  ], defects);
  assert.deepEqual([score.tp, score.fp, score.fn], [1, 3, 1]);
  assert.equal(score.meanLocalizationError, 0, 'the exact-line finding is the one matched');
  assert.deepEqual(score.missed, ['d2']);
  const total = aggregate([score, scoreFindings([{ file: 'b.js', line: 6 }], defects)]);
  assert.deepEqual([total.tp, total.fp, total.fn], [2, 3, 2]);
  assert.equal(total.precision, 0.4);
  assert.equal(scoreFindings([], defects).recall, 0);
});

test('usage is read from JSON and JSON-lines agent output', () => {
  assert.deepEqual(extractUsage(JSON.stringify({ result: 'x', num_turns: 7, usage: { input_tokens: 1200, output_tokens: 300 } })), { input_tokens: 1200, output_tokens: 300, turns: 7, basis: 'maximum of each counter reported on stdout' });
  assert.equal(extractUsage('no json here'), null);
  const lines = [{ type: 'token_count', info: { input_tokens: 100, output_tokens: 10 } }, { type: 'token_count', info: { input_tokens: 250, output_tokens: 40 } }].map(item => JSON.stringify(item)).join('\n');
  assert.equal(extractUsage(lines).input_tokens, 250);
});

test('the harness runs an agent command per case and condition and scores what it writes', async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'llm-harness-'));
  try {
    // A stub "agent": reports the real defect plus one false positive, and whether an MCP server was configured.
    const stub = path.join(scratch, 'stub-agent.mjs');
    await writeFile(stub, `
import { readFileSync, writeFileSync } from 'node:fs';
const [promptFile, mcpConfig] = process.argv.slice(2);
const prompt = readFileSync(promptFile, 'utf8');
const output = prompt.match(/Findings file: (.*)/)[1].trim();
const servers = Object.keys(JSON.parse(readFileSync(mcpConfig, 'utf8')).mcpServers);
const line = readFileSync('src/orders.js', 'utf8').split('\\n').findIndex(text => text.includes('charge(total)')) + 1;
writeFileSync(output, JSON.stringify({ findings: [
  { file: 'src/orders.js', line, severity: 'high', title: 'caller not updated', explanation: servers.join(',') },
  { file: 'src/billing.js', line: 1, severity: 'low', title: 'speculative', explanation: '' }
] }));
console.log(JSON.stringify({ result: 'done', num_turns: 3, usage: { input_tokens: servers.length ? 900 : 1500, output_tokens: 100 } }));
`);
    const out = path.join(scratch, 'results');
    const { summary, runs } = await runEvaluation({ agentCmd: `${process.execPath} ${stub} {prompt_file} {mcp_config}`, conditions: ['A', 'B'], caseIds: ['js-signature-caller-not-updated'], out });
    assert.equal(runs.length, 2);
    assert.deepEqual(runs.map(run => run.findings[0].explanation), ['', 'causalloom'], 'only condition B gets the CausalLoom MCP server');
    for (const run of runs) {
      assert.deepEqual([run.score.tp, run.score.fp, run.score.fn], [1, 1, 0]);
      assert.equal(run.repositoryModified, false);
    }
    assert.equal(summary.byCondition.A.precision, 0.5);
    assert.equal(summary.byCondition.A.meanTokens, 1600);
    assert.equal(summary.byCondition.B.meanTokens, 1000);
    assert.ok(execFileSync('ls', [out], { encoding: 'utf8' }).includes('summary.json'));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test('engine tools surface located evidence at each seeded defect (tool-only signal, no model)', async () => {
  const { toolSignal } = await import('../eval/llm-review/tool-signal.mjs');
  const result = await toolSignal();
  const byId = Object.fromEntries(result.results.flatMap(item => item.defects).map(defect => [defect.id, defect]));
  assert.equal(result.surfaced, result.defects);
  assert.ok(byId['caller-missing-currency'].claims.some(claim => /passes 1 argument/.test(claim)));
  assert.ok(byId['audit-floating-promise'].claims.some(claim => /does not await/.test(claim)));
  assert.ok(byId['deposit-lost-update'].claims.some(claim => /separated from its write/.test(claim)));
  assert.ok(byId['retry-duplicate-charge'].claims.some(claim => /inside a try block .*within a loop/.test(claim)));
  assert.ok(byId['retry-duplicate-charge'].claims.includes('catch clause: handles-and-continues'), '`lastError = error` is not classified as logging');
  // The Python case is only located through its call site: there is no None/type analysis for Python.
  assert.deepEqual(byId['greet-none-dereference'].by, ['symbol_relations:callers']);
});
