import test from 'node:test';
import assert from 'node:assert/strict';
import { planReviewIntent } from '../src/review-intent.mjs';

test('defaults a vague review request to current changes when changes exist', () => {
  const plan = planReviewIntent('review my code', { changedFiles: ['src/payments.ts'] });
  assert.equal(plan.scope, 'diff');
  assert.deepEqual(plan.changedFiles, ['src/payments.ts']);
  assert.equal(plan.readOnly, true);
});

test('defaults a vague review request to repository audit when the worktree is clean', () => {
  assert.equal(planReviewIntent('review my code').scope, 'repo');
});

test('explicit full-project intent wins over the presence of a diff', () => {
  assert.equal(planReviewIntent('review the entire codebase', { changedFiles: ['src/a.ts'] }).scope, 'repo');
});

test('pull-request review is a diff review, not a repository-wide audit', () => {
  assert.equal(planReviewIntent('review this pull request for regressions').scope, 'diff');
});

test('named file selects path scope and retains the path', () => {
  const plan = planReviewIntent('review src/payments/checkout.ts for security');
  assert.equal(plan.scope, 'path');
  assert.equal(plan.path, 'src/payments/checkout.ts');
  assert.deepEqual(plan.focus, ['security']);
});

test('test-only request selects the test surface', () => {
  assert.equal(planReviewIntent('review my integration tests').scope, 'tests');
});

test('explicit scope and path override natural-language inference', () => {
  const plan = planReviewIntent('review the full repository', { explicitScope: 'path', explicitPath: 'src/auth.ts' });
  assert.equal(plan.scope, 'path');
  assert.equal(plan.path, 'src/auth.ts');
});

test('invalid scope is rejected rather than silently widened', () => {
  assert.throws(() => planReviewIntent('review my code', { explicitScope: 'everything' }), /Unsupported review scope/);
});
