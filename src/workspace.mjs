import { inSourceFolder } from './snapshot.mjs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { validateProjectConfig } from './project-config.mjs';

const MAX_FILES = 25_000;
const MAX_FILE_BYTES = 1_500_000;
const MAX_TOTAL_BYTES = 120_000_000;
const SKIP_DIRS = new Set([
  'node_modules', 'dist', 'build', 'coverage', '.next', '.git', '.turbo',
  '.vercel', '.output', 'vendor', 'target', 'venv', '.venv', '__pycache__'
]);
const CODE_RE = /\.(?:[cm]?[jt]sx?)$/i;

export function git(root, args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (result.error || result.status !== 0) return null;
  return result.stdout;
}

function parsePorcelain(status) {
  if (!status) return [];
  return status.split('\n').filter(Boolean).map(line => {
    let file = line.slice(3).trim();
    if (file.includes(' -> ')) file = file.split(' -> ').at(-1);
    if (file.startsWith('"') && file.endsWith('"')) {
      try { file = JSON.parse(file); } catch { /* keep Git's quoted path intact */ }
    }
    return file.replaceAll('\\', '/');
  });
}

function parseAddedLineRanges(diff) {
  const result = new Map();
  let current = null;
  for (const line of String(diff ?? '').split('\n')) {
    if (line.startsWith('+++ b/')) {
      current = line.slice(6);
      if (!result.has(current)) result.set(current, []);
      continue;
    }
    const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (match && current) {
      const start = Number(match[1]);
      const count = match[2] === undefined ? 1 : Number(match[2]);
      if (count > 0) result.get(current).push([start, start + count - 1]);
    }
  }
  return result;
}

export function gitReviewState(root, base) {
  const statusText = git(root, ['status', '--porcelain=v1', '--untracked-files=all']);
  const available = statusText !== null;
  if (!available) return { available: false, changedFiles: [], addedLines: new Map(), base: null };
  const workingFiles = parsePorcelain(statusText);
  // Compare the requested base directly with the working tree: staged and
  // unstaged edits made after the PR branch was created must be included.
  const diffBase = base ?? 'HEAD';
  // `--end-of-options` prevents a user-supplied base beginning with `-` from
  // being interpreted as a Git option such as --output=..., preserving the
  // read-only contract even for malformed or adversarial refs.
  const diff = git(root, ['diff', '--unified=0', '--end-of-options', diffBase, '--']) ?? '';
  const diffFilesText = git(root, ['diff', '--name-only', '--end-of-options', diffBase, '--']) ?? '';
  const diffFiles = diffFilesText.split('\n').filter(Boolean);
  return {
    available: true,
    changedFiles: [...new Set([...workingFiles, ...diffFiles])].sort(),
    addedLines: parseAddedLineRanges(diff),
    base: base ?? 'HEAD',
    diffAvailable: diff !== '' || workingFiles.length > 0
  };
}

async function collectFallback(root) {
  const output = {};
  const omitted = { files: 0, bytes: 0, tooLarge: [], symlinks: [], readErrors: [] };
  let bytes = 0;
  const stack = [''];
  while (stack.length) {
    const relativeDir = stack.pop();
    let entries;
    try { entries = await readdir(path.join(root, relativeDir), { withFileTypes: true }); }
    catch (error) { omitted.readErrors.push({ path: relativeDir, message: error.message }); continue; }
    for (const entry of entries) {
      if (entry.name === '.' || entry.name === '..' || entry.name === '.git') continue;
      const relative = path.posix.join(relativeDir.replaceAll('\\', '/'), entry.name).replace(/^\//, '');
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.') && (!SKIP_DIRS.has(entry.name) || (/^(?:dist|build|target|coverage)$/.test(entry.name) && inSourceFolder(relativeDir)))) stack.push(relative);
        continue;
      }
      if (entry.isSymbolicLink()) { omitted.files++; omitted.symlinks.push(relative); continue; }
      if (!entry.isFile() || !CODE_RE.test(entry.name)) continue;
      if (Object.keys(output).length >= MAX_FILES) { omitted.files++; continue; }
      try {
        const fileStat = await lstat(path.join(root, relative));
        // Never follow repository-controlled symlinks: a link to ../secrets.ts
        // or /etc/passwd must not turn indexing into an out-of-worktree read.
        if (fileStat.isSymbolicLink()) { omitted.files++; omitted.symlinks.push(relative); continue; }
        if (!fileStat.isFile()) continue;
        if (fileStat.size > MAX_FILE_BYTES || bytes + fileStat.size > MAX_TOTAL_BYTES) {
          omitted.files++; omitted.bytes += fileStat.size; omitted.tooLarge.push(relative); continue;
        }
        const content = await readFile(path.join(root, relative), 'utf8');
        output[relative] = content;
        bytes += Buffer.byteLength(content);
      } catch (error) { if (error.code !== 'ENOENT') omitted.readErrors.push({ path: relative, message: error.message }); }
    }
  }
  return { files: output, omitted, bytes };
}

export async function collect(root) {
  // Git's index is the source of truth for ignored files and tracked/untracked
  // files; fall back to a bounded walker outside a Git checkout.
  const listed = git(root, ['ls-files', '-co', '--exclude-standard', '-z']);
  if (listed === null) return collectFallback(root);
  const files = {};
  const omitted = { files: 0, bytes: 0, tooLarge: [], symlinks: [], readErrors: [] };
  let bytes = 0;
  const paths = listed.split('\0').filter(file => file && CODE_RE.test(file)).sort();
  for (const relative of paths) {
    if (Object.keys(files).length >= MAX_FILES) { omitted.files++; continue; }
    try {
      const fileStat = await lstat(path.join(root, relative));
      if (fileStat.isSymbolicLink()) { omitted.files++; omitted.symlinks.push(relative); continue; }
      if (!fileStat.isFile()) continue;
      if (fileStat.size > MAX_FILE_BYTES || bytes + fileStat.size > MAX_TOTAL_BYTES) {
        omitted.files++; omitted.bytes += fileStat.size; omitted.tooLarge.push(relative); continue;
      }
      const content = await readFile(path.join(root, relative), 'utf8');
      files[relative.replaceAll('\\', '/')] = content;
      bytes += Buffer.byteLength(content);
    } catch (error) { if (error.code !== 'ENOENT') omitted.readErrors.push({ path: relative, message: error.message }); }
  }
  return { files, omitted, bytes };
}

export async function readProjectConfig(root) {
  try {
    const text = await readFile(path.join(root, '.causalloom.json'), 'utf8');
    return validateProjectConfig(JSON.parse(text));
  } catch (error) {
    if (error.code === 'ENOENT') return validateProjectConfig({ schema: 'causalloom.project.v1', sources: [], effects: [], invariants: [] });
    throw new Error(`Invalid .causalloom.json: ${error.message}`);
  }
}

export async function loadWorkspace(root) {
  const [collected, config] = await Promise.all([collect(root), readProjectConfig(root)]);
  return { ...collected, config, root: path.resolve(root) };
}
