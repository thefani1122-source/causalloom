#!/usr/bin/env node
import { analyzeFiles } from '../src/index.mjs';
import { BENCHMARK } from './cases.mjs';

export function runBenchmark(corpus = BENCHMARK) {
  let tp = 0, fp = 0, tn = 0, fn = 0;
  const results = corpus.cases.map(testCase => {
    const analysis = analyzeFiles(testCase.files, { config: testCase.config });
    const applicationFindings = analysis.findings.filter(item => item.surface === 'application');
    const detected = applicationFindings.length > 0;
    if (testCase.expected && detected) tp++;
    else if (!testCase.expected && detected) fp++;
    else if (!testCase.expected && !detected) tn++;
    else fn++;
    return {
      id: testCase.id,
      expected: testCase.expected,
      detected,
      passed: detected === testCase.expected,
      findings: applicationFindings.map(item => ({
        effect: item.effect,
        source: item.source.file,
        sink: item.sink.file,
        statusDetail: item.statusDetail
      })),
      parseErrors: analysis.inventory.parseErrors,
      unresolvedProjectImports: analysis.inventory.unresolvedLocalImports
    };
  });
  const precision = tp + fp === 0 ? 1 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 1 : tp / (tp + fn);
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  return {
    schema: BENCHMARK.schema,
    corpus: BENCHMARK.description,
    metrics: {
      cases: results.length, truePositive: tp, falsePositive: fp,
      trueNegative: tn, falseNegative: fn,
      precision: Number(precision.toFixed(4)),
      recall: Number(recall.toFixed(4)),
      f1: Number(f1.toFixed(4)),
      exactCaseMatchRate: Number((results.filter(item => item.passed).length / results.length).toFixed(4))
    },
    results
  };
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  const report = runBenchmark();
  console.log(JSON.stringify(report, null, 2));
  if (report.metrics.falsePositive || report.metrics.falseNegative) process.exitCode = 1;
}
