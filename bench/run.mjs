#!/usr/bin/env node
/**
 * Run the benchmarks over a set of local repositories, one child process per
 * repository and benchmark (so peak RSS is per run), and write the JSON
 * results plus a Markdown summary.
 *
 *   node bench/run.mjs --out bench-results <repo> [<repo> ...] [--commits 40] [--ranges 1,10,50,200] [--only perf|retrieval]
 *
 * Repositories are only read; perf works on a temporary local clone.
 */
import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { summarizeMarkdown } from './report.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const options = { out: 'bench-results', commits: '40', ranges: '1,10,50,200', only: null, repos: [] };
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--out') options.out = args[++i];
  else if (args[i] === '--commits') options.commits = args[++i];
  else if (args[i] === '--ranges') options.ranges = args[++i];
  else if (args[i] === '--only') options.only = args[++i];
  else options.repos.push(path.resolve(args[i]));
}
if (!options.repos.length) { console.error('usage: node bench/run.mjs --out <dir> <repo>...'); process.exit(2); }
await mkdir(options.out, { recursive: true });
const results = { perf: [], retrieval: [] };
for (const repo of options.repos) {
  for (const kind of ['perf', 'retrieval']) {
    if (options.only && options.only !== kind) continue;
    const script = path.join(here, `${kind}.mjs`);
    const extra = kind === 'perf' ? [options.ranges] : [options.commits];
    process.stderr.write(`\n## ${kind} ${repo}\n`);
    const child = spawnSync(process.execPath, [script, repo, ...extra], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 512 * 1024 * 1024 });
    if (child.status !== 0) { process.stderr.write(`${kind} failed for ${repo} (exit ${child.status})\n`); continue; }
    const json = JSON.parse(child.stdout);
    results[kind].push(json);
    await writeFile(path.join(options.out, `${kind}-${path.basename(repo)}.json`), JSON.stringify(json, null, 2));
  }
}
await writeFile(path.join(options.out, 'SUMMARY.md'), summarizeMarkdown(results));
console.log(path.join(options.out, 'SUMMARY.md'));
