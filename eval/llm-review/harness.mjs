#!/usr/bin/env node
/**
 * A/B/C evaluation of LLM code review.
 *
 *   A  the agent with its normal tools (read files, search, git)
 *   B  A + the CausalLoom MCP server
 *   C  B + permission to run the case's tests and small scripts (runtime evidence)
 *
 * The harness is model- and vendor-neutral: it runs an agent command template
 * you supply once per case, condition and repetition, then scores the findings
 * the agent writes against the seeded defects. Placeholders in the template:
 *
 *   {repo} {prompt_file} {prompt} {output_file} {mcp_config} {causalloom_cli} {condition}
 *
 * Each is shell-quoted; append :raw (e.g. {repo:raw}) to insert the bare value.
 *
 * {mcp_config} is a JSON file in the common `mcpServers` shape; it lists the
 * CausalLoom server for B and C and no servers for A. The template is also
 * responsible for enforcing what each condition may do (for example a tool
 * allow-list that forbids running commands in A and B).
 *
 * Token counts and turns are taken from the agent's stdout when it reports
 * them (JSON or JSON lines with input_tokens/output_tokens fields); otherwise
 * they are recorded as unknown.
 *
 *   node eval/llm-review/harness.mjs --agent-cmd '<template>' [--conditions A,B,C] [--cases id,...] [--repeat 3] [--out dir] [--timeout 900]
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REVIEW_CASES } from './cases.mjs';
import { aggregate, scoreFindings } from './score.mjs';

const CLI = fileURLToPath(new URL('../../src/cli.mjs', import.meta.url));
const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

async function writeTree(root, files) {
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  }
}

/** A Git repository with the base on `main` and the change on `change` (checked out). Defect lines are computed. */
export async function materializeCase(testCase, parent = os.tmpdir()) {
  const root = await mkdtemp(path.join(parent, `review-${testCase.id}-`));
  await writeTree(root, testCase.base);
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.email', 'eval@example.invalid']);
  git(root, ['config', 'user.name', 'eval']);
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'base']);
  git(root, ['checkout', '-qb', 'change']);
  await writeTree(root, testCase.head);
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'change']);
  const defects = [];
  for (const defect of testCase.defects) {
    const content = await readFile(path.join(root, defect.file), 'utf8');
    const lines = content.split('\n');
    const at = lines.findIndex(line => line.includes(defect.locate));
    if (at < 0) throw new Error(`Case ${testCase.id}: snippet for ${defect.id} not found in ${defect.file}.`);
    const span = defect.locate.split('\n').length;
    defects.push({ ...defect, startLine: at + 1, endLine: at + span });
  }
  return { root, defects };
}

export function promptFor(testCase, condition) {
  const lines = [
    'Review the change on the current branch against main (git diff main...HEAD) in this repository.',
    'Report defects that the change introduces or exposes: incorrect behaviour, broken callers, error handling, concurrency, idempotency, data integrity. Do not report style preferences.',
    'Do not modify any file in the repository.',
    'Write your findings as JSON to the file given below, in this shape:',
    '{"findings":[{"file":"path/relative/to/repo","line":12,"severity":"high|medium|low","title":"...","explanation":"..."}]}',
    'Use the line in the current (head) version of the file where the defect is. Report each distinct defect once. An empty list is a valid answer.'
  ];
  if (condition === 'A') lines.push('Use your normal tools to read and search the code. Do not execute code.');
  if (condition === 'B') lines.push('A CausalLoom MCP server is connected. Its tools give change analysis, impact on unchanged code, context packets and evidence-labelled relations; use them as evidence, not as verdicts. Do not execute code.');
  if (condition === 'C') lines.push(`A CausalLoom MCP server is connected (use its tools as evidence, not verdicts). You may also run the tests (\`${testCase.testCommand}\`) and small scripts to reproduce suspected defects. Do not modify repository files; write scratch scripts outside the repository.`);
  return lines.join('\n');
}

/** Token usage reported by the agent on stdout, if any (JSON or JSON lines). */
export function extractUsage(stdout) {
  const totals = {};
  let turns = null;
  const visit = value => {
    if (!value || typeof value !== 'object') return;
    for (const [key, item] of Object.entries(value)) {
      if (/^(?:input_tokens|output_tokens|cache_read_input_tokens|cache_creation_input_tokens|cached_input_tokens|reasoning_output_tokens)$/.test(key) && typeof item === 'number') totals[key] = Math.max(totals[key] ?? 0, item);
      else if (key === 'num_turns' && typeof item === 'number') turns = item;
      else if (typeof item === 'object') visit(item);
    }
  };
  const chunks = [];
  try { chunks.push(JSON.parse(stdout)); } catch { for (const line of stdout.split('\n')) { try { chunks.push(JSON.parse(line)); } catch { /* not JSON */ } } }
  chunks.forEach(visit);
  return Object.keys(totals).length || turns !== null ? { ...totals, turns, basis: 'maximum of each counter reported on stdout' } : null;
}

async function readFindings(outputFile, stdout) {
  try { return JSON.parse(await readFile(outputFile, 'utf8')).findings ?? []; } catch { /* fall through */ }
  const match = stdout.match(/\{[\s\S]*"findings"[\s\S]*\}/);
  if (match) { try { return JSON.parse(match[0]).findings ?? []; } catch { /* unparseable */ } }
  return null;
}

export async function runEvaluation({ agentCmd, conditions = ['A', 'B', 'C'], caseIds = null, repeat = 1, out = 'llm-eval-results', timeoutSeconds = 900, log = () => {} }) {
  const cases = REVIEW_CASES.filter(item => !caseIds || caseIds.includes(item.id));
  await mkdir(out, { recursive: true });
  const runs = [];
  for (const testCase of cases) {
    for (const condition of conditions) {
      for (let attempt = 1; attempt <= repeat; attempt++) {
        const scratch = await mkdtemp(path.join(os.tmpdir(), 'llm-eval-'));
        const { root, defects } = await materializeCase(testCase, scratch);
        const promptFile = path.join(scratch, 'prompt.txt');
        const outputFile = path.join(scratch, 'findings.json');
        const mcpConfig = path.join(scratch, 'mcp.json');
        const prompt = `${promptFor(testCase, condition)}\nFindings file: ${outputFile}\n`;
        await writeFile(promptFile, prompt);
        await writeFile(mcpConfig, JSON.stringify({ mcpServers: condition === 'A' ? {} : { causalloom: { command: process.execPath, args: [CLI, 'mcp', root] } } }, null, 2));
        const values = { repo: root, prompt_file: promptFile, prompt, output_file: outputFile, mcp_config: mcpConfig, causalloom_cli: CLI, condition };
        const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
        // {name} is shell-quoted; {name:raw} is inserted as is (for values embedded in other quoting, e.g. TOML).
        const command = agentCmd.replace(/\{(repo|prompt_file|prompt|output_file|mcp_config|causalloom_cli|condition)(:raw)?\}/g, (_, key, raw) => raw ? String(values[key]) : quote(values[key]));
        const started = performance.now();
        const child = spawnSync('/bin/sh', ['-c', command], { cwd: root, encoding: 'utf8', timeout: timeoutSeconds * 1000, maxBuffer: 256 * 1024 * 1024 });
        const wallMs = Math.round(performance.now() - started);
        const findings = await readFindings(outputFile, child.stdout ?? '');
        const modified = git(root, ['status', '--porcelain']).trim();
        const score = findings ? scoreFindings(findings, defects) : null;
        const run = {
          case: testCase.id, condition, attempt, wallMs, exitCode: child.status, timedOut: child.error?.code === 'ETIMEDOUT',
          findingsReported: findings?.length ?? null, parseFailure: findings === null, repositoryModified: modified.length > 0,
          usage: extractUsage(child.stdout ?? ''), score, findings
        };
        runs.push(run);
        log(`${testCase.id} ${condition}#${attempt}: ${findings ? `${score.tp} TP / ${score.fp} FP / ${score.fn} FN` : 'no parseable findings'} in ${wallMs} ms`);
        await writeFile(path.join(out, `${testCase.id}.${condition}.${attempt}.json`), JSON.stringify({ ...run, stdoutTail: (child.stdout ?? '').slice(-4000), stderrTail: (child.stderr ?? '').slice(-4000) }, null, 2));
        await rm(scratch, { recursive: true, force: true });
      }
    }
  }
  const byCondition = Object.fromEntries(conditions.map(condition => {
    const selected = runs.filter(run => run.condition === condition);
    const scored = selected.filter(run => run.score);
    const tokens = selected.map(run => run.usage ? (run.usage.input_tokens ?? 0) + (run.usage.output_tokens ?? 0) + (run.usage.cache_read_input_tokens ?? 0) + (run.usage.cache_creation_input_tokens ?? 0) : null).filter(value => value !== null);
    return [condition, { ...aggregate(scored.map(run => run.score)), parseFailures: selected.length - scored.length, meanWallMs: Math.round(selected.reduce((sum, run) => sum + run.wallMs, 0) / Math.max(selected.length, 1)), meanTokens: tokens.length ? Math.round(tokens.reduce((a, b) => a + b, 0) / tokens.length) : null, runsModifyingRepository: selected.filter(run => run.repositoryModified).length }];
  }));
  const summary = { schema: 'causalloom.llm-review-eval.v1', agentCmd, conditions, cases: cases.map(item => item.id), repeat, byCondition, note: 'Seeded defects in small repositories; differences indicate behaviour on these cases only. Report the agent, model and date alongside these numbers.' };
  await writeFile(path.join(out, 'summary.json'), JSON.stringify(summary, null, 2));
  return { summary, runs };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const options = { conditions: ['A', 'B', 'C'], repeat: 1, out: 'llm-eval-results', timeoutSeconds: 900 };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--agent-cmd') options.agentCmd = args[++i];
    else if (args[i] === '--conditions') options.conditions = args[++i].split(',');
    else if (args[i] === '--cases') options.caseIds = args[++i].split(',');
    else if (args[i] === '--repeat') options.repeat = Number(args[++i]);
    else if (args[i] === '--out') options.out = args[++i];
    else if (args[i] === '--timeout') options.timeoutSeconds = Number(args[++i]);
  }
  if (!options.agentCmd) { console.error('usage: harness.mjs --agent-cmd "<command template>" [--conditions A,B,C] [--cases ids] [--repeat n] [--out dir]'); process.exit(2); }
  const { summary } = await runEvaluation({ ...options, log: line => process.stderr.write(`${line}\n`) });
  console.log(JSON.stringify(summary, null, 2));
}
