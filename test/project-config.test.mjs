import test from 'node:test';
import assert from 'node:assert/strict';
import { validateProjectConfig } from '../src/project-config.mjs';

test('normalizes and de-duplicates exact source selectors', () => {
  const config = validateProjectConfig({ sources: [' req.body ', 'req.body'] });
  assert.deepEqual(config.sources, ['req.body']);
});

test('rejects regex or executable selector objects; selectors are plain strings', () => {
  assert.throws(() => validateProjectConfig({ sources: [{ regex: '.*' }] }), /sources\[0\]/);
});

test('rejects unknown effect kinds', () => {
  assert.throws(() => validateProjectConfig({ effects: [{ callee: 'db.write', kind: 'arbitrary' }] }), /effects\[0\]\.kind/);
});

test('normalizes invariant identifiers and keeps statements as data', () => {
  const config = validateProjectConfig({ invariants: [{ id: 'tenant-isolation', statement: '  Every query is tenant-scoped.  ' }] });
  assert.equal(config.invariants[0].statement, 'Every query is tenant-scoped.');
  assert.equal(config.invariants[0].severity, 'high');
});
