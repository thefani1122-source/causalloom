import test from 'node:test';
import assert from 'node:assert/strict';
import { runBenchmark } from '../eval/run.mjs';

test('the deterministic causal-flow benchmark preserves its expected positive and negative corpus', () => {
  const report = runBenchmark();
  assert.equal(report.schema, 'causalloom.eval.v1');
  assert.equal(report.metrics.cases, 20);
  assert.equal(report.metrics.truePositive, 12);
  assert.equal(report.metrics.falsePositive, 0);
  assert.equal(report.metrics.trueNegative, 8);
  assert.equal(report.metrics.falseNegative, 0);
  assert.equal(report.metrics.precision, 1);
  assert.equal(report.metrics.recall, 1);
  assert.equal(report.metrics.f1, 1);
  assert.ok(report.results.every(item => item.passed));
});
