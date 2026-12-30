import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { analyzeFiles, explainFunction, counterfactual, compileContext, traceCausality } from '../src/index.mjs';

const unsafe = `
export async function createProfile(req, db) {
  const payload = req.body;
  await db.users.insert(payload);
  return { ok: true };
}
`;

const guarded = `
export async function createProfile(req, db) {
  const payload = req.body;
  if (!validateProfile(payload)) throw new Error('invalid');
  await db.users.insert(payload);
  return { ok: true };
}
`;

const sanitized = `
export async function createProfile(req, db) {
  const payload = req.body;
  const clean = ProfileSchema.parse(payload);
  await db.users.insert(clean);
  return { ok: true };
}
`;

const findings = result => result.findings;
const kinds = result => [...result.graph.nodes.values()].filter(node => node.type === 'atom').map(node => node.kind);

test('indexes functions, parameters and source-backed behavior atoms', () => {
  const result = analyzeFiles({ 'src/users.ts': unsafe });
  assert.equal(result.inventory.files, 1);
  assert.equal(result.inventory.functions, 1);
  assert.ok(result.inventory.atoms >= 5);
  assert.equal(result.inventory.semanticProgram, true);
  const explain = explainFunction(result, 'createProfile');
  assert.equal(explain.status, 'resolved');
  assert.ok(explain.atoms.some(atom => atom.kind === 'source'));
  assert.ok(explain.atoms.some(atom => atom.kind === 'effect'));
  assert.ok(explain.atoms.every(atom => atom.evidence.basis === 'typescript-ast'));
});

test('finds an unguarded request-input-to-database-effect candidate with a traceable path', () => {
  const result = analyzeFiles({ 'src/users.ts': unsafe });
  assert.equal(findings(result).length, 1);
  assert.equal(findings(result)[0].severity, 'high');
  assert.equal(findings(result)[0].status, 'candidate');
  assert.equal(findings(result)[0].kind, 'untrusted-input-to-effect');
  assert.deepEqual(findings(result)[0].path.map(step => step.kind), ['source', 'binding', 'effect']);
  assert.equal(findings(result)[0].source.file, 'src/users.ts');
  assert.equal(findings(result)[0].sink.file, 'src/users.ts');
  assert.match(findings(result)[0].limitation, /not proof/i);
});

test('recognizes a fail-closed validation on the exact value that reaches the effect', () => {
  const result = analyzeFiles({ 'src/users.ts': guarded });
  assert.equal(findings(result).length, 1);
  assert.equal(findings(result)[0].severity, 'review');
  assert.equal(findings(result)[0].statusDetail, 'guard-candidate');
  assert.ok(findings(result)[0].gates.length > 0);
  const claim = [...result.graph.nodes.values()].find(node => node.type === 'causal-claim');
  const gate = claim.gates[0];
  assert.ok(result.graph.getIncoming(gate, 'PASSES_THROUGH').length > 0);
  assert.ok(result.graph.getOutgoing(gate, 'GATES_EFFECT').length > 0);
});

test('does not mistake a parse-named transformation for a proven security guard', () => {
  const result = analyzeFiles({ 'src/users.ts': sanitized });
  assert.equal(findings(result).length, 1);
  assert.equal(findings(result)[0].severity, 'high');
  assert.equal(findings(result)[0].gates.length, 0);
  assert.ok(kinds(result).includes('binding'));
  assert.ok(!kinds(result).includes('validation-gate'));
});

test('guarding request body does not guard a separate request query value', () => {
  const result = analyzeFiles({ 'src/users.ts': `
    export async function update(req, db) {
      const body = req.body;
      const filter = req.query;
      if (!validateBody(body)) throw new Error('invalid body');
      await db.users.update(filter);
    }
  ` });
  assert.equal(findings(result).length, 1);
  assert.equal(findings(result)[0].source.excerpt, 'req.query');
  assert.equal(findings(result)[0].gates.length, 0);
});

test('validation of one object field does not guard a sibling field', () => {
  const result = analyzeFiles({ 'src/users.ts': `
    export async function update(req, db) {
      const body = req.body;
      if (!validateEmail(body.email)) throw new Error('invalid email');
      await db.users.insert({ email: body.email, role: body.role });
    }
  ` });
  assert.equal(result.findings.length, 2);
  const email = result.findings.find(finding => finding.path.some(step => step.label === 'field:email'));
  const role = result.findings.find(finding => finding.path.some(step => step.label === 'field:role'));
  assert.ok(email, 'the validated email field should retain its own projection');
  assert.ok(role, 'the unvalidated role field should remain a separate projection');
  assert.equal(email.statusDetail, 'guard-candidate');
  assert.equal(role.statusDetail, 'unguarded-candidate');
  assert.equal(role.source.excerpt, 'req.body', 'the finding should retain its external source origin');
});

test('object destructuring preserves field-level provenance', () => {
  const result = analyzeFiles({ 'src/users.ts': `
    export async function update(req, db) {
      const { email, role } = req.body;
      if (!validateEmail(email)) throw new Error('invalid email');
      await db.users.insert({ email, role });
    }
  ` });
  assert.equal(result.findings.length, 2);
  const guarded = result.findings.find(finding => finding.statusDetail === 'guard-candidate');
  const unguarded = result.findings.find(finding => finding.statusDetail === 'unguarded-candidate');
  assert.ok(guarded);
  assert.ok(unguarded);
  assert.ok(unguarded.path.some(step => step.label === 'field:role'));
  assert.equal(unguarded.source.excerpt, 'req.body');
});

test('nested destructuring tracks the nested field path', () => {
  const result = analyzeFiles({ 'src/users.ts': `
    export async function update(req, db) {
      const { profile: { displayName, role } } = req.body;
      if (!validateName(displayName)) throw new Error('invalid name');
      await db.users.insert({ displayName, role });
    }
  ` });
  assert.equal(result.findings.length, 2);
  assert.ok(result.findings.some(finding => finding.statusDetail === 'guard-candidate'));
  assert.ok(result.findings.some(finding => finding.statusDetail === 'unguarded-candidate'));
});

test('renamed destructuring retains the original property identity', () => {
  const result = analyzeFiles({ 'src/users.ts': `
    export async function update(req, db) {
      const { email: address, role: permission } = req.body;
      if (!validateEmail(address)) throw new Error('invalid email');
      await db.users.insert({ address, permission });
    }
  ` });
  assert.equal(result.findings.length, 2);
  assert.ok(result.findings.some(finding => finding.statusDetail === 'guard-candidate'));
  const unguarded = result.findings.find(finding => finding.statusDetail === 'unguarded-candidate');
  assert.ok(unguarded.path.some(step => step.label === 'field:role'));
  assert.equal(unguarded.source.excerpt, 'req.body');
});

test('object rest remains tainted as an unknown property set', () => {
  const result = analyzeFiles({ 'src/users.ts': `
    export async function update(req, db) {
      const { email, ...rest } = req.body;
      if (!validateEmail(email)) throw new Error('invalid email');
      await db.users.insert(rest);
    }
  ` });
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].statusDetail, 'unguarded-candidate');
  assert.ok(result.findings[0].path.some(step => step.label === 'field:*'));
  assert.equal(result.findings[0].source.excerpt, 'req.body');
});

test('compound fail-closed OR of invalid checks proves every validator on the continuation path', () => {
  const result = analyzeFiles({ 'src/users.ts': `
    export async function update(req, db) {
      const body = req.body;
      if (!validateEmail(body.email) || !validateRole(body.role)) throw new Error('invalid');
      await db.users.insert({ email: body.email, role: body.role });
    }
  ` });
  assert.equal(result.findings.length, 2);
  assert.ok(result.findings.every(finding => finding.statusDetail === 'guard-candidate'));
});

test('compound AND of invalid checks does not falsely prove either validator', () => {
  const result = analyzeFiles({ 'src/users.ts': `
    export async function update(req, db) {
      const body = req.body;
      if (!validateEmail(body.email) && !validateRole(body.role)) throw new Error('invalid');
      await db.users.insert({ email: body.email, role: body.role });
    }
  ` });
  assert.equal(result.findings.length, 2);
  assert.ok(result.findings.every(finding => finding.statusDetail === 'unguarded-candidate'));
});

test('positive AND guards both values only on the successful branch', () => {
  const result = analyzeFiles({ 'src/users.ts': `
    export async function update(req, db) {
      const body = req.body;
      if (validateEmail(body.email) && authorizeRole(body.role)) {
        await db.users.insert({ email: body.email, role: body.role });
      } else {
        throw new Error('denied');
      }
    }
  ` });
  assert.equal(result.findings.length, 2);
  assert.ok(result.findings.every(finding => finding.statusDetail === 'guard-candidate'));
});

test('positive OR does not imply that either individual validator passed', () => {
  const result = analyzeFiles({ 'src/users.ts': `
    export async function update(req, db) {
      const body = req.body;
      if (validateEmail(body.email) || authorizeRole(body.role)) {
        await db.users.insert({ email: body.email, role: body.role });
      } else {
        throw new Error('denied');
      }
    }
  ` });
  assert.equal(result.findings.length, 2);
  assert.ok(result.findings.every(finding => finding.statusDetail === 'unguarded-candidate'));
});

test('compound checks preserve guard inference alongside unrelated boolean conditions', () => {
  const result = analyzeFiles({ 'src/users.ts': `
    export async function update(req, db) {
      const body = req.body;
      if (!validateEmail(body.email) || req.query.forceReject) throw new Error('invalid');
      await db.users.insert(body.email);
    }
  ` });
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].statusDetail, 'guard-candidate');
});

test('does not merge tainted state from a branch that throws', () => {
  const result = analyzeFiles({ 'src/users.ts': `
    export async function update(req, db) {
      let payload = req.body;
      if (validatePayload(payload)) {
        payload = { fixed: true };
      } else {
        throw new Error('invalid');
      }
      await db.users.insert(payload);
    }
  ` });
  assert.equal(result.findings.length, 0);
});

test('switch break is not treated as a fail-closed function exit', () => {
  const result = analyzeFiles({ 'src/users.ts': `
    export async function update(req, db, mode) {
      const payload = req.body;
      if (validatePayload(payload)) {
        switch (mode) {
          case 1: break;
          default: break;
        }
      } else {
        throw new Error('invalid');
      }
      await db.users.insert(payload);
    }
  ` });
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].statusDetail, 'guard-candidate');
});

test('same request field read at separate source locations keeps one origin for its guard', () => {
  const result = analyzeFiles({ 'src/users.ts': `
    export async function update(req, db) {
      if (!validateBody(req.body)) throw new Error('invalid');
      await db.users.insert(req.body);
    }
  ` });
  assert.equal(findings(result).length, 1);
  assert.equal(findings(result)[0].severity, 'review');
});

test('safeParse is only a guard when its success result is checked on a fail-closed path', () => {
  const result = analyzeFiles({ 'src/users.ts': `
    export async function create(req, db) {
      const parsed = ProfileSchema.safeParse(req.body);
      if (!parsed.success) throw new Error('invalid');
      await db.users.insert(parsed.data);
    }
  ` });
  assert.equal(findings(result).length, 1);
  assert.equal(findings(result)[0].severity, 'review');
  assert.ok(findings(result)[0].gates.length > 0);
});

test('keeps same-spelled local variables from unrelated scopes separate', () => {
  const result = analyzeFiles({ 'src/a.ts': `
    export function first(req, db) { const payload = req.body; return payload; }
    export function second(db) { const payload = 'trusted'; db.users.insert(payload); }
  ` });
  assert.equal(findings(result).length, 0);
});

test('resolves same-repository calls semantically and follows caller input into callee effects', () => {
  const result = analyzeFiles({
    'src/route.ts': `import { saveUser } from './service'; export async function route(req, db) { return saveUser(req.body, db); }`,
    'src/service.ts': `export async function saveUser(data, db) { await db.users.insert(data); }`
  });
  assert.equal(findings(result).length, 1);
  assert.ok(findings(result)[0].path.some(step => step.edge === 'CALL_ARGUMENT'));
  assert.equal(findings(result)[0].sink.file, 'src/service.ts');
});

test('field projections preserve the original request source across function boundaries', () => {
  const result = analyzeFiles({
    'src/route.ts': `import { saveUser } from './service'; export async function route(req, db) { return saveUser(req.body, db); }`,
    'src/service.ts': `export async function saveUser(data, db) { await db.users.insert({ email: data.email, role: data.role }); }`
  });
  assert.equal(result.findings.length, 2);
  for (const finding of result.findings) {
    assert.equal(finding.source.file, 'src/route.ts');
    assert.equal(finding.source.excerpt, 'req.body');
    assert.equal(finding.sink.file, 'src/service.ts');
    assert.ok(finding.path.some(step => step.edge === 'CALL_ARGUMENT'));
    assert.ok(finding.path.some(step => step.kind === 'projection'));
  }
});

test('keeps unresolved same-name calls unlinked when compiler identity cannot choose a target', () => {
  const result = analyzeFiles({
    'src/a.ts': 'export function load() { return 1; }',
    'src/b.ts': 'export function load() { return 2; }',
    'src/c.ts': 'export function run() { return load(); }'
  });
  const unresolved = [...result.graph.nodes.values()].filter(node => node.type === 'atom' && node.kind === 'call' && node.label === 'load');
  assert.equal(unresolved.length, 1);
  assert.equal(unresolved[0].resolution, 'unresolved');
  assert.equal(result.graph.getOutgoing(unresolved[0].functionId, 'CALLS').length, 0);
});

test('does not treat comments, strings or unrelated JSON parsing as request sources', () => {
  const result = analyzeFiles({ 'src/safe.ts': `
    export function parseConfig(db) {
      // req.body is untrusted
      const note = 'request.json()';
      const value = JSON.parse(note);
      db.cache.insert(value);
    }
  ` });
  assert.equal(findings(result).length, 0);
});

test('does not classify SELECT queries as database writes but retains dynamic SQL as unknown-effect candidate', () => {
  const result = analyzeFiles({ 'src/db.ts': `
    export async function run(req, db) {
      const sql = req.body;
      await db.query('SELECT * FROM users WHERE id = ?', [sql]);
      await db.query(sql);
    }
  ` });
  assert.equal(findings(result).length, 1);
  assert.equal(findings(result)[0].severity, 'review');
});

test('does not treat a parse failure as successful understanding', () => {
  const result = analyzeFiles({ 'src/broken.ts': 'export function broken( {' });
  assert.equal(result.inventory.parseErrors, 1);
  assert.equal(result.diagnostics[0].certainty, 'observed');
  assert.equal(result.findings.length, 0);
});

test('snapshot changes when source changes and remains deterministic', () => {
  const a = analyzeFiles({ 'src/a.ts': 'export function a() { return 1; }' });
  const b = analyzeFiles({ 'src/a.ts': 'export function a() { return 2; }' });
  const again = analyzeFiles({ 'src/a.ts': 'export function a() { return 1; }' });
  assert.notEqual(a.snapshot, b.snapshot);
  assert.equal(a.snapshot, again.snapshot);
});

test('traces the complete source-to-effect path without treating it as runtime proof', () => {
  const result = analyzeFiles({ 'src/users.ts': unsafe });
  const claim = [...result.graph.nodes.values()].find(node => node.type === 'causal-claim');
  const trace = traceCausality(result, { sourceId: claim.source, sinkId: claim.sink });
  assert.equal(trace.status, 'candidate-path');
  assert.deepEqual(trace.steps.map(step => step.node.kind), ['source', 'binding', 'effect']);
  assert.equal(trace.steps[2].via.kind, 'REACHES_EFFECT');
});

test('counterfactual rejects unknown edge IDs instead of silently accepting them', () => {
  const result = analyzeFiles({ 'src/users.ts': guarded });
  const claim = [...result.graph.nodes.values()].find(node => node.type === 'causal-claim');
  const checked = counterfactual(result, { sourceId: claim.source, sinkId: claim.sink, removeEdgeIds: ['not-an-edge'] });
  assert.equal(checked.status, 'invalid-query');
  assert.equal(checked.changed, false);
});

test('compiles a full LLM context packet within its hard serialized character budget', () => {
  const files = { 'src/users.ts': unsafe };
  const result = analyzeFiles(files);
  const packet = compileContext(result, files, { symbol: 'createProfile', budgetChars: 2000 });
  assert.equal(packet.status, 'compiled');
  assert.equal(packet.source.length, 1);
  assert.match(packet.source[0].code, /db\.users\.insert/);
  assert.ok(packet.relationships.some(edge => edge.kind === 'REACHES_EFFECT'));
  assert.ok(packet.findings.length > 0);
  assert.ok(packet.unknowns.some(value => /runtime execution/i.test(value)));
  assert.ok(JSON.stringify(packet).length <= 2000);
});

test('truncates an oversized source context without exceeding the complete packet budget', () => {
  const code = `export function large(req, db) {\n const body = req.body;\n ${'const x = 1;\n'.repeat(2000)} db.users.insert(body);\n}`;
  const files = { 'src/large.ts': code };
  const result = analyzeFiles(files);
  const packet = compileContext(result, files, { symbol: 'large', budgetChars: 1800 });
  assert.equal(packet.status, 'compiled');
  assert.equal(packet.budget.truncated, true);
  assert.ok(JSON.stringify(packet).length <= 1800);
});

test('keeps distinct request body and query origins distinct', () => {
  const result = analyzeFiles({ 'src/input.ts': `
    export async function save(req, db) {
      const body = req.body;
      const filter = req.query;
      await db.records.insert(body);
      await db.audit.insert(filter);
    }
  ` });
  const sources = [...result.graph.nodes.values()].filter(node => node.type === 'atom' && node.kind === 'source');
  assert.equal(sources.length, 2);
  assert.equal(new Set(sources.map(source => source.id)).size, 2);
  assert.equal(findings(result).length, 2);
});

test('tracks tainted values captured by nested transaction callbacks', () => {
  const result = analyzeFiles({ 'src/route.ts': `
    export async function handle(req, db) {
      const payload = req.body;
      await db.transaction(async () => {
        await db.users.insert(payload);
      });
    }
  ` });
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].sink.file, 'src/route.ts');
  assert.ok(result.findings[0].path.some(step => step.kind === 'binding'));
});

test('captures closure state after later assignments rather than only at declaration time', () => {
  const result = analyzeFiles({ 'src/route.ts': `
    export async function handle(req, db) {
      let payload;
      const persist = async () => db.users.insert(payload);
      payload = req.body;
      await persist();
    }
  ` });
  assert.equal(result.findings.length, 1);
});

test('resolves overload calls to the executable implementation instead of reporting ambiguity', () => {
  const result = analyzeFiles({
    'src/service.ts': `
      export function save(value: string): Promise<void>;
      export function save(value: unknown): Promise<void> {
        return db.users.insert(value as object);
      }
    `,
    'src/route.ts': `import { save } from './service'; export function route(req) { return save(req.body); }`
  });
  assert.equal(result.inventory.unresolvedLocalImports, 0);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].sink.file, 'src/service.ts');
});

test('classifies findings from test fixtures separately from application findings', () => {
  const result = analyzeFiles({
    'src/route.ts': unsafe,
    'test/fixtures/bad.ts': unsafe.replaceAll('createProfile', 'fixtureRoute')
  });
  assert.equal(result.findings.filter(finding => finding.surface === 'application').length, 1);
  assert.equal(result.findings.filter(finding => finding.surface === 'test-or-fixture').length, 1);
});

test('reports unresolved local imports using compiler resolution rather than filename substring guesses', () => {
  const result = analyzeFiles({
    'src/route.ts': `import { save } from './missing'; export function route(req) { return save(req.body); }`
  });
  assert.equal(result.inventory.unresolvedLocalImports, 1);
});

test('resolves tsconfig path aliases and counts them as resolved project imports', () => {
  const result = analyzeFiles({
    'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } }),
    'src/service.ts': 'export function save(value) { db.users.insert(value); }',
    'src/route.ts': `import { save } from '@/service'; export function route(req) { return save(req.body); }`
  });
  assert.equal(result.inventory.unresolvedLocalImports, 0);
  assert.equal(result.findings.length, 1);
});

test('project-specific exact selectors extend source and effect vocabulary without executable plugins', () => {
  const result = analyzeFiles({ 'src/worker.ts': `
    export async function consume(ctx, kv) {
      const payload = ctx.message.payload;
      await kv.persist(payload);
    }
  ` }, { config: {
    sources: ['ctx.message.payload'],
    effects: [{ callee: 'kv.persist', kind: 'file-write', label: 'persist-message' }],
    invariants: [{ id: 'message-ownership', statement: 'A worker may only persist messages for its own tenant.', severity: 'critical' }]
  } });
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].sinkLabel, 'persist-message');
  assert.equal(result.findings[0].effect, 'file-write');
  assert.equal(result.projectConfig.invariants[0].id, 'message-ownership');
});

test('malformed project config is rejected instead of silently ignored', () => {
  assert.throws(() => analyzeFiles({ 'src/a.ts': 'export const x = 1;' }, { config: {
    effects: [{ callee: 'anything.run', kind: 'execute-arbitrary-code' }]
  } }), /effects\[0\]\.kind/);
});

test('does not connect an unresolved object method to an unrelated same-named local function', () => {
  const result = analyzeFiles({ 'src/routes.ts': `
    export function save(value, db) { return db.users.insert(value); }
    export function route(req, client) { return client.save(req.body); }
  ` });
  const save = [...result.graph.nodes.values()].find(node => node.type === 'function' && node.name === 'save');
  const route = [...result.graph.nodes.values()].find(node => node.type === 'function' && node.name === 'route');
  assert.ok(save && route);
  assert.equal(result.graph.getOutgoing(route.id, 'CALLS').some(edge => edge.to === save.id), false);
  assert.equal(result.findings.length, 0);
});

test('context packet carries project invariants and candidate provenance within the complete budget', () => {
  const files = { 'src/users.ts': unsafe };
  const result = analyzeFiles(files, {
    config: {
      schema: 'causalloom.project.v1',
      sources: [], effects: [],
      invariants: [{ id: 'tenant-boundary', statement: 'Every write is scoped to the authenticated tenant.', severity: 'critical' }]
    }
  });
  const packet = compileContext(result, files, { symbol: 'createProfile', budgetChars: 3000 });
  assert.equal(packet.status, 'compiled');
  assert.equal(packet.invariants[0].id, 'tenant-boundary');
  assert.equal(packet.findings[0].surface, 'application');
  assert.equal(packet.findings[0].effect, 'database-write');
  assert.deepEqual(packet.findings[0].source.lines, [3, 3]);
  assert.deepEqual(packet.findings[0].sink.lines, [4, 4]);
  assert.ok(JSON.stringify(packet).length <= 3000);
});

test('computed property reads do not share a wildcard guard across different key expressions', () => {
  const result = analyzeFiles({ 'src/users.ts': `
    export async function update(req, db, emailKey, roleKey) {
      const body = req.body;
      if (!validateField(body[emailKey])) throw new Error('invalid');
      await db.users.insert(body[roleKey]);
    }
  ` });
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].statusDetail, 'unguarded-candidate');
  assert.ok(result.findings[0].path.some(step => step.label === 'field:*'));
});

test('repeated computed property expression is not assumed stable across guard and effect', () => {
  const result = analyzeFiles({ 'src/users.ts': `
    export async function update(req, db, field) {
      if (!validateField(req.body[field])) throw new Error('invalid');
      await db.users.insert(req.body[field]);
    }
  ` });
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].statusDetail, 'unguarded-candidate');
});

test('computed destructuring does not relabel a dynamic key with the local binding name', () => {
  const result = analyzeFiles({ 'src/users.ts': `
    export async function update(req, db, field) {
      const { [field]: selected } = req.body;
      await db.users.insert(selected);
    }
  ` });
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].statusDetail, 'unguarded-candidate');
  assert.ok(result.findings[0].path.some(step => step.label === 'field:*'));
});

test('does not report effects after an unconditional return as reachable behavior', () => {
  const result = analyzeFiles({ 'src/users.ts': `
    export async function update(req, db) {
      const payload = req.body;
      return { accepted: false };
      await db.users.insert(payload);
    }
  ` });
  assert.equal(result.findings.length, 0);
  assert.equal([...result.graph.nodes.values()].filter(node => node.type === 'atom' && node.kind === 'effect').length, 0);
});

test('does not report effects after both branches terminate', () => {
  const result = analyzeFiles({ 'src/users.ts': `
    export async function update(req, db, allowed) {
      const payload = req.body;
      if (allowed) {
        return false;
      } else {
        throw new Error('denied');
      }
      await db.users.insert(payload);
    }
  ` });
  assert.equal(result.findings.length, 0);
});

test('does not report effects after an unconditional throw', () => {
  const result = analyzeFiles({ 'src/users.ts': `
    export async function update(req, db) {
      const payload = req.body;
      throw new Error('stop');
      await db.users.insert(payload);
    }
  ` });
  assert.equal(result.findings.length, 0);
});

test('tracks values returned from local functions across the call boundary', () => {
  const result = analyzeFiles({ 'src/users.ts': `
    function echo(value) { return value; }
    export async function update(req, db) {
      const payload = echo(req.body);
      await db.users.insert(payload);
    }
  ` });
  assert.equal(result.findings.length, 1);
  assert.ok(result.findings[0].path.some(step => step.edge === 'CALL_ARGUMENT'));
  assert.ok(result.findings[0].path.some(step => step.edge === 'RETURN_FLOW'));
  assert.ok(result.findings[0].path.some(step => step.edge === 'CALL_RETURN'));
});

test('does not taint a local call result when the callee discards its input', () => {
  const result = analyzeFiles({ 'src/users.ts': `
    function constant(_value) { return { role: 'user' }; }
    export async function update(req, db) {
      const payload = constant(req.body);
      await db.users.insert(payload);
    }
  ` });
  assert.equal(result.findings.length, 0);
});

test('composes return provenance through nested local wrappers', () => {
  const result = analyzeFiles({ 'src/users.ts': `
    function inner(value) { return value; }
    function outer(value) { return inner(value); }
    export async function update(req, db) {
      const payload = outer(req.body);
      await db.users.insert(payload);
    }
  ` });
  assert.equal(result.findings.length, 1);
  assert.ok(result.findings[0].path.filter(step => step.edge === 'CALL_RETURN').length >= 2);
  assert.ok(result.findings[0].path.filter(step => step.edge === 'CALL_ARGUMENT').length >= 2);
});

test('preserves provenance through external transformations and member receivers', () => {
  const result = analyzeFiles({ 'src/users.ts': `
    export async function update(req, db) {
      const normalized = JSON.stringify(req.body.email.trim());
      await db.users.insert(normalized);
    }
  ` });
  assert.equal(result.findings.length, 1);
  assert.ok(result.findings[0].path.some(step => step.edge === 'TRANSFORMS'));
  assert.equal(result.findings[0].source.excerpt, 'req.body');
});

test('tracks untrusted input that selects the database effect receiver', () => {
  const result = analyzeFiles({ 'src/users.ts': `
    export async function update(req, db) {
      await db[req.body.table].update({ enabled: true });
    }
  ` });
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].effect, 'database-write');
  assert.equal(result.findings[0].source.excerpt, 'req.body');
  assert.ok(result.findings[0].path.some(step => step.label === 'field:table'));
});

test('keeps same-span projections from multiple independent taint roots distinct', () => {
  const result = analyzeFiles({ 'src/users.ts': `
    export async function update(req, db) {
      const payload = req.body || req.query;
      await db.users.insert(payload.email);
    }
  ` });
  assert.equal(result.findings.length, 2);
  assert.equal(new Set(result.findings.map(finding => finding.source.excerpt)).size, 2);
  const projections = [...result.graph.nodes.values()].filter(node => node.type === 'atom' && node.kind === 'projection' && node.label === 'field:email');
  assert.equal(projections.length, 2);
  assert.equal(new Set(projections.map(node => node.id)).size, 2);
});

test('a fail-closed guard inside a helper remains attached to its returned value', () => {
  const result = analyzeFiles({ 'src/users.ts': `
    function validateAndReturn(value) {
      if (!validateProfile(value)) throw new Error('invalid');
      return value;
    }
    export async function update(req, db) {
      const clean = validateAndReturn(req.body);
      await db.users.insert(clean);
    }
  ` });
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].statusDetail, 'guard-candidate');
  assert.ok(result.findings[0].gates.length > 0);
  assert.ok(result.findings[0].path.some(step => step.edge === 'GATES_RETURN'));
  assert.ok(result.findings[0].path.some(step => step.edge === 'CALL_RETURN'));
});

test('guarded return provenance composes through an additional local wrapper', () => {
  const result = analyzeFiles({ 'src/users.ts': `
    function validateAndReturn(value) {
      if (!validateProfile(value)) throw new Error('invalid');
      return value;
    }
    function wrap(value) { return validateAndReturn(value); }
    export async function update(req, db) {
      const clean = wrap(req.body);
      await db.users.insert(clean);
    }
  ` });
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].statusDetail, 'guard-candidate');
  assert.ok(result.findings[0].path.filter(step => step.edge === 'CALL_RETURN').length >= 2);
  assert.ok(result.findings[0].gates.length > 0);
});

test('MCP server exposes native read-only review tools and returns a fresh structured candidate report', async () => {
  const { spawn } = await import('node:child_process');
  const { createInterface } = await import('node:readline');
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = await mkdtemp(join(tmpdir(), 'causalloom-mcp-'));
  const server = new URL('../src/mcp-server.mjs', import.meta.url);
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src', 'route.ts'), `
    export async function create(req, db) {
      await db.users.insert(req.body);
    }
  `);
  const child = spawn(process.execPath, [server.pathname, root, '--tools=all'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map();
  let childStderr = '';
  let childFailure = null;
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { childStderr += chunk; });
  const rejectPending = error => {
    childFailure = error;
    for (const [id, entry] of pending) {
      clearTimeout(entry.timeout);
      pending.delete(id);
      entry.reject(error);
    }
  };
  child.once('error', error => rejectPending(error));
  child.once('exit', (code, signal) => {
    if (pending.size > 0) {
      const requests = [...pending.keys()].join(', ');
      rejectPending(new Error(`MCP server exited before replying to request(s) ${requests}; code=${code}; signal=${signal}; stderr: ${childStderr}`));
    }
  });
  child.stdout.on('error', error => rejectPending(new Error(`MCP stdout failed: ${error.message}; stderr: ${childStderr}`)));
  child.stdin.on('error', error => rejectPending(new Error(`MCP stdin failed: ${error.message}; stderr: ${childStderr}`)));
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.id !== undefined) pending.get(message.id)?.resolve(message);
  });
  const request = (id, method, params = {}) => new Promise((resolve, reject) => {
    if (childFailure) { reject(childFailure); return; }
    const timeout = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`MCP request ${method} timed out. stderr: ${childStderr}`));
    }, 30000);
    pending.set(id, { resolve: message => { clearTimeout(timeout); pending.delete(id); resolve(message); }, reject: error => { clearTimeout(timeout); pending.delete(id); reject(error); }, timeout });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  try {
    const initialized = await request(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    assert.equal(initialized.result.serverInfo.name, 'causalloom');
    assert.ok(initialized.result.capabilities.tools);
    const listed = await request(2, 'tools/list');
    const names = listed.result.tools.map(tool => tool.name).filter(name => !['outline', 'explain', 'trace', 'unused', 'review'].includes(name)); // compact tools: compact.test.mjs
    assert.deepEqual(names.slice(0, 6), ['review_repository', 'inspect_repository', 'list_causal_candidates', 'read_source_evidence', 'explain_function', 'investigate_finding']);
    assert.deepEqual(names.slice(6), ['repository_overview', 'find_symbols', 'symbol_relations', 'read_source', 'analyze_change', 'list_changes', 'change_impact', 'get_context', 'investigate', 'record_hypothesis', 'review_coverage']);
    const review = await request(3, 'tools/call', { name: 'review_repository', arguments: { request: 'review the entire repository', scope: 'repo' } });
    assert.equal(review.result.isError, false);
    assert.equal(review.result.structuredContent.readOnly, true);
    assert.equal(review.result.structuredContent.coverage.filesAnalyzed, 1);
    assert.ok(review.result.structuredContent.findings.some(item => item.effect === 'database-write'));
    const candidates = await request(4, 'tools/call', { name: 'list_causal_candidates', arguments: { surface: 'application', limit: 1, offset: 0 } });
    assert.equal(candidates.result.structuredContent.pagination.limit, 1);
    const beforeSnapshot = candidates.result.structuredContent.snapshot;
    const findingId = candidates.result.structuredContent.findings[0].id;
    const dossier = await request(5, 'tools/call', { name: 'investigate_finding', arguments: { findingId } });
    assert.equal(dossier.result.isError, false);
    assert.equal(dossier.result.structuredContent.schema, 'causalloom.investigation.v1');
    assert.equal(dossier.result.structuredContent.snapshot, beforeSnapshot);
    assert.equal(dossier.result.structuredContent.verdict, 'candidate-only; independent validation required');
    assert.ok(dossier.result.structuredContent.evidence.some(item => item.file === 'src/route.ts'));
    assert.ok(dossier.result.structuredContent.enclosingFunctions.some(item => item.name === 'create'));
    assert.ok(dossier.result.structuredContent.falsificationQuestions.length >= 3);
    const source = await request(6, 'tools/call', { name: 'read_source_evidence', arguments: { path: 'src/route.ts', startLine: 1, endLine: 3 } });
    assert.equal(source.result.structuredContent.snapshot, beforeSnapshot, 'source excerpts must be tied to the analysis snapshot');
    assert.match(source.result.structuredContent.excerpt, /db\.users\.insert/);
    const traversal = await request(7, 'tools/call', { name: 'read_source_evidence', arguments: { path: '../outside.ts', startLine: 1, endLine: 1 } });
    assert.equal(traversal.result.isError, true);
    await writeFile(join(root, 'src', 'route.ts'), `export async function create(req, db) { await db.users.insert({ fixed: true }); }`);
    const refreshed = await request(8, 'tools/call', { name: 'list_causal_candidates', arguments: { surface: 'application' } });
    assert.notEqual(refreshed.result.structuredContent.snapshot, beforeSnapshot, 'the MCP process must invalidate analysis when source changes');
    assert.equal(refreshed.result.structuredContent.findings.length, 0);
    const staleFinding = await request(9, 'tools/call', { name: 'investigate_finding', arguments: { findingId } });
    assert.equal(staleFinding.result.isError, true, 'a finding ID from an old snapshot must not resolve against new code');
    const badArgs = await request(10, 'tools/call', { name: 'list_causal_candidates', arguments: { surface: 'unknown' } });
    assert.equal(badArgs.result.isError, true);
  } finally {
    child.stdin.end();
    await closed;
    lines.close();
    await rm(root, { recursive: true, force: true });
  }
});


test('workspace collector never follows a Git-tracked symlink outside the repository', async () => {
  const { mkdtemp, mkdir, writeFile, symlink, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const { collect } = await import('../src/workspace.mjs');
  const root = await mkdtemp(join(tmpdir(), 'causalloom-symlink-'));
  const outside = join(tmpdir(), `causalloom-outside-${process.pid}.ts`);
  try {
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src', 'safe.ts'), 'export const safe = true;');
    await writeFile(outside, 'export const secret = process.env.SECRET;');
    await symlink(outside, join(root, 'src', 'linked.ts'));
    execFileSync('git', ['init'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['add', '-f', 'src/safe.ts', 'src/linked.ts'], { cwd: root, stdio: 'ignore' });
    const workspace = await collect(root);
    assert.deepEqual(Object.keys(workspace.files), ['src/safe.ts']);
    assert.equal(workspace.files['src/linked.ts'], undefined);
    assert.deepEqual(workspace.omitted.symlinks, ['src/linked.ts']);
    assert.equal(workspace.omitted.files, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { force: true });
  }
});


test('malformed Git base refs cannot turn read-only diff inspection into a file write', async () => {
  const { mkdtemp, writeFile, rm, access } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const { gitReviewState } = await import('../src/workspace.mjs');
  const root = await mkdtemp(join(tmpdir(), 'causalloom-git-ref-'));
  const outside = join(tmpdir(), `causalloom-option-injection-${process.pid}.txt`);
  try {
    await writeFile(join(root, 'sample.ts'), 'export const x = 1;');
    execFileSync('git', ['init'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['add', 'sample.ts'], { cwd: root, stdio: 'ignore' });
    const state = gitReviewState(root, `--output=${outside}`);
    assert.equal(state.available, true);
    await assert.rejects(access(outside));
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { force: true });
  }
});

test('MCP server supports the 2026 stateless discovery era and rejects protocol mismatches explicitly', async () => {
  const { spawn } = await import('node:child_process');
  const { createInterface } = await import('node:readline');
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = await mkdtemp(join(tmpdir(), 'causalloom-mcp-modern-'));
  const server = new URL('../src/mcp-server.mjs', import.meta.url);
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src', 'safe.ts'), 'export function safe() { return true; }');
  const child = spawn(process.execPath, [server.pathname, root, '--tools=all'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map();
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.id !== undefined) pending.get(message.id)?.(message);
  });
  const metadata = (protocolVersion = '2026-07-28') => ({
    'io.modelcontextprotocol/protocolVersion': protocolVersion,
    'io.modelcontextprotocol/clientInfo': { name: 'causalloom-test', version: '1' },
    'io.modelcontextprotocol/clientCapabilities': {}
  });
  const request = (id, method, params = {}) => new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { pending.delete(id); reject(new Error(`MCP modern request ${method} timed out`)); }, 10000);
    pending.set(id, message => { clearTimeout(timeout); pending.delete(id); resolve(message); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  try {
    const discovery = await request(1, 'server/discover', { _meta: metadata() });
    assert.deepEqual(discovery.result.supportedVersions, ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
    assert.ok(discovery.result.capabilities.tools);
    assert.equal(discovery.result._meta['io.modelcontextprotocol/serverInfo'].name, 'causalloom');
    assert.ok(discovery.result.instructions.includes('never confirmed bugs'));
    assert.equal(discovery.result.cacheScope, 'public');

    const listed = await request(2, 'tools/list', { _meta: metadata() });
    assert.equal(listed.result.resultType, 'complete');
    assert.equal(listed.result.tools.length, 22);
    assert.equal(listed.result._meta['io.modelcontextprotocol/serverInfo'].version, JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);

    const called = await request(3, 'tools/call', {
      name: 'inspect_repository', arguments: { limit: 1 }, _meta: metadata()
    });
    assert.equal(called.result.isError, false);
    assert.equal(called.result.structuredContent.inventory.files, 1);
    assert.ok(called.result._meta['io.modelcontextprotocol/serverInfo']);

    const wrongVersion = await request(4, 'tools/list', { _meta: metadata('2027-01-01') });
    assert.equal(wrongVersion.error.code, -32022);
    assert.equal(wrongVersion.error.data.requested, '2027-01-01');
    assert.ok(wrongVersion.error.data.supported.includes('2026-07-28'));

    const invalidInit = await request(5, 'initialize', {
      protocolVersion: '2026-07-28', capabilities: {}, clientInfo: { name: 'wrong-era', version: '1' }
    });
    assert.equal(invalidInit.error.code, -32022, 'modern clients must use per-request metadata, not legacy initialization');

    const noMeta = await request(6, 'tools/list');
    assert.equal(noMeta.error.code, -32601, 'modern methods cannot silently fall back to unversioned legacy requests');
    const modernPing = await request(7, 'ping', { _meta: metadata() });
    assert.equal(modernPing.error.code, -32601, 'the 2026 protocol removed ping');
  } finally {
    child.stdin.end();
    await new Promise(resolve => child.once('exit', resolve));
    lines.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('recognizes Supabase update and chained Drizzle/Kysely mutation builders without treating generic insert methods as database writes', () => {
  const result = analyzeFiles({
    'src/supabase.ts': `
      export async function updateUser(req, supabase) {
        await supabase.from('users').update(req.body).eq('id', req.params.id);
      }
    `,
    'src/drizzle.ts': `
      export async function insertUser(req, db) {
        await db.insert(users).values(req.body).returning();
      }
    `,
    'src/kysely.ts': `
      export async function updateUser(req, db) {
        await db.updateTable('users').set(req.body).where('id', '=', req.params.id).execute();
      }
    `,
    'src/array.ts': `
      export function appendInput(req, array) {
        array.insert(req.body);
      }
    `,
    'src/generic.ts': `
      export function useValues(req, record) {
        record.values(req.body);
      }
    `,
    'src/pending.ts': `
      export function prepareInsert(req, db) {
        const query = db.insert(users).values(req.body);
        return query;
      }
    `,
    'src/pending-supabase.ts': `
      export function prepareUpdate(req, supabase) {
        return supabase.from('users').update(req.body);
      }
    `,
    'src/unawaited-execute.ts': `
      export function launchUpdate(req, db) {
        void db.updateTable('users').set(req.body).execute();
      }
    `
  });
  const application = result.findings.filter(item => item.surface === 'application');
  assert.equal(application.length, 6, 'body data and row selectors should be separate causal origins; execute starts even when its promise is not awaited');
  assert.deepEqual(new Set(application.map(item => item.sink.file)), new Set(['src/supabase.ts', 'src/drizzle.ts', 'src/kysely.ts', 'src/unawaited-execute.ts']));
  assert.ok(application.every(item => item.effect === 'database-write'));
  assert.ok(application.some(item => item.sink.file === 'src/supabase.ts' && item.sink.excerpt.includes('.eq(')), 'Supabase effect is attached to the awaited terminal chain');
  assert.ok(application.some(item => item.sink.file === 'src/drizzle.ts' && item.sink.excerpt.includes('.returning(')), 'Drizzle effect is attached to the awaited builder');
  assert.ok(application.some(item => item.sink.file === 'src/kysely.ts' && item.sink.excerpt.includes('.execute(')), 'Kysely effect is attached to execute');
  assert.ok(application.some(item => item.sink.file === 'src/unawaited-execute.ts' && item.sink.excerpt.includes('.execute(')), 'calling execute starts the effect even if the returned promise is not awaited');
  assert.ok(!result.findings.some(item => ['src/array.ts', 'src/generic.ts', 'src/pending.ts', 'src/pending-supabase.ts'].includes(item.sink.file)));
});
