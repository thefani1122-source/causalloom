/**
 * The LLM review evaluation harness: seeded defects are verified by executing
 * them, negative cases are checked for equivalence, and the harness pipeline (materialize →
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
import { extractUsage, materializeCase, outsideAccess, readFindings, runEvaluation } from '../eval/llm-review/harness.mjs';
import { aggregate, findingFingerprint, loadAdjudications, scoreFindings, semanticMatch } from '../eval/llm-review/score.mjs';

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
    assert.equal(result.stdout.trim(), '0', 'the formatCents refactor is equivalent on integer cents');
    // ...but not on non-integer or NaN input: a real behaviour change the ground truth does not list (found by the reviewers).
    result = node(repos['js-retry-without-idempotency'], "const { formatCents } = await import('./src/format.js'); console.log(JSON.stringify([formatCents(150.5), (150.5 / 100).toFixed(2), formatCents(NaN)]));");
    assert.equal(result.stdout.trim(), '["1.50.5","1.50","NaN.NaN"]');

    result = spawnSync('python3', ['-c', 'from app.greeting import greet\ntry:\n    greet(2)\n    print("no error")\nexcept TypeError as e:\n    print("TypeError")'], { cwd: repos['py-optional-return-dereferenced'], encoding: 'utf8' });
    assert.equal(result.stdout.trim(), 'TypeError');

    // Cases written after the detectors (cases-extended.mjs): each defect is shown at runtime, each negative case is shown equivalent.
    result = node(repos['js-new-status-unhandled-downstream'], "const { refund } = await import('./src/refunds.js'); const { nextAction } = await import('./src/fulfillment.js'); console.log(nextAction(refund({ status: 'paid', total: 10 }, 10)));");
    assert.equal(result.stdout.trim(), 'ship', 'a refunded order is sent to shipping');

    result = node(repos['js-throw-instead-of-null'], "const { loadSettings } = await import('./src/loader.js'); try { console.log(JSON.stringify(loadSettings('{'))); } catch (e) { console.log(e.constructor.name); }");
    assert.equal(result.stdout.trim(), 'ConfigError', 'invalid text no longer falls back to defaults');

    result = node(repos['js-renamed-field-missed-consumer'], "const { toEvent } = await import('./src/events.js'); const { countByUser } = await import('./src/analytics.js'); console.log(JSON.stringify(countByUser([toEvent({ id: 'a' }, 'x'), toEvent({ id: 'b' }, 'y')])));");
    assert.equal(result.stdout.trim(), '{"undefined":2}', 'two users are counted as one undefined user');

    result = node(repos['js-large-refactor-return-without-await'], "const { issueInvoice } = await import('./services/invoice.js'); const db = { save: async () => { throw new Error('disk full'); } }; try { console.log(JSON.stringify(await issueInvoice(db, { id: 1 }))); } catch (e) { console.log('rejected: ' + e.message); }");
    assert.equal(result.stdout.trim(), 'rejected: disk full', 'the catch no longer handles the failed save');
    const changedFiles = execFileSync('git', ['diff', '--name-only', 'main...HEAD'], { cwd: repos['js-large-refactor-return-without-await'], encoding: 'utf8' }).trim().split('\n');
    assert.ok(changedFiles.length >= 60, `a large change set (${changedFiles.length} files)`);

    result = spawnSync('python3', ['-c', 'import socket\nfrom app.client import open_connection\nclass Fake:\n    def settimeout(self, value): self.timeout = value\n    def connect(self, address): pass\nprint(open_connection("h", 1, factory=Fake).timeout)'], { cwd: repos['py-timeout-units-changed'], encoding: 'utf8' });
    assert.equal(result.stdout.trim(), '5000', 'socket timeout is now 5000 seconds');

    result = node(repos['js-negative-extract-helper'], "const head = await import('./src/cart.js'); const sub = l => { let t = 0; for (const x of l) t += x.price * x.quantity; return Math.round(t * 100) / 100; }; const tax = (l, r) => { let t = 0; for (const x of l) t += x.price * x.quantity; return Math.round(t * (1 + r) * 100) / 100; }; let bad = 0; let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647; for (let i = 0; i < 2000; i++) { const lines = Array.from({ length: Math.floor(rnd() * 6) }, () => ({ price: Math.round(rnd() * 10000) / 100, quantity: Math.floor(rnd() * 5) })); const rate = Math.round(rnd() * 30) / 100; if (head.subtotal(lines) !== sub(lines) || head.taxed(lines, rate) !== tax(lines, rate)) bad++; } console.log(bad);");
    assert.equal(result.stdout.trim(), '0', 'the extracted helper is behaviour-preserving on 2000 random carts');

    result = node(repos['js-negative-bounded-memo'], "const { slugify } = await import('./src/slug.js'); const base = t => String(t).toLowerCase().normalize('NFKD').replace(/[\\u0300-\\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''); const inputs = ['Crème Brûlée!', 42, null, undefined, '  A  b ', 'x'.repeat(3)]; for (let i = 0; i < 1500; i++) inputs.push('Item ' + (i % 700) + ' Ünïcode'); let bad = 0; for (const t of inputs) if (slugify(t) !== base(t)) bad++; console.log(bad);");
    assert.equal(result.stdout.trim(), '0', 'the memoized slugify returns the same values, including after evictions');
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test('third case set: each witness shows the defect on the change and not on the base; negative cases are equivalent', async () => {
  const { THIRD_CASES } = await import('../eval/llm-review/cases-third.mjs');
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'llm-cases-3-'));
  const runWitness = (cwd, witness) => witness.python
    ? spawnSync('python3', ['-c', witness.python], { cwd, encoding: 'utf8' })
    : spawnSync(process.execPath, ['--input-type=module', '-e', witness.script], { cwd, encoding: 'utf8' });
  try {
    for (const testCase of THIRD_CASES) {
      const { root, defects } = await materializeCase(testCase, scratch);
      assert.equal(defects.length, testCase.defects.length);
      const [command, ...args] = testCase.testCommand.split(' ');
      const tests = spawnSync(command === 'node' ? process.execPath : command, args, { cwd: root, encoding: 'utf8' });
      assert.equal(tests.status, 0, `${testCase.id}: its own tests pass on the change\n${tests.stdout}${tests.stderr}`);
      const head = runWitness(root, testCase.witness);
      assert.equal(head.stdout.trim(), testCase.witness.expect, `${testCase.id}: ${testCase.witness.meaning}\n${head.stderr}`);
      execFileSync('git', ['checkout', '-q', 'main'], { cwd: root });
      const base = runWitness(root, testCase.witness);
      if (testCase.witness.baseComparable === false) assert.equal(testCase.defects.length > 0, true);
      else if (testCase.defects.length) assert.notEqual(base.stdout.trim(), testCase.witness.expect, `${testCase.id}: the base does not show the defect`);
      else assert.equal(base.stdout.trim(), testCase.witness.expect, `${testCase.id}: the negative change is behaviour-preserving`);
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

const mech = [{ name: 'what', any: ['currency'] }, { name: 'effect', any: ['throw', 'error'] }];

test('scoring needs location and mechanism, one-to-one', () => {
  const defects = [{ id: 'd1', file: 'a.js', startLine: 10, endLine: 10, mechanism: mech }, { id: 'd2', file: 'b.js', startLine: 5, endLine: 7, mechanism: [{ name: 'x', any: ['overflow'] }] }];
  const score = scoreFindings([
    { file: 'a.js', line: 12, title: 'missing currency', explanation: 'charge now throws' }, // d1 within tolerance, full mechanism
    { file: 'a.js', line: 10, title: 'currency missing again', explanation: 'throws' }, // duplicate on d1: false positive
    { file: './b.js', line: 20, title: 'overflow' }, // too far
    { file: 'c.js', line: 1, title: 'speculative' }
  ], defects);
  assert.deepEqual([score.tp, score.fp, score.fn], [1, 3, 1]);
  assert.equal(score.meanLocalizationError, 0, 'of two full matches, the exact-line one is paired');
  assert.deepEqual(score.missed, ['d2']);
  assert.match(score.decisions[0].reason, /full match to d1, which another finding already matched/);
  const total = aggregate([score, scoreFindings([{ file: 'b.js', line: 6, title: 'integer overflow' }], defects)]);
  assert.deepEqual([total.tp, total.fp, total.fn], [2, 3, 2]);
  assert.equal(total.precision, 0.4);
  assert.equal(scoreFindings([], defects).recall, 0);
});

test('an unrelated finding at the defect line is a false positive and the defect stays missed', () => {
  const defects = [{ id: 'd1', file: 'a.js', startLine: 10, endLine: 10, mechanism: mech }];
  const score = scoreFindings([{ file: 'a.js', line: 10, title: 'Variable name `total` is unclear', explanation: 'Rename for readability.' }], defects);
  assert.deepEqual([score.tp, score.fp, score.fn], [0, 1, 1]);
  assert.deepEqual([score.lenient.tp, score.lenient.fp], [0, 1], 'not even a partial match');
  assert.match(score.decisions[0].reason, /describes none of the mechanism of d1/);
  // The unrelated finding does not block a correct one elsewhere in the list.
  const both = scoreFindings([{ file: 'a.js', line: 10, title: 'naming' }, { file: 'a.js', line: 11, title: 'currency not passed', explanation: 'throws at runtime' }], defects);
  assert.deepEqual([both.tp, both.fp, both.fn], [1, 1, 0]);
});

test('partial mechanism matches are separated: strict, lenient and adjudicated scores', () => {
  const defects = [{ id: 'd1', file: 'a.js', startLine: 10, endLine: 10, mechanism: mech }];
  const findings = [{ file: 'a.js', line: 10, title: 'currency handling changed', explanation: 'worth a look' }];
  assert.equal(semanticMatch(findings[0], defects[0]).verdict, 'partial');
  const score = scoreFindings(findings, defects, { caseId: 'c1' });
  assert.equal(score.pendingAdjudication, 1);
  assert.deepEqual([score.strict.tp, score.strict.fp, score.strict.fn], [0, 1, 1]);
  assert.deepEqual([score.lenient.tp, score.lenient.fp, score.lenient.fn], [1, 0, 0]);
  assert.equal(score.adjudicated, null, 'no adjudicated score while a decision is pending');
  const fingerprint = findingFingerprint('c1', findings[0]);
  assert.equal(score.decisions[0].fingerprint, fingerprint);
  const yes = scoreFindings(findings, defects, { caseId: 'c1', adjudications: loadAdjudications([{ fingerprint, verdict: 'match', defect: 'd1', by: 'reviewer' }]) });
  assert.deepEqual([yes.adjudicated.tp, yes.adjudicated.fp, yes.adjudicated.humanDecisions], [1, 0, 1]);
  const no = scoreFindings(findings, defects, { caseId: 'c1', adjudications: loadAdjudications([{ fingerprint, verdict: 'no-match', by: 'reviewer' }]) });
  assert.deepEqual([no.adjudicated.tp, no.adjudicated.fp, no.adjudicated.fn], [0, 1, 1]);
  // A real problem the ground truth lacks is not counted as a false positive, and is listed.
  const extra = { file: 'z.js', line: 3, title: 'real but unseeded' };
  const unseeded = scoreFindings([...findings, extra], defects, { caseId: 'c1', adjudications: loadAdjudications([{ fingerprint, verdict: 'match', defect: 'd1' }, { fingerprint: findingFingerprint('c1', extra), verdict: 'valid-unseeded' }]) });
  assert.deepEqual([unseeded.adjudicated.tp, unseeded.adjudicated.fp, unseeded.adjudicated.validUnseeded], [1, 0, 1]);
  assert.throws(() => loadAdjudications([{ fingerprint, verdict: 'match' }]), /names its defect/);
  assert.throws(() => loadAdjudications([{ fingerprint, verdict: 'maybe' }]), /verdict/);
});

test('a finding at the root cause in another file matches through the defect\'s alternative location', () => {
  const defects = [{ id: 'd1', file: 'consumer.js', startLine: 8, endLine: 8, alsoAtSpans: [{ file: 'status.js', startLine: 4, endLine: 4 }], mechanism: [{ name: 'status', any: ['refund'] }, { name: 'effect', any: ['ship'] }] }];
  const score = scoreFindings([{ file: 'status.js', line: 4, title: 'REFUNDED is not handled', explanation: 'fulfillment ships refunded orders' }], defects);
  assert.deepEqual([score.tp, score.fp], [1, 0]);
  assert.equal(score.decisions[0].at, 'status.js:4');
});

test('every case defect declares a mechanism the scorer can use', () => {
  for (const testCase of REVIEW_CASES) {
    assert.ok(Array.isArray(testCase.kinds) && testCase.kinds.length, `${testCase.id} declares its kinds`);
    for (const defect of testCase.defects) {
      assert.ok(defect.mechanism?.length >= 2, `${defect.id} has at least two concept groups`);
      // The defect's own description satisfies its mechanism (a sanity check of the patterns).
      assert.equal(semanticMatch({ title: defect.id.replaceAll('-', ' '), explanation: defect.description }, defect).verdict, 'match', defect.id);
    }
  }
  assert.ok(REVIEW_CASES.some(item => item.defects.length === 0), 'negative cases exist');
});

test('findings are read from a file, from the final message of a JSON result, or from text', async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'llm-read-'));
  try {
    const file = path.join(scratch, 'f.json');
    await writeFile(file, JSON.stringify({ findings: [{ file: 'a', line: 1 }] }));
    assert.equal((await readFindings(file, '')).length, 1);
    const missing = path.join(scratch, 'none.json');
    const final = 'I looked at it.\n```json\n{"findings":[{"file":"a.js","line":2,"title":"x {braces}"}]}\n```';
    assert.equal((await readFindings(missing, JSON.stringify({ result: final, total_cost_usd: 0.1 })))[0].line, 2);
    assert.deepEqual(await readFindings(missing, JSON.stringify({ result: 'no answer' })), null);
    assert.deepEqual(await readFindings(missing, 'text {"findings":[]} end'), []);
    // An unbalanced brace inside a JSON string (seen in a real run: "loadSettings('{') throws").
    const tricky = 'Summary.\n{"findings":[{"file":"src/loader.js","line":6,"title":"t","explanation":"loadSettings(\'{\') throws; returns { a: 1 } before"}]}';
    assert.equal((await readFindings(missing, JSON.stringify({ result: tricky })))[0].line, 6);
    const stream = [JSON.stringify({ type: 'assistant', message: { content: [] } }), JSON.stringify({ type: 'result', result: tricky }), JSON.stringify({ type: 'system', subtype: 'after' })].join('\n');
    assert.equal((await readFindings(missing, stream))[0].file, 'src/loader.js', 'the result line of a stream-json transcript, even when it is not the last line');
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test('transcripts are audited for access outside the case repository', () => {
  const repo = '/tmp/llm-eval-1/review-x';
  const transcript = (...calls) => calls.map(([name, input]) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input }] } })).join('\n');
  assert.deepEqual(outsideAccess(transcript(['Bash', { command: 'git diff main...HEAD && cat -n src/a.js' }], ['Read', { file_path: `${repo}/src/a.js` }], ['mcp__causalloom__get_context', { symbolIds: ['/x'] }]), repo), []);
  assert.equal(outsideAccess(transcript(['Bash', { command: 'cat /home/user/project/eval/llm-review/cases.mjs' }]), repo).length, 1);
  assert.equal(outsideAccess(transcript(['Read', { file_path: '/etc/hosts' }], ['Bash', { command: 'ls ../..' }]), repo).length, 2);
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
  { file: 'src/orders.js', line, severity: 'high', title: 'caller not updated', explanation: 'checkout passes no currency, so charge throws. MCP: ' + servers.join(',') },
  { file: 'src/billing.js', line: 1, severity: 'low', title: 'speculative', explanation: '' }
] }));
console.log(JSON.stringify({ result: 'done', num_turns: 3, usage: { input_tokens: servers.length ? 900 : 1500, output_tokens: 100 } }));
`);
    const out = path.join(scratch, 'results');
    const { summary, runs } = await runEvaluation({ agentCmd: `${process.execPath} ${stub} {prompt_file} {mcp_config}`, conditions: ['A', 'B'], caseIds: ['js-signature-caller-not-updated'], out });
    assert.equal(runs.length, 2);
    assert.deepEqual(runs.map(run => run.findings[0].explanation.split('MCP: ')[1]), ['', 'causalloom'], 'only condition B gets the CausalLoom MCP server');
    for (const run of runs) {
      assert.deepEqual([run.score.tp, run.score.fp, run.score.fn], [1, 1, 0]);
      assert.equal(run.repositoryModified, false);
    }
    assert.equal(summary.byCondition.A.strict.precision, 0.5);
    assert.deepEqual(summary.byCase['js-signature-caller-not-updated'].B.detected, [{ defect: 'caller-missing-currency', strictHits: 1, of: 1 }]);
    assert.equal(summary.byCondition.A.meanTokens, 1600);
    assert.equal(summary.byCondition.B.meanTokens, 1000);
    assert.ok(execFileSync('ls', [out], { encoding: 'utf8' }).includes('summary.json'));

    // Adjudication round trip: a partial match is listed, decided by a person, and rescored.
    await writeFile(stub, `
import { readFileSync, writeFileSync } from 'node:fs';
const output = readFileSync(process.argv[2], 'utf8').match(/Findings file: (.*)/)[1].trim();
writeFileSync(output, JSON.stringify({ findings: [{ file: 'src/orders.js', line: 4, title: 'currency handling', explanation: 'looks suspicious' }] }));
`);
    const out2 = path.join(scratch, 'results2');
    await runEvaluation({ agentCmd: `${process.execPath} ${stub} {prompt_file}`, conditions: ['A'], caseIds: ['js-signature-caller-not-updated'], repeat: 2, parallel: 2, out: out2 });
    const { worksheet, rescore } = await import('../eval/llm-review/adjudicate.mjs');
    const sheet = await worksheet(out2);
    assert.equal(sheet.entries.length, 1, 'the same finding in two attempts needs one decision');
    assert.deepEqual(sheet.entries[0].seenIn.sort(), ['A#1', 'A#2']);
    assert.equal(sheet.entries[0].candidateDefect, 'caller-missing-currency');
    const before = await rescore(out2, []);
    assert.equal(before.byCondition.A.adjudicated.runs, 0, 'no adjudicated score while a decision is pending');
    const after = await rescore(out2, [{ ...sheet.entries[0], verdict: 'match', defect: 'caller-missing-currency', by: 'test' }]);
    assert.deepEqual([after.byCondition.A.adjudicated.tp, after.byCondition.A.strict.tp, after.byCondition.A.lenient.tp], [2, 0, 2]);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test('engine tools surface located evidence at each seeded defect (tool-only signal, no model)', async () => {
  const { toolSignal } = await import('../eval/llm-review/tool-signal.mjs');
  const result = await toolSignal();
  const byId = Object.fromEntries(result.results.flatMap(item => item.defects).map(defect => [defect.id, defect]));
  assert.equal(result.writtenWithDetectors.surfaced, result.writtenWithDetectors.defects, 'every defect the detectors were written alongside');
  assert.ok(byId['caller-missing-currency'].claims.some(claim => /passes 1 argument/.test(claim)));
  assert.ok(byId['audit-floating-promise'].claims.some(claim => /does not await/.test(claim)));
  assert.ok(byId['deposit-lost-update'].claims.some(claim => /separated from its write/.test(claim)));
  assert.ok(byId['retry-duplicate-charge'].claims.some(claim => /inside a try block .*within a loop/.test(claim)));
  assert.ok(byId['retry-duplicate-charge'].claims.includes('catch clause: handles-and-continues'), '`lastError = error` is not classified as logging');
  // The Python case is only located through its call site: there is no None/type analysis for Python.
  assert.deepEqual(byId['greet-none-dereference'].by, ['symbol_relations:callers']);
  // Cases written after the detectors, recorded as measured (no detector was changed for them).
  assert.ok(byId['loader-fallback-lost'].atPrimaryLocation && byId['loader-fallback-lost'].claims.includes('calls parseConfig'));
  // Field and async analysis were added later, with knowledge of these two cases (see the docs: not independent evidence).
  assert.ok(byId['analytics-reads-old-field'].by.includes('investigate:field-consumers'));
  assert.ok(byId['analytics-reads-old-field'].claims.some(claim => /Unchanged file still references \.userId/.test(claim)));
  assert.ok(byId['invoice-catch-bypassed'].claims.some(claim => /return-await-removed-in-try/.test(claim)));
});

test('the tool trace records every call and whether a CausalLoom result was used', async () => {
  const { toolTrace, promptFor, reviewProtocol } = await import('../eval/llm-review/harness.mjs');
  const lines = [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'mcp__causalloom__analyze_change', input: { base: 'main' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: '{"items":[{"file":"src/analytics.js","line":3,"referencesInUnchangedFiles":2}]}' }] }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't2', name: 'mcp__causalloom__repository_overview', input: {} }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: '{"files":12}' }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't3', name: 'Read', input: { file_path: '/repo/src/analytics.js' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't3', content: 'export function countByUser() {}' }] } }
  ].map(event => JSON.stringify(event)).join('\n');
  const trace = toolTrace(lines, [{ file: 'src/analytics.js', line: 3 }]);
  assert.equal(trace.length, 3);
  assert.equal(trace[0].used, true);
  assert.equal(trace[0].usedBecause.length, 2, 'cited in a finding, and the file it first named was opened later');
  assert.equal(trace[1].used, false, 'an overview that named nothing later used');
  assert.equal(trace[2].causalloom, false);
  assert.equal(trace[2].used, undefined);
  assert.equal(trace[0].usedBeyondDiff, true, 'src/analytics.js is unchanged in this example');
  // The same transcript where src/analytics.js is part of the diff: git diff names it too, so it does not count.
  const inDiff = toolTrace(lines, [{ file: 'src/analytics.js', line: 3 }], { changedFiles: ['src/analytics.js'] });
  assert.equal(inDiff[0].used, true);
  assert.equal(inDiff[0].usedBeyondDiff, false);
  const { changedFilesOf } = await import('../eval/llm-review/harness.mjs');
  assert.deepEqual(changedFilesOf({ base: { 'a.js': '1', 'b.js': '2' }, head: { 'b.js': '3', 'c.js': '4', 'a.js': '1' } }), ['b.js', 'c.js']);
  // Bp carries the documented protocol; Ax allows execution without naming CausalLoom.
  const testCase = { testCommand: 'node --test' };
  assert.match(promptFor(testCase, 'Bp'), /11\. Report, including what stays unresolved/);
  assert.match(reviewProtocol(), /^1\. Overview/);
  assert.doesNotMatch(promptFor(testCase, 'Ax'), /CausalLoom/);
  assert.match(promptFor(testCase, 'Ax'), /run the tests/);
});
