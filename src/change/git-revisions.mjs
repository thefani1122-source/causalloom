/**
 * Read-only Git access for change analysis: revision resolution, merge bases,
 * name-status diffs with rename detection, zero-context hunks (old and new
 * ranges) and blob reads. Every user-supplied revision is verified with
 * `rev-parse --verify` and passed after `--end-of-options`, so a value such as
 * `--output=x` can never be interpreted as a Git option.
 */
import { spawnSync } from 'node:child_process';
import { classifyPath, hashContent, INDEXED_LANGUAGES, snapshotFromFiles } from '../snapshot.mjs';

export const WORKTREE = 'WORKTREE';
const MAX_BUFFER = 256 * 1024 * 1024;

function run(root, args, input) {
  const result = spawnSync('git', args, { cwd: root, encoding: input === undefined ? 'utf8' : 'buffer', maxBuffer: MAX_BUFFER, input });
  if (result.error || result.status !== 0) return null;
  return result.stdout;
}

export function verifyRevision(root, revision) {
  if (typeof revision !== 'string' || !revision.trim() || revision.length > 300 || /[\0\n]/.test(revision)) return null;
  const out = run(root, ['rev-parse', '--verify', '-q', '--end-of-options', `${revision}^{commit}`]);
  return out ? out.trim() : null;
}

/** True when the checked-out files are exactly those of `revision`. */
export function checkedOut(root, revision) {
  const commit = verifyRevision(root, revision);
  return commit !== null && commit === verifyRevision(root, 'HEAD') && run(root, ['status', '--porcelain', '--untracked-files=all'])?.trim() === '';
}

/**
 * What a review compares against when nobody said: the default branch, or,
 * when there is nothing beyond it, the uncommitted work or the last commit.
 */
export function defaultBase(root) {
  const head = verifyRevision(root, 'HEAD');
  for (const ref of ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master']) {
    const commit = verifyRevision(root, ref);
    if (!commit) continue;
    const shared = mergeBase(root, commit, 'HEAD');
    if (shared && shared !== head) return ref;
  }
  const clean = run(root, ['status', '--porcelain', '--untracked-files=no'])?.trim() === '';
  return clean && verifyRevision(root, 'HEAD~1') ? 'HEAD~1' : 'HEAD';
}

export function mergeBase(root, a, b) {
  const out = run(root, ['merge-base', '--end-of-options', a, b]);
  return out ? out.trim() : null;
}

/**
 * Resolve the comparison. head = WORKTREE compares the working tree
 * (tracked changes plus untracked files) against base.
 */
export function resolveComparison(root, { base, head = WORKTREE, useMergeBase = true } = {}) {
  const headCommit = head === WORKTREE ? verifyRevision(root, 'HEAD') : verifyRevision(root, head);
  if (head !== WORKTREE && !headCommit) throw new Error(`Unknown head revision: ${head}`);
  const baseRef = base ?? (head === WORKTREE ? 'HEAD' : `${head}~1`);
  const baseCommit = verifyRevision(root, baseRef);
  if (!baseCommit) throw new Error(`Unknown base revision: ${baseRef}`);
  let effectiveBase = baseCommit;
  let mergeBaseUsed = false;
  if (useMergeBase && headCommit) {
    const mb = mergeBase(root, baseCommit, headCommit);
    if (mb && mb !== baseCommit) { effectiveBase = mb; mergeBaseUsed = true; }
  }
  return { base: { ref: baseRef, commit: baseCommit, effective: effectiveBase, mergeBaseUsed }, head: { ref: head, commit: head === WORKTREE ? null : headCommit, worktreeOf: head === WORKTREE ? headCommit : null } };
}

function diffArgs(comparison) {
  return comparison.head.ref === WORKTREE
    ? ['--end-of-options', comparison.base.effective]
    : ['--end-of-options', comparison.base.effective, comparison.head.commit];
}

/** Changed files with status and rename/copy detection. */
export function diffNameStatus(root, comparison) {
  const out = run(root, ['diff', '--name-status', '-z', '-M', '-C', '--no-ext-diff', ...diffArgs(comparison), '--']);
  if (out === null) throw new Error('git diff failed');
  const parts = out.split('\0').filter(part => part !== '');
  const files = [];
  for (let index = 0; index < parts.length;) {
    const code = parts[index++];
    const letter = code[0];
    if (letter === 'R' || letter === 'C') {
      const oldPath = parts[index++];
      const newPath = parts[index++];
      files.push({ status: letter === 'R' ? 'renamed' : 'copied', similarity: Number(code.slice(1)) || null, oldPath, path: newPath });
    } else {
      const filePath = parts[index++];
      const status = { A: 'added', D: 'deleted', M: 'modified', T: 'type-changed', U: 'unmerged' }[letter] ?? 'modified';
      files.push({ status, oldPath: status === 'added' ? null : filePath, path: filePath });
    }
  }
  if (comparison.head.ref === WORKTREE) {
    const untracked = run(root, ['ls-files', '--others', '--exclude-standard', '-z']);
    for (const filePath of (untracked ?? '').split('\0').filter(Boolean)) {
      if (!files.some(file => file.path === filePath)) files.push({ status: 'added', oldPath: null, path: filePath, untracked: true });
    }
  }
  return files;
}

/** Zero-context hunks per file: old and new line ranges. */
export function diffHunks(root, comparison) {
  const out = run(root, ['diff', '--unified=0', '-M', '--no-color', '--no-ext-diff', ...diffArgs(comparison), '--']);
  const byFile = new Map();
  let current = null;
  let oldPath = null;
  for (const line of (out ?? '').split('\n')) {
    if (line.startsWith('diff --git ')) { current = null; oldPath = null; continue; }
    if (line.startsWith('--- ')) { oldPath = line === '--- /dev/null' ? null : line.slice(6); continue; }
    if (line.startsWith('+++ ')) {
      const newPath = line === '+++ /dev/null' ? oldPath : line.slice(6);
      current = { path: newPath, oldPath, hunks: [], binary: false };
      byFile.set(newPath, current);
      continue;
    }
    if (line.startsWith('Binary files ')) {
      const match = / and (?:b\/)?(.+) differ$/.exec(line);
      if (match) byFile.set(match[1], { path: match[1], oldPath: null, hunks: [], binary: true });
      continue;
    }
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (match && current) {
      current.hunks.push({
        oldStart: Number(match[1]), oldCount: match[2] === undefined ? 1 : Number(match[2]),
        newStart: Number(match[3]), newCount: match[4] === undefined ? 1 : Number(match[4])
      });
    }
  }
  return byFile;
}

/** Read many blobs in one `git cat-file --batch` call. */
export function readBlobs(root, revision, paths) {
  const result = new Map();
  if (!paths.length) return result;
  const input = Buffer.from(paths.map(filePath => `${revision}:${filePath}`).join('\n') + '\n');
  const out = run(root, ['cat-file', '--batch'], input);
  if (!out) return result;
  let offset = 0;
  for (const filePath of paths) {
    const headerEnd = out.indexOf(0x0a, offset);
    if (headerEnd < 0) break;
    const header = out.subarray(offset, headerEnd).toString('utf8');
    offset = headerEnd + 1;
    const match = /^(\S+) (\S+) (\d+)$/.exec(header);
    if (!match) continue; // "<rev>:<path> missing"
    const size = Number(match[3]);
    if (match[2] === 'blob') result.set(filePath, out.subarray(offset, offset + size).toString('utf8'));
    offset += size + 1;
  }
  return result;
}

/** Snapshot of a committed tree (for reviewing a head commit without checking it out). */
export function snapshotAtRevision(root, revision, { maxFileBytes = 1_500_000 } = {}) {
  const commit = verifyRevision(root, revision);
  if (!commit) throw new Error(`Unknown revision: ${revision}`);
  const listing = run(root, ['ls-tree', '-r', '-z', '--long', '--end-of-options', commit]) ?? '';
  const toRead = [];
  const sizes = new Map();
  for (const record of listing.split('\0').filter(Boolean)) {
    const match = /^(\d+) (\w+) (\S+)\s+(-|\d+)\t(.+)$/s.exec(record);
    if (!match || match[2] !== 'blob' || match[1] === '120000') continue; // skip symlinks
    const filePath = match[5];
    const { language } = classifyPath(filePath);
    const size = match[4] === '-' ? 0 : Number(match[4]);
    sizes.set(filePath, size);
    if ((INDEXED_LANGUAGES.has(language) && size <= maxFileBytes) || /(?:^|\/)(?:package\.json|tsconfig[^/]*\.json|jsconfig[^/]*\.json|Cargo\.toml|pyproject\.toml|go\.mod|\.env\.(?:example|sample|template))$/.test(filePath)) toRead.push(filePath);
  }
  const contents = Object.fromEntries(readBlobs(root, commit, toRead));
  const snapshot = snapshotFromFiles(contents, { root, git: { available: true, head: commit, branch: null, dirty: false } });
  // Keep path-only entries for unread files so classification covers the whole tree.
  for (const [filePath, size] of sizes) {
    if (!snapshot.entries.has(filePath)) snapshot.entries.set(filePath, { path: filePath, ...classifyPath(filePath), read: false, hash: null, size });
  }
  snapshot.revision = commit;
  snapshot.id = `git-${commit.slice(0, 20)}`;
  snapshot.identityBasis = `Git commit ${commit}: content-addressed by the commit's tree`;
  return snapshot;
}

export { hashContent };
