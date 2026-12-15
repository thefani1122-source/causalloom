/** Render benchmark JSON as Markdown tables (numbers only; no interpretation is added here). */
const row = cells => `| ${cells.join(' | ')} |`;
const fmt = value => value === null || value === undefined ? '–' : typeof value === 'number' ? (Number.isInteger(value) ? String(value) : value.toFixed(3)) : String(value);

export function summarizeMarkdown({ perf = [], retrieval = [] }) {
  const lines = ['# Benchmark results', ''];
  if (perf.length) {
    const first = perf[0];
    lines.push(`Machine: ${first.cpu} × ${first.cpus}, Node ${first.node}. Each repository ran in its own process on a temporary local clone with an empty cache directory.`, '');
    lines.push('## Indexing', '');
    lines.push(row(['repository', 'files indexed', 'symbols', 'calls', 'cold (ms)', 'unchanged refresh (ms)', 'new engine, disk cache (ms)', 'peak RSS (MB)']), row(Array(8).fill('---')));
    for (const item of perf) lines.push(row([item.repository, item.repositoryStats.filesIndexed, item.repositoryStats.symbols, item.repositoryStats.calls.total, item.index.coldMs, item.index.unchangedRefreshMs, item.index.newEngineFromDiskCacheMs, item.peakRssMb]));
    lines.push('', '## Call and import resolution (whole index, tests included)', '');
    lines.push(row(['repository', 'calls resolved', 'possible', 'ambiguous', 'external', 'unresolved', 'imports resolved', 'imports external', 'imports unresolved']), row(Array(9).fill('---')));
    for (const item of perf) {
      const calls = item.repositoryStats.calls.byResolution;
      const imports = item.repositoryStats.imports.byResolution;
      lines.push(row([item.repository, calls.resolved, calls.possible, calls.ambiguous, calls.external, calls.unresolved, imports.resolved, imports.external, imports.unresolved].map(fmt)));
    }
    lines.push('', '## Incremental refresh', '');
    lines.push(row(['repository', 'edit', 'file', 'importers', 'ms', 'files re-extracted']), row(Array(6).fill('---')));
    for (const item of perf) for (const edit of item.incremental) lines.push(row([item.repository, edit.edit, `\`${edit.file}\``, edit.importers, edit.ms, edit.extracted]));
    lines.push('', '## Change analysis over real revision ranges', '');
    lines.push(row(['repository', 'range', 'files', 'lines', 'changed symbols', 'units', 'change set (ms)', 'impact (ms)', 'impacted', 'unchanged files affected', 'tests reached', 'analyze_change chars', 'change_impact chars', 'unit packet chars']), row(Array(14).fill('---')));
    for (const item of perf) for (const change of item.changes) lines.push(row([item.repository, change.range, change.files, change.linesChanged, change.changedSymbols, change.units, change.changeSetMs, change.impactMs, change.impacted, change.unchangedFilesAffected, change.testsReached, change.responseChars.analyze_change, change.responseChars.change_impact, change.responseChars.get_context_unit_impact].map(fmt)));
  }
  if (retrieval.length) {
    lines.push('', '## Retrieval of co-changed files from real commits', '');
    lines.push('Given the most-changed source file of a commit, rank other files of the parent snapshot; ground truth is the other existing files the commit changed. "code" counts source/test files in supported languages only; "all" also counts manifests, lock files, CI and docs.', '');
    for (const truth of ['codeFiles', 'allFiles']) {
      lines.push(`### Ground truth: ${truth === 'codeFiles' ? 'code' : 'all'} files`, '');
      lines.push(row(['repository', 'commits', 'method', 'recall@5', 'recall@10', 'recall@20', 'precision@10', 'MRR', 'recall (whole list)', 'median list length', 'commits with a hit in top 10']), row(Array(11).fill('---')));
      for (const item of retrieval) for (const [method, values] of Object.entries(item.summary[truth])) {
        lines.push(row([item.repository, item.cases, method, values['recall@5'], values['recall@10'], values['recall@20'], values['precision@10'], values.mrr, values.recallAll, values.medianCandidates, values.casesWithAnyHitInTop10].map(fmt)));
      }
      lines.push('');
    }
    lines.push(row(['repository', 'commits evaluated', 'skipped', 'median causalloom ranking time (ms)', 'elapsed (s)', 'peak RSS (MB)']), row(Array(6).fill('---')));
    for (const item of retrieval) lines.push(row([item.repository, item.cases, Object.entries(item.skipped).filter(([, n]) => n).map(([key, n]) => `${key} ${n}`).join(', '), item.medianCausalLoomMs, Math.round(item.elapsedMs / 1000), item.peakRssMb].map(fmt)));
    lines.push('', ...retrieval[0].caveats.map(caveat => `- ${caveat}`));
  }
  return `${lines.join('\n')}\n`;
}
