/** Shared helpers for benchmarks. Git is only read (log, diff, rev-parse). */
import { execFileSync } from 'node:child_process';

export const git = (root, args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });

/** Changed files between two commits with rename detection: [{ status, path, oldPath, added, deleted }]. */
export function diffFiles(root, base, head) {
  const nameStatus = git(root, ['diff', '--name-status', '-M', '--no-color', base, head]).trim().split('\n').filter(Boolean);
  const numstat = new Map();
  for (const line of git(root, ['diff', '--numstat', '-M', '--no-color', base, head]).trim().split('\n').filter(Boolean)) {
    const [added, deleted, ...rest] = line.split('\t');
    const file = rest.join('\t');
    const target = file.includes(' => ') ? file.replace(/\{([^}]*) => ([^}]*)\}/, '$2').replace(/^.* => /, '') : file;
    numstat.set(target.replace('//', '/'), { added: Number(added) || 0, deleted: Number(deleted) || 0 });
  }
  return nameStatus.map(line => {
    const [status, first, second] = line.split('\t');
    const filePath = second ?? first;
    return { status: status[0], path: filePath, oldPath: second ? first : filePath, ...(numstat.get(filePath) ?? { added: 0, deleted: 0 }) };
  });
}

/** Old-side line ranges touched in one file: [[start, end], ...]. */
export function oldSideRanges(root, base, head, oldPath, newPath = oldPath) {
  const text = git(root, ['diff', '-U0', '-M', '--no-color', base, head, '--', oldPath, newPath]);
  const ranges = [];
  for (const match of text.matchAll(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/gm)) {
    const start = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    ranges.push(count === 0 ? [Math.max(start, 1), Math.max(start, 1)] : [start, start + count - 1]);
  }
  return ranges;
}

export const mean = values => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
export const median = values => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
export const round = (value, digits = 3) => value === null ? null : Number(value.toFixed(digits));
export const rssMb = () => Math.round(process.memoryUsage().rss / 1048576);
export const peakRssMb = () => Math.round(process.resourceUsage().maxRSS / 1024);
