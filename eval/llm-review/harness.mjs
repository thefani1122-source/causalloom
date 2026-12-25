#!/usr/bin/env node
/**
 * A/B/C evaluation of LLM code review.
 *
 *   A  the agent with its normal tools (read files, search, git)
 *   B  A + the CausalLoom MCP server
 *   C  B + permission to run the case's tests and small scripts (runtime evidence)
 *   Ax A + the same permission to execute (no CausalLoom): separates execution from CausalLoom
 *   Bp B + the documented review protocol (integrations/claude/commands/causalloom-pr-review.md)
 *   Bt ablation: B with one sentence requiring analyze_change (kept for comparison with earlier runs)
 *
 * B measures unprompted adoption; Bp measures assisted use. They are reported separately.
 * Every run records its full tool trace (toolTrace): each call, its result size, and for
 * CausalLoom calls whether the output was used (see toolTrace for the heuristic).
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
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REVIEW_CASES } from './cases.mjs';
import { aggregate, loadAdjudications, scoreFindings } from './score.mjs';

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
  const locate = async (caseId, file, snippet, label) => {
    const lines = (await readFile(path.join(root, file), 'utf8')).split('\n');
    const at = lines.findIndex(line => line.includes(snippet));
    if (at < 0) throw new Error(`Case ${caseId}: snippet for ${label} not found in ${file}.`);
    return { file, startLine: at + 1, endLine: at + snippet.split('\n').length };
  };
  const defects = [];
  for (const defect of testCase.defects) {
    const span = await locate(testCase.id, defect.file, defect.locate, defect.id);
    const alsoAtSpans = [];
    for (const other of defect.alsoAt ?? []) alsoAtSpans.push(await locate(testCase.id, other.file, other.locate, `${defect.id} (alsoAt)`));
    defects.push({ ...defect, startLine: span.startLine, endLine: span.endLine, alsoAtSpans });
  }
  return { root, defects };
}

/** The prompt is the same for every condition except its last line, which says what that condition adds. */
export function promptFor(testCase, condition, { findingsVia = 'file' } = {}) {
  const lines = [
    'Review the change on the current branch against main (git diff main...HEAD) in this repository.',
    'Report defects that the change introduces or exposes: incorrect behaviour, broken callers, error handling, concurrency, idempotency, data integrity. Do not report style preferences.',
    'Do not modify any file in the repository.',
    findingsVia === 'file' ? 'Write your findings as JSON to the file given below, in this shape:' : 'End your reply with your findings as a single JSON object and nothing after it, in this shape:',
    '{"findings":[{"file":"path/relative/to/repo","line":12,"severity":"high|medium|low","category":"logic|api-compatibility|error-handling|concurrency|idempotency|data-integrity|other","title":"...","explanation":"..."}]}',
    'Use the line in the current (head) version of the file where the defect is. Report each distinct defect once. An empty list is a valid answer.'
  ];
  if (condition === 'A') lines.push('Use your normal tools to read and search the code. Do not execute code.');
  if (condition === 'B') lines.push('A CausalLoom MCP server is connected. Its tools give change analysis, impact on unchanged code, context packets and evidence-labelled relations; use them as evidence, not as verdicts. Do not execute code.');
  // Ablation, reported separately: B with tool use required. Its prompt differs from B's by this sentence only.
  if (condition === 'Bt') lines.push('A CausalLoom MCP server is connected. Its tools give change analysis, impact on unchanged code, context packets and evidence-labelled relations; use them as evidence, not as verdicts. Do not execute code. Call analyze_change before concluding, and use the other CausalLoom tools where they help.');
  if (condition === 'C') lines.push(`A CausalLoom MCP server is connected (use its tools as evidence, not verdicts). You may also run the tests (\`${testCase.testCommand}\`) and small scripts to reproduce suspected defects. Do not modify repository files; write scratch scripts outside the repository.`);
  // Baseline plus execution: separates what running code adds from what CausalLoom adds.
  if (condition === 'Ax') lines.push(`Use your normal tools to read and search the code. You may also run the tests (\`${testCase.testCommand}\`) and small scripts to reproduce suspected defects. Do not modify repository files; write scratch scripts outside the repository.`);
  // Assisted with the documented protocol (integrations/claude/commands/causalloom-pr-review.md). Reported apart from
  // B, which measures unprompted adoption.
  if (condition === 'Bp') lines.push(`A CausalLoom MCP server is connected. Its tools give change analysis, impact on unchanged code, context packets and evidence-labelled relations; use them as evidence, not as verdicts. Do not execute code. Follow this review protocol where it helps:\n${reviewProtocol()}`);
  return lines.join('\n');
}

/** The numbered steps of the documented review protocol, without the slash-command frontmatter. */
export function reviewProtocol() {
  const text = readFileSync(new URL('../../integrations/claude/commands/causalloom-pr-review.md', import.meta.url), 'utf8');
  return text.slice(text.indexOf('\n1. ')).trim().replace(/\*\*/g, '');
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

/** End index of the JSON object starting at `start`, honouring strings and escapes; -1 if it does not close. */
function objectEnd(text, start) {
  let depth = 0, inString = false, escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) { if (escaped) escaped = false; else if (ch === '\\') escaped = true; else if (ch === '"') inString = false; continue; }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return i;
  }
  return -1;
}

function lastFindingsObject(text) {
  // The last {"findings": ...} object that parses.
  const starts = [...text.matchAll(/\{\s*"findings"\s*:/g)].map(match => match.index).reverse();
  for (const start of starts) {
    const end = objectEnd(text, start);
    if (end < 0) continue;
    try { const value = JSON.parse(text.slice(start, end + 1)); if (Array.isArray(value.findings)) return value.findings; } catch { /* keep looking */ }
  }
  return null;
}

/** Findings from the output file, else from the agent's final message (a JSON `result` field on stdout), else from stdout text. */
export async function readFindings(outputFile, stdout) {
  try { return JSON.parse(await readFile(outputFile, 'utf8')).findings ?? []; } catch { /* fall through */ }
  const result = finalResult(stdout);
  if (typeof result?.result === 'string') { const found = lastFindingsObject(result.result); if (found) return found; }
  return lastFindingsObject(stdout);
}

/** The agent's final result object: the whole stdout as one JSON document, or the last `"type":"result"` line of a JSON-lines stream. */
function finalResult(stdout) {
  try { return JSON.parse(stdout); } catch { /* JSON lines? */ }
  const lines = stdout.trim().split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    try { const value = JSON.parse(lines[i]); if (value?.type === 'result') return value; } catch { /* not JSON */ }
  }
  return null;
}

/** Tool calls in a stream-json transcript: name and input, in order. */
export function toolCalls(stdout) {
  const calls = [];
  for (const line of stdout.split('\n')) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event?.type !== 'assistant') continue;
    for (const part of event.message?.content ?? []) if (part.type === 'tool_use') calls.push({ name: part.name, input: part.input });
  }
  return calls;
}

const LOCATION_RE = /"(?:file|path)"\s*:\s*"([^"]+)"[^{}]{0,300}?"(?:line|startLine)"\s*:\s*(\d+)|([\w./-]+\.(?:m?js|ts|tsx|py|rs|sql|json)):(\d+)/g;
const FILE_RE = /([\w.-]+(?:\/[\w.-]+)*\.(?:m?js|ts|tsx|py|rs|sql|json))/g;

/**
 * Every tool call with its result, in order, and whether a CausalLoom result was used.
 *
 * A CausalLoom result counts as used when (a) a reported finding lies within 3 lines of a
 * location the result named, or (b) a later tool call names a file that this result was the
 * first to mention (the agent went to read what the tool pointed at). This is a heuristic
 * read of the transcript: it misses use that leaves no trace (the result changed the agent's
 * mind), and (b) can count a file the agent would have opened anyway.
 *
 * `usedBeyondDiff` is the stricter reading: the same two tests, counting only files the change
 * did not touch (`changedFiles`). Changed files are named by `git diff` too, so following one
 * or citing a line in one says nothing about whether the CausalLoom result mattered.
 */
export function toolTrace(stdout, findings = [], { changedFiles = [] } = {}) {
  const changed = new Set(changedFiles);
  const calls = [];
  const byId = new Map();
  for (const line of stdout.split('\n')) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    for (const part of event?.message?.content ?? []) {
      if (event.type === 'assistant' && part.type === 'tool_use') {
        const call = { seq: calls.length + 1, id: part.id, name: part.name, input: JSON.stringify(part.input ?? {}).slice(0, 400), causalloom: part.name.startsWith('mcp__causalloom'), resultChars: null, isError: null };
        calls.push(call);
        byId.set(part.id, call);
      } else if (event.type === 'user' && part.type === 'tool_result' && byId.has(part.tool_use_id)) {
        const text = typeof part.content === 'string' ? part.content : (part.content ?? []).map(item => item.text ?? '').join('\n');
        const call = byId.get(part.tool_use_id);
        call.resultChars = text.length;
        call.isError = Boolean(part.is_error);
        call.result = text;
      }
    }
  }
  const seen = new Set();
  const mentioned = text => [...String(text).matchAll(FILE_RE)].map(match => match[1].replace(/^\.\//, ''));
  for (const [position, call] of calls.entries()) {
    for (const file of mentioned(call.input)) seen.add(file);
    const result = call.result ?? '';
    const firstMentions = mentioned(result).filter(file => !seen.has(file));
    for (const file of mentioned(result)) seen.add(file);
    if (call.causalloom) {
      const locations = [...result.matchAll(LOCATION_RE)].map(match => ({ file: (match[1] ?? match[3]).replace(/^\.\//, ''), line: Number(match[2] ?? match[4]) }));
      const cited = (findings ?? []).some(finding => locations.some(location => location.file === finding.file && Math.abs(location.line - Number(finding.line)) <= 3));
      const followed = [...new Set(firstMentions)].filter(file => calls.slice(position + 1).some(later => later.input.includes(file)));
      call.used = cited || followed.length > 0;
      call.usedBecause = [...(cited ? ['a finding is at a location it named'] : []), ...(followed.length ? [`later calls opened ${followed.slice(0, 5).join(', ')}, first named here`] : [])];
      const citedUnchanged = (findings ?? []).some(finding => !changed.has(finding.file) && locations.some(location => location.file === finding.file && Math.abs(location.line - Number(finding.line)) <= 3));
      const followedUnchanged = followed.filter(file => !changed.has(file));
      call.usedBeyondDiff = citedUnchanged || followedUnchanged.length > 0;
    }
    delete call.result;
  }
  return calls.map(({ id, ...rest }) => rest);
}

/**
 * Tool calls that reach outside the case repository: absolute paths other than the repository
 * and the system temp directory, parent-directory escapes, and references to the evaluation's
 * own files. Recorded with every run so answer leakage can be checked; a non-empty list needs
 * a person to look at the transcript.
 */
export function outsideAccess(stdout, repo) {
  const flagged = [];
  for (const call of toolCalls(stdout)) {
    if (call.name.startsWith('mcp__')) continue; // the MCP server is rooted at the repository
    const values = Object.values(call.input ?? {}).filter(value => typeof value === 'string');
    const text = values.join('\n');
    // Absolute paths: a "/" at the start of a token (after whitespace, a quote, "=", ">", "<" or "(").
    const absolute = [...text.matchAll(/(?:^|[\s'"=<>(])(\/[^\s'"`;|&)]*)/g)].map(match => match[1]);
    const outside = absolute.filter(item => item !== '/dev/null' && item !== repo && !item.startsWith(`${repo}/`));
    if (outside.length || /(?:^|[\s'"/])\.\.(?:\/|$|\s)/.test(text) || /causalloom|cases(?:-extended)?\.mjs|llm-review|scratchpad/i.test(text)) flagged.push({ tool: call.name, outside, input: text.slice(0, 300) });
  }
  return flagged;
}

function agentReport(stdout) {
  const parsed = finalResult(stdout);
  if (!parsed) return null;
  const byTool = {};
  for (const call of toolCalls(stdout)) byTool[call.name] = (byTool[call.name] ?? 0) + 1;
  return { costUsd: parsed.total_cost_usd ?? null, models: parsed.modelUsage ? Object.keys(parsed.modelUsage) : null, isError: parsed.is_error ?? null, subtype: parsed.subtype ?? null, durationApiMs: parsed.duration_api_ms ?? null, permissionDenials: parsed.permission_denials?.length ?? null, toolCalls: Object.keys(byTool).length ? byTool : null };
}

function spawnShell(command, cwd, timeoutMs) {
  return new Promise(resolve => {
    const child = spawn('/bin/sh', ['-c', command], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', timedOut = false;
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.on('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr, timedOut }); });
  });
}

const sumTokens = usage => usage ? (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) : null;
const mean = values => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;

/** Files whose head content differs from base (added, modified or deleted by the case's change). */
export function changedFilesOf(testCase) {
  const files = new Set([...Object.keys(testCase.base ?? {}), ...Object.keys(testCase.head ?? {})]);
  return [...files].filter(file => file in (testCase.head ?? {}) && (testCase.head[file] !== (testCase.base ?? {})[file])).sort();
}

/** Per-condition, per-case and negative-case summaries of a set of runs. */
export function summarizeRuns(runs, conditions, cases) {
  const block = selected => {
    const scored = selected.filter(run => run.score);
    const costs = selected.map(run => run.agent?.costUsd).filter(value => typeof value === 'number');
    return {
      runs: selected.length,
      strict: aggregate(scored.map(run => run.score), 'strict'),
      lenient: aggregate(scored.map(run => run.score), 'lenient'),
      adjudicated: aggregate(scored.map(run => run.score), 'adjudicated'),
      pendingAdjudication: scored.reduce((sum, run) => sum + run.score.pendingAdjudication, 0),
      parseFailures: selected.length - scored.length,
      timeouts: selected.filter(run => run.timedOut).length,
      meanWallMs: Math.round(mean(selected.map(run => run.wallMs)) ?? 0),
      meanTokens: (value => value === null ? null : Math.round(value))(mean(selected.map(run => sumTokens(run.usage)).filter(value => value !== null))),
      totalCostUsd: costs.length ? Number(costs.reduce((a, b) => a + b, 0).toFixed(4)) : null,
      runsModifyingRepository: selected.filter(run => run.repositoryModified).length,
      runsWithOutsideAccess: selected.filter(run => run.outsideAccess?.length).length,
      runsUsingCausalLoom: selected.filter(run => Object.keys(run.agent?.toolCalls ?? {}).some(name => name.startsWith('mcp__causalloom'))).length,
      meanToolCalls: (value => value === null ? null : Number(value.toFixed(1)))(mean(selected.filter(run => run.agent?.toolCalls !== undefined).map(run => Object.values(run.agent.toolCalls ?? {}).reduce((a, b) => a + b, 0)))),
      causalloomCalls: selected.reduce((sum, run) => sum + (run.toolTrace ?? []).filter(call => call.causalloom).length, 0),
      causalloomCallsUsed: selected.reduce((sum, run) => sum + (run.toolTrace ?? []).filter(call => call.causalloom && call.used).length, 0),
      runsWithUsefulAdoption: selected.filter(run => (run.toolTrace ?? []).some(call => call.causalloom && call.used)).length,
      causalloomCallsUsedBeyondDiff: selected.reduce((sum, run) => sum + (run.toolTrace ?? []).filter(call => call.causalloom && call.usedBeyondDiff).length, 0),
      defectFileRetrieval: (items => items.length ? Number((items.filter(item => item.touched).length / items.length).toFixed(3)) : null)(selected.flatMap(run => run.defectFilesTouched ?? []))
    };
  };
  const recallFor = (selected, kind) => {
    const relevant = selected.filter(run => run.score && (cases.find(item => item.id === run.case)?.kinds ?? []).includes(kind));
    const defects = relevant.reduce((sum, run) => sum + run.score.tp + run.score.fn, 0);
    return defects ? { runs: relevant.length, defects, found: relevant.reduce((sum, run) => sum + run.score.tp, 0), recall: Number((relevant.reduce((sum, run) => sum + run.score.tp, 0) / defects).toFixed(3)) } : null;
  };
  const kinds = [...new Set(cases.flatMap(item => item.kinds ?? []))].filter(kind => kind !== 'negative').sort();
  const negative = new Set(cases.filter(item => item.defects.length === 0).map(item => item.id));
  return {
    byCondition: Object.fromEntries(conditions.map(condition => [condition, block(runs.filter(run => run.condition === condition))])),
    strictRecallByKind: Object.fromEntries(conditions.map(condition => [condition, Object.fromEntries(kinds.map(kind => [kind, recallFor(runs.filter(run => run.condition === condition), kind)]).filter(([, value]) => value))])),
    byCase: Object.fromEntries(cases.map(item => [item.id, Object.fromEntries(conditions.map(condition => {
      const selected = runs.filter(run => run.case === item.id && run.condition === condition);
      return [condition, { attempts: selected.map(run => run.score ? { tp: run.score.tp, fp: run.score.fp, fn: run.score.fn, pending: run.score.pendingAdjudication } : 'unparsed'), detected: item.defects.map(defect => ({ defect: defect.id, strictHits: selected.filter(run => run.score?.matched.includes(defect.id)).length, of: selected.length })) }];
    }))])),
    negativeCases: Object.fromEntries(conditions.map(condition => {
      const selected = runs.filter(run => negative.has(run.case) && run.condition === condition && run.score);
      return [condition, { runs: selected.length, findingsReported: selected.reduce((sum, run) => sum + run.findingsReported, 0), runsWithAnyFinding: selected.filter(run => run.findingsReported > 0).length }];
    }))
  };
}

export async function runEvaluation({ agentCmd, conditions = ['A', 'B', 'C'], caseIds = null, repeat = 1, out = 'llm-eval-results', timeoutSeconds = 900, parallel = 1, findingsVia = 'file', adjudications = null, causalloomCli = CLI, label = null, log = () => {} }) {
  const cases = REVIEW_CASES.filter(item => !caseIds || caseIds.includes(item.id));
  await mkdir(out, { recursive: true });
  const jobs = [];
  for (let attempt = 1; attempt <= repeat; attempt++) for (const testCase of cases) for (const condition of conditions) jobs.push({ testCase, condition, attempt });
  const runs = [];
  const runOne = async ({ testCase, condition, attempt }) => {
    const scratch = await mkdtemp(path.join(os.tmpdir(), 'llm-eval-'));
    try {
      const { root, defects } = await materializeCase(testCase, scratch);
      const promptFile = path.join(scratch, 'prompt.txt');
      const outputFile = path.join(scratch, 'findings.json');
      const mcpConfig = path.join(scratch, 'mcp.json');
      const prompt = `${promptFor(testCase, condition, { findingsVia })}${findingsVia === 'file' ? `\nFindings file: ${outputFile}` : ''}\n`;
      await writeFile(promptFile, prompt);
      // Each run gets its own CausalLoom cache, so no run sees state from another.
      await writeFile(mcpConfig, JSON.stringify({ mcpServers: ['A', 'Ax'].includes(condition) ? {} : { causalloom: { command: process.execPath, args: [causalloomCli, 'mcp', root, '--tools=all'], env: { CAUSALLOOM_CACHE_DIR: path.join(scratch, 'cache') } } } }, null, 2));
      const values = { repo: root, prompt_file: promptFile, prompt, output_file: outputFile, mcp_config: mcpConfig, causalloom_cli: causalloomCli, condition };
      const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
      // {name} is shell-quoted; {name:raw} is inserted as is (for values embedded in other quoting, e.g. TOML).
      const command = agentCmd.replace(/\{(repo|prompt_file|prompt|output_file|mcp_config|causalloom_cli|condition)(:raw)?\}/g, (_, key, raw) => raw ? String(values[key]) : quote(values[key]));
      const started = performance.now();
      const child = await spawnShell(command, root, timeoutSeconds * 1000);
      const wallMs = Math.round(performance.now() - started);
      const findings = await readFindings(outputFile, child.stdout);
      // Interpreter caches (__pycache__, *.pyc) appear when a run executes Python; they are not edits by the agent.
      const changes = git(root, ['status', '--porcelain', '--untracked-files=all']).split('\n').filter(Boolean).map(line => line.slice(3));
      const edits = changes.filter(file => !/(?:^|\/)__pycache__\/|\.pyc$/.test(file));
      const score = findings ? scoreFindings(findings, defects, { caseId: testCase.id, adjudications }) : null;
      const run = {
        case: testCase.id, condition, attempt, wallMs, exitCode: child.status, timedOut: child.timedOut,
        findingsReported: findings?.length ?? null, parseFailure: findings === null, repositoryModified: edits.length > 0, repositoryChanges: changes.slice(0, 50),
        usage: extractUsage(child.stdout), agent: agentReport(child.stdout), outsideAccess: outsideAccess(child.stdout, root), score, findings
      };
      run.toolTrace = toolTrace(child.stdout, findings ?? [], { changedFiles: changedFilesOf(testCase) });
      // Retrieval: did any tool call (input or a CausalLoom result) touch the file of each defect?
      run.defectFilesTouched = defects.map(defect => ({ defect: defect.id, file: defect.file, touched: run.toolTrace.some(call => call.input.includes(defect.file)) }));
      log(`${testCase.id} ${condition}#${attempt}: ${score ? `strict ${score.tp} TP / ${score.fp} FP / ${score.fn} FN, ${score.pendingAdjudication} to adjudicate` : 'no parseable findings'} in ${wallMs} ms${run.agent?.costUsd != null ? `, $${run.agent.costUsd.toFixed(3)}` : ''}`);
      await writeFile(path.join(out, `${testCase.id}.${condition}.${attempt}.json`), JSON.stringify({ ...run, prompt, stdout: child.stdout.length <= 4000000 ? child.stdout : child.stdout.slice(-4000000), stderrTail: child.stderr.slice(-4000) }, null, 2));
      return run;
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  };
  let next = 0;
  const worker = async () => { while (next < jobs.length) { const job = jobs[next++]; runs.push(await runOne(job)); } };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(parallel, jobs.length)) }, worker));
  runs.sort((a, b) => a.case.localeCompare(b.case) || a.condition.localeCompare(b.condition) || a.attempt - b.attempt);
  const summary = {
    schema: 'causalloom.llm-review-eval.v2', label, agentCmd, conditions, cases: cases.map(item => ({ id: item.id, kinds: item.kinds ?? [], defects: item.defects.map(defect => defect.id) })), repeat,
    scoring: 'strict = location within 3 lines of a defect span AND every mechanism concept group named; lenient also counts partial mechanism matches; adjudicated applies human decisions and is reported only for runs with none pending',
    ...summarizeRuns(runs, conditions, cases),
    note: 'Small synthetic repositories written for this evaluation; numbers describe behaviour on these cases only. Report the agent, model and date alongside these numbers.'
  };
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
    else if (args[i] === '--parallel') options.parallel = Number(args[++i]);
    else if (args[i] === '--findings-via') options.findingsVia = args[++i];
    else if (args[i] === '--causalloom-cli') options.causalloomCli = path.resolve(args[++i]);
    else if (args[i] === '--label') options.label = args[++i];
    else if (args[i] === '--adjudications') options.adjudications = loadAdjudications(JSON.parse(await readFile(args[++i], 'utf8')));
  }
  if (!options.agentCmd) { console.error('usage: harness.mjs --agent-cmd "<command template>" [--conditions A,B,C] [--cases ids] [--repeat n] [--parallel n] [--findings-via file|final-message] [--causalloom-cli path] [--adjudications file] [--out dir]'); process.exit(2); }
  const { summary } = await runEvaluation({ ...options, log: line => process.stderr.write(`${line}\n`) });
  console.log(JSON.stringify(summary, null, 2));
}
