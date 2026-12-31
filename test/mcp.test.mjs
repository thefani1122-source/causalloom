/**
 * End-to-end tests of the MCP server over stdio, on a real Git repository:
 * the review workflow through the engine tools, argument validation, bounded
 * responses, pagination and cancellation.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoWithChange } from './fixtures/change-repo.mjs';

const SERVER = fileURLToPath(new URL('../src/mcp-server.mjs', import.meta.url));

function startServer(root, cacheDir) {
  const child = spawn(process.execPath, [SERVER, root, '--tools=all'], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, CAUSALLOOM_CACHE_DIR: cacheDir } });
  const responses = new Map();
  const waiters = new Map();
  let buffer = '';
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      const message = JSON.parse(line); // stdout must carry JSON-RPC only
      responses.set(message.id, message);
      waiters.get(message.id)?.(message);
    }
  });
  let nextId = 1;
  const write = messages => child.stdin.write(messages.map(message => JSON.stringify(message)).join('\n') + '\n');
  const wait = id => responses.has(id) ? Promise.resolve(responses.get(id)) : new Promise(resolve => waiters.set(id, resolve));
  const request = (method, params) => { const id = nextId++; write([{ jsonrpc: '2.0', id, method, params }]); return wait(id); };
  const call = async (name, args = {}) => {
    const response = await request('tools/call', { name, arguments: args });
    assert.ok(response.result, `tools/call ${name} returned a JSON-RPC error: ${JSON.stringify(response.error)}`);
    return { isError: response.result.isError, text: response.result.content[0].text, data: response.result.isError ? null : JSON.parse(response.result.content[0].text) };
  };
  const stop = () => new Promise(resolve => { child.once('exit', resolve); child.stdin.end(); });
  return { child, request, call, write, wait, responses, stop, nextId: () => nextId++, stderr: () => stderr };
}

async function withServer(fn) {
  const root = await repoWithChange();
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'causalloom-mcp-cache-'));
  const server = startServer(root, cacheDir);
  try {
    await server.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    await fn(server, root);
  } finally {
    await server.stop();
    await rm(root, { recursive: true, force: true });
    await rm(cacheDir, { recursive: true, force: true });
  }
}

test('MCP review workflow: change set → units → context → impact → investigation → hypotheses → coverage', async () => {
  await withServer(async server => {
    const overview = await server.call('repository_overview');
    assert.equal(overview.isError, false);
    assert.equal(overview.data.files.byLanguage.typescript, 7);
    assert.equal(overview.data.git.branch, 'feature');
    assert.ok(Array.isArray(overview.data.adapters) && overview.data.adapters.length > 0);

    const change = await server.call('analyze_change', { base: 'main', head: 'HEAD' });
    assert.equal(change.isError, false, change.text);
    const { changeSetId } = change.data;
    assert.match(changeSetId, /^c\d+$/);
    assert.equal(change.data.comparison.base.mergeBaseUsed, true);
    assert.ok(change.data.units.length >= 2);
    assert.deepEqual([...change.data.suggestedOrder.units].sort(), change.data.units.map(unit => unit.id).sort());

    // Files view reports per-file hunk counts.
    const files = await server.call('list_changes', { changeSetId, view: 'files' });
    const billing = files.data.items.find(file => file.path === 'src/billing.ts');
    assert.ok(billing.hunks >= 2, `billing hunks: ${billing.hunks}`);
    assert.equal(files.data.items.find(file => file.path === 'src/strings.ts').oldPath, 'src/util/strings.ts');

    // Pagination is stable and complete.
    const first = await server.call('list_changes', { changeSetId, limit: 2 });
    assert.equal(first.data.items.length, 2);
    assert.equal(first.data.pagination.nextOffset, 2);
    const all = await server.call('list_changes', { changeSetId, limit: 200 });
    const second = await server.call('list_changes', { changeSetId, limit: 2, offset: 2 });
    assert.deepEqual(second.data.items, all.data.items.slice(2, 4));
    assert.equal(all.data.pagination.nextOffset, null);

    const interfaceChanged = await server.call('list_changes', { changeSetId, status: 'interface-changed' });
    const charge = interfaceChanged.data.items.find(symbol => symbol.name === 'charge');
    assert.ok(charge, JSON.stringify(interfaceChanged.data.items));

    // A bounded context packet for the changed symbol.
    const context = await server.call('get_context', { changeSetId, symbolIds: [charge.id], depth: 'direct', budgetChars: 6000 });
    assert.equal(context.isError, false, context.text);
    assert.ok(context.text.length <= 6000, `packet ${context.text.length} chars for a 6000 budget`);
    assert.ok(context.text.includes('currency'), 'the packet carries the changed source');
    // The budget is a hard limit on the text the client receives, at every depth, down to the minimum.
    for (const depth of ['symbol', 'direct', 'impact', 'investigation', 'architecture']) {
      for (const budgetChars of [2000, 3500]) {
        const unitPacket = await server.call('get_context', { changeSetId, unit: 'u1', depth, budgetChars });
        assert.equal(unitPacket.isError, false, unitPacket.text);
        assert.ok(unitPacket.text.length <= budgetChars, `${depth}/${budgetChars}: ${unitPacket.text.length} chars`);
        assert.equal(unitPacket.data.budget.usedChars, unitPacket.text.length);
      }
    }

    // Unchanged callers of the changed symbol.
    const impact = await server.call('change_impact', { changeSetId, symbolIds: [charge.id] });
    assert.equal(impact.isError, false, impact.text);
    assert.ok(impact.text.includes('src/orders.ts'), 'the unchanged caller in orders.ts is reported');

    const investigation = await server.call('investigate', { changeSetId, concern: 'api-compatibility', symbolIds: [charge.id] });
    assert.equal(investigation.isError, false, investigation.text);
    assert.match(investigation.data.verdict, /^none/);

    // Hypothesis records must be consistent with their evidence classes.
    const premature = await server.call('record_hypothesis', { changeSetId, title: 'Callers break on new param', status: 'reproduced', evidence: [{ class: 'static-derived', note: 'caller passes one argument', ref: 'src/orders.ts:3' }] });
    assert.equal(premature.isError, true);
    assert.match(premature.text, /runtime-verified/);
    const supported = await server.call('record_hypothesis', { changeSetId, title: 'Callers break on new param', file: 'src/orders.ts', line: 3, status: 'supported-by-static-evidence', evidence: [{ class: 'observed-source-fact', note: 'checkout calls charge(total) with one argument', ref: 'src/orders.ts:3' }] });
    assert.equal(supported.isError, false, supported.text);
    const id = supported.data.recorded.id;
    const reproduced = await server.call('record_hypothesis', { changeSetId, id, status: 'reproduced', evidence: [{ class: 'runtime-verified', note: 'tsc reports TS2554 at src/orders.ts:3', ref: 'npx tsc --noEmit' }] });
    assert.equal(reproduced.isError, false, reproduced.text);
    assert.equal(reproduced.data.recorded.history.length, 1);
    assert.deepEqual(reproduced.data.recorded.evidence.map(item => item.class), ['observed-source-fact', 'runtime-verified']);

    const coverage = await server.call('review_coverage', { changeSetId });
    assert.equal(coverage.isError, false, coverage.text);
    assert.ok(coverage.data.symbols.examined >= 1);
    assert.ok(coverage.data.symbols.examined < coverage.data.symbols.changed, 'unexamined symbols remain listed');
    assert.equal(coverage.data.hypotheses.byStatus.reproduced, 1);
    assert.ok(!coverage.data.unexamined.items.some(symbol => symbol.id === charge.id));
  });
});

test('MCP engine tools reject path traversal, unknown arguments and unknown handles', async () => {
  await withServer(async server => {
    const traversal = await server.call('read_source', { path: '../../etc/passwd', startLine: 1, endLine: 2 });
    assert.equal(traversal.isError, true);
    const unknownArg = await server.call('find_symbols', { query: 'charge', everything: true });
    assert.equal(unknownArg.isError, true);
    assert.match(unknownArg.text, /everything/);
    const badEnum = await server.call('symbol_relations', { symbolId: 's:nope', relation: 'friends' });
    assert.equal(badEnum.isError, true);
    const staleHandle = await server.call('list_changes', { changeSetId: 'c999' });
    assert.equal(staleHandle.isError, true);
    const read = await server.call('read_source', { path: 'src/billing.ts', startLine: 1, endLine: 3 });
    assert.equal(read.isError, false, read.text);
    assert.equal(read.data.evidence, 'observed-source-fact');
    assert.match(read.data.fileSha256, /^[0-9a-f]{64}$/);
    const found = await server.call('find_symbols', { query: 'charge', limit: 1 });
    assert.equal(found.data.items.length, 1);
  });
});

test('MCP cancellation of a queued request suppresses its response without blocking later requests', async () => {
  await withServer(async server => {
    const slow = server.nextId();
    const cancelled = server.nextId();
    const after = server.nextId();
    // One write: the cancellation is read before the cancelled request starts.
    server.write([
      { jsonrpc: '2.0', id: slow, method: 'tools/call', params: { name: 'analyze_change', arguments: { base: 'main', head: 'HEAD' } } },
      { jsonrpc: '2.0', id: cancelled, method: 'tools/call', params: { name: 'repository_overview', arguments: {} } },
      { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: cancelled, reason: 'test' } },
      { jsonrpc: '2.0', id: after, method: 'tools/list' }
    ]);
    const [slowResponse, afterResponse] = await Promise.all([server.wait(slow), server.wait(after)]);
    assert.equal(slowResponse.result.isError, false);
    assert.ok(afterResponse.result.tools.length >= 17);
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(server.responses.has(cancelled), false, 'no response for the cancelled request');
    assert.equal(server.stderr(), '', 'no diagnostics');
  });
});

test('review state survives a server process restart on the same change set', async () => {
  const root = await repoWithChange();
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'causalloom-mcp-restart-'));
  const init = server => server.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  try {
    const first = startServer(root, cacheDir);
    await init(first);
    const analysis = await first.call('analyze_change', { base: 'main', head: 'HEAD' });
    const unit = analysis.data.units[0].id;
    await first.call('get_context', { changeSetId: analysis.data.changeSetId, unit, depth: 'symbol' });
    const hypothesis = await first.call('record_hypothesis', { changeSetId: analysis.data.changeSetId, title: 'checkout passes one argument to charge', file: 'src/orders.ts', line: 3, status: 'candidate' });
    assert.equal(hypothesis.isError, false, hypothesis.text);
    first.child.kill('SIGKILL'); // no graceful shutdown: state must already be on disk
    await new Promise(resolve => first.child.once('exit', resolve));

    const second = startServer(root, cacheDir);
    try {
      await init(second);
      const again = await second.call('analyze_change', { base: 'main', head: 'HEAD' });
      assert.equal(again.data.reviewState.status, 'restored', again.text);
      const coverage = await second.call('review_coverage', { changeSetId: again.data.changeSetId });
      assert.deepEqual(coverage.data.hypotheses.items.map(item => item.title), ['checkout passes one argument to charge']);
      assert.equal(coverage.data.units.find(item => item.id === unit).expanded, true);
      // A different comparison does not receive it.
      const other = await second.call('analyze_change', { base: 'main', head: 'main' });
      assert.equal(other.data.reviewState.status, 'none');
    } finally { await second.stop(); }
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('every MCP tool description says when to use it, what it returns, its uncertainty and the next call', async () => {
  const { CONCERNS } = await import('../src/investigate/concerns.mjs');
  await withServer(async server => {
    const { result } = await server.request('tools/list', {});
    assert.equal(result.tools.length, 22, 'five compact tools and seventeen review tools');
    for (const tool of result.tools.slice(5)) {
      for (const part of ['Use when:', 'Returns:', 'Uncertainty:', 'Next:']) assert.ok(tool.description.includes(part), `${tool.name} lacks "${part}"`);
      assert.ok(tool.description.length < 1500, `${tool.name} description is ${tool.description.length} chars`);
    }
    const investigateTool = result.tools.find(tool => tool.name === 'investigate');
    for (const concern of CONCERNS) assert.ok(investigateTool.description.includes(concern), `investigate description does not name ${concern}`);
    assert.deepEqual(investigateTool.inputSchema.properties.concern.enum, CONCERNS);
  });
});
