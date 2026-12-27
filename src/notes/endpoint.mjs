/**
 * Where the hook process finds the running server of a repository.
 * On Unix: a socket in a directory only this user can enter. On Windows: a named pipe.
 * Kept free of other imports, because the hook starts on every file the agent opens.
 */
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const keyOf = root => { let real = path.resolve(root); try { real = realpathSync(real); } catch { /* use as given */ } return createHash('sha256').update(real).digest('hex').slice(0, 16); };

/** The private directory, or null when somebody else could write to it. */
export function socketDirectory(create = false) {
  const user = process.getuid?.() ?? 'user';
  const dir = path.join(os.tmpdir(), `causalloom-${user}`);
  try {
    if (create) mkdirSync(dir, { mode: 0o700, recursive: true });
    const info = lstatSync(dir);
    if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) return null;
    if (info.mode & 0o077) { if (!create) return null; chmodSync(dir, 0o700); }
    return dir;
  } catch { return null; }
}

export function endpointFor(root) {
  if (process.platform === 'win32') return `\\\\.\\pipe\\causalloom-${keyOf(root)}`;
  const dir = socketDirectory(true);
  return dir && path.join(dir, `${keyOf(root)}-${process.pid}.sock`);
}

/** Endpoints that may answer for a repository, the most recent first. */
export function endpointsOf(root) {
  if (process.platform === 'win32') return [endpointFor(root)];
  const dir = socketDirectory();
  if (!dir) return [];
  const key = keyOf(root);
  return readdirSync(dir).filter(name => name.startsWith(`${key}-`)).map(name => path.join(dir, name)).map(file => { try { return [file, lstatSync(file).mtimeMs]; } catch { return null; } }).filter(Boolean).sort((a, b) => b[1] - a[1]).map(([file]) => file);
}
