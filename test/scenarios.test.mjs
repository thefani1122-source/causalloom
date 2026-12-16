/**
 * Required scenarios not covered elsewhere:
 * - a large multi-package change stays bounded and is decomposed by package;
 * - the documented Claude Code workflow names only tools that exist, and covers the context tools;
 * - the reviewer can reject a hypothesis, and nothing in coverage or state acts as a gate.
 * (Field, async, semantic, review-state, concurrency and packet-budget scenarios have their own files.)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Engine } from '../src/engine.mjs';
import { INTEL_TOOLS, IntelTools, MAX_RESPONSE_CHARS, validateIntelArgs } from '../src/mcp/intel-tools.mjs';
import { git, write } from './fixtures/change-repo.mjs';

const call = (tools, name, args) => tools.call(name, validateIntelArgs(name, args));

async function monorepo() {
  const root = await mkdtemp(path.join(tmpdir(), 'causalloom-mono-'));
  const base = { 'package.json': JSON.stringify({ name: 'mono', private: true, workspaces: ['packages/*'] }) };
  base['packages/core/package.json'] = JSON.stringify({ name: '@mono/core', main: 'src/index.ts' });
  base['packages/core/src/index.ts'] = "export interface Account { userId: string; plan: string }\nexport function loadAccount(id: string): Account { return { userId: id, plan: 'free' }; }\n";
  for (const pkg of ['api', 'web', 'jobs']) {
    base[`packages/${pkg}/package.json`] = JSON.stringify({ name: `@mono/${pkg}`, main: 'src/index.ts', dependencies: { '@mono/core': '*' } });
    for (let i = 0; i < 40; i++) {
      base[`packages/${pkg}/src/m${i}.ts`] = `import { loadAccount } from '../../core/src/index';\nexport function ${pkg}${i}(id: string): string {\n  const account = loadAccount(id);\n  return account.userId + '-${i}';\n}\n`;
    }
  }
  await write(root, base);
  git(root, ['init', '-qb', 'main']);
  git(root, ['config', 'user.email', 'test@example.invalid']);
  git(root, ['config', 'user.name', 'CausalLoom test']);
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'base']);
  // The change: userId → accountId in core and in every consumer of api and web; jobs is left behind.
  const head = { 'packages/core/src/index.ts': "export interface Account { accountId: string; plan: string }\nexport function loadAccount(id: string): Account { return { accountId: id, plan: 'free' }; }\n" };
  for (const pkg of ['api', 'web']) for (let i = 0; i < 40; i++) head[`packages/${pkg}/src/m${i}.ts`] = base[`packages/${pkg}/src/m${i}.ts`].replace('account.userId', 'account.accountId');
  await write(root, head);
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'rename userId']);
  return root;
}

test('a large multi-package change is decomposed, bounded, and points at the package left behind', async () => {
  const root = await monorepo();
  const cacheDir = await mkdtemp(path.join(tmpdir(), 'causalloom-mono-cache-'));
  try {
    const tools = new IntelTools(new Engine(root, { cacheDir, semantic: { languages: [] } }));
    const started = performance.now();
    const analysis = await call(tools, 'analyze_change', { base: 'HEAD~1', head: 'HEAD' });
    const ms = performance.now() - started;
    assert.equal(analysis.error, undefined, JSON.stringify(analysis).slice(0, 300));
    assert.ok(JSON.stringify(analysis).length <= MAX_RESPONSE_CHARS);
    assert.ok(ms < 60_000, `analyze_change took ${Math.round(ms)} ms`);
    assert.ok(analysis.units.length >= 2, 'split into several review units');
    const field = analysis.behaviourSignals.fields.items.find(item => item.field.endsWith('Account.userId'));
    assert.ok(field, JSON.stringify(analysis.behaviourSignals.fields));
    assert.equal(field.change, 'renamed');
    assert.equal(field.newName, 'accountId');
    assert.ok(field.referencesInUnchangedFiles >= 40, 'the 40 jobs files still read userId');
    assert.ok(analysis.behaviourSignals.fields.items.length <= 12);
    // Listing pages through 81 changed files; context stays inside its budget.
    const page = await call(tools, 'list_changes', { changeSetId: analysis.changeSetId, view: 'files', limit: 20 });
    assert.equal(page.items.length, 20);
    assert.ok(page.pagination.total >= 81 && page.pagination.nextOffset === 20);
    const context = await call(tools, 'get_context', { changeSetId: analysis.changeSetId, unit: analysis.units[0].id, depth: 'impact', budgetChars: 6000 });
    assert.ok(JSON.stringify(context).length <= 6000);
    const consumers = await call(tools, 'investigate', { changeSetId: analysis.changeSetId, concern: 'field-consumers', unit: analysis.units[0].id, limit: 30 });
    assert.ok(consumers.evidence.length <= 30);
    assert.ok(consumers.evidence.some(item => /packages\/jobs\//.test(JSON.stringify(item))), 'evidence names the unchanged jobs package');
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('the documented review workflows name only tools that exist and cover the context tools', () => {
  const names = new Set([...INTEL_TOOLS.map(tool => tool.name), 'review_repository', 'inspect_repository', 'list_causal_candidates', 'read_source_evidence', 'explain_function', 'investigate_finding']);
  for (const file of ['integrations/claude/commands/causalloom-pr-review.md', 'integrations/codex/AGENTS.md']) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    const mentioned = new Set([...text.matchAll(/`([a-z_]+)(?: \{[^`]*\})?`/g)].map(match => match[1]).filter(name => name.includes('_') && !name.startsWith('causalloom')));
    for (const name of mentioned) if (/^(?:repository|analyze|list|get|change|investigate|symbol|find|read|record|review|inspect|explain)_/.test(name)) assert.ok(names.has(name), `${file} names ${name}, which is not a tool`);
    for (const required of ['analyze_change', 'get_context', 'change_impact', 'investigate', 'read_source', 'record_hypothesis', 'review_coverage']) assert.ok(text.includes(required), `${file} does not mention ${required}`);
    assert.match(text, /optional|skip/i, `${file} says the tools are optional`);
  }
});

test('the reviewer can reject a hypothesis; coverage and state never act as a gate', async () => {
  const root = await monorepo();
  try {
    const tools = new IntelTools(new Engine(root, { cacheDir: false, semantic: { languages: [] } }));
    const analysis = await call(tools, 'analyze_change', { base: 'HEAD~1', head: 'HEAD' });
    const suspected = await call(tools, 'record_hypothesis', { changeSetId: analysis.changeSetId, title: 'jobs still reads userId', file: 'packages/jobs/src/m0.ts', line: 4, status: 'candidate' });
    const rejected = await call(tools, 'record_hypothesis', { changeSetId: analysis.changeSetId, id: suspected.recorded.id, status: 'disproven', evidence: [{ class: 'llm-hypothesis', note: 'jobs is deployed from a pinned core release; out of scope for this change' }] });
    assert.equal(rejected.recorded.status, 'disproven');
    assert.deepEqual(rejected.recorded.history.map(item => item.status), ['candidate']);
    const coverage = await call(tools, 'review_coverage', { changeSetId: analysis.changeSetId });
    assert.equal(coverage.hypotheses.byStatus.disproven, 1);
    const text = JSON.stringify(coverage);
    assert.doesNotMatch(text, /"(?:passed|failed|approved|blocking|gate|verdict|mergeable)"\s*:/i, 'no pass/fail or approval field');
    assert.match(coverage.meaning ?? text, /not mean|not a pass|map/i);
  } finally { await rm(root, { recursive: true, force: true }); }
});
