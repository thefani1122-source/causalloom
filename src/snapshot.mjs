/**
 * Repository snapshot manager.
 *
 * A snapshot is an immutable, identifiable view of the repository: which files
 * exist, how each is classified, which ones were read, their content hashes,
 * which packages/workspaces exist, and the Git state it was taken from. Every
 * analysis result carries the snapshot id so evidence can be tied back to the
 * exact content it was derived from.
 *
 * Read-only: files are listed through Git (respecting ignore rules) or a
 * bounded walker; repository symlinks are never followed.
 */
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { pathMatcher, validateProjectConfig } from './project-config.mjs';
import path from 'node:path';
import { git } from './workspace.mjs';

export const SNAPSHOT_SCHEMA = 'causalloom.snapshot.v1';

export const LIMITS = Object.freeze({
  maxFiles: 50_000,
  maxReadFiles: 25_000,
  maxFileBytes: 1_500_000,
  maxTotalBytes: 160_000_000
});

const LANGUAGE_BY_EXT = new Map([
  ['.ts', 'typescript'], ['.tsx', 'typescript'], ['.mts', 'typescript'], ['.cts', 'typescript'],
  ['.js', 'javascript'], ['.jsx', 'javascript'], ['.mjs', 'javascript'], ['.cjs', 'javascript'],
  ['.py', 'python'], ['.pyi', 'python'],
  ['.rs', 'rust'],
  ['.go', 'go'], ['.java', 'java'], ['.kt', 'kotlin'], ['.cs', 'csharp'],
  ['.c', 'c'], ['.h', 'c'], ['.cc', 'cpp'], ['.cpp', 'cpp'], ['.hpp', 'cpp'], ['.cxx', 'cpp'], ['.hh', 'cpp'], ['.rb', 'ruby'], ['.php', 'php'], ['.swift', 'swift'],
  ['.sql', 'sql'], ['.prisma', 'prisma'], ['.graphql', 'graphql'], ['.gql', 'graphql'], ['.proto', 'protobuf'],
  ['.json', 'json'], ['.yaml', 'yaml'], ['.yml', 'yaml'], ['.toml', 'toml'], ['.md', 'markdown'], ['.mdx', 'markdown']
]);

/** Languages with a source-code adapter whose files are read and parsed. */
export const INDEXED_LANGUAGES = new Set(['typescript', 'javascript', 'python', 'rust', 'go', 'java', 'kotlin', 'csharp', 'php', 'ruby', 'swift', 'c', 'cpp']);

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.next', '.turbo', '.vercel', '.output', 'target', 'venv', '.venv', '__pycache__', '.mypy_cache', '.pytest_cache']);
const VENDORED_RE = /(?:^|\/)(?:node_modules|vendor|vendored|third[_-]party|bower_components)\/|^(?:(?!(?:src|lib|java|kotlin|internal|pkg|sources?)\/)[^/]+\/)*external\//i;
/** Inside a source folder a name such as `build` or `target` is a topic of the program, not where a tool writes. */
export const inSourceFolder = dir => /(?:^|\/)(?:src|lib|java|kotlin|internal|pkg|sources?)(?:\/|$)/i.test(dir);
/** What compilers and bundlers leave in the files they write. */
const BUILT_RE = /[#@] ?sourceMappingURL=|__webpack_require__|Object\.defineProperty\(exports, ?["']__esModule["']|\b__esModule:|\b__commonJS\b|\b__toESM\b/;
const looksBuilt = content => BUILT_RE.test(content) || (content.length > 5000 && content.length / content.split('\n').length > 200);

/**
 * Whether a file was written by a build. The folder name alone does not say:
 * `src/build/` is source, and so is a tracked `build/` with scripts in it. Git
 * already leaves ignored files out, so for `build` and `out` the content decides.
 */
function isBuildOutput(filePath, content) {
  if (/(?:^|\/)\.next\//.test(filePath)) return true;
  const match = /^((?:[^/]+\/)*?)(dist|build|out|target|coverage)\//.exec(filePath);
  if (!match) return false;
  if (!inSourceFolder(match[1]) && !/^(?:build|out)$/.test(match[2])) return true;
  return typeof content === 'string' && looksBuilt(content);
}
/** `name = "…"` inside a TOML table; arrays before it are fine, the next table header ends it. */
const tomlName = (text, table) => new RegExp(`^\\s*\\[(?:${table})\\][^\\n]*\\n(?:(?!\\s*\\[[\\w.\\-"' ]+\\]\\s*(?:#|$))[^\\n]*\\n)*?\\s*name\\s*=\\s*["']([^"']+)["']`, 'm').exec(text);

const TEST_RE = /^(?:integration|e2e-tests?|acceptance)\/|(?:^|\/)(?:test|tests|__tests__|spec|specs|e2e|integration-tests)\/|(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.(?:py|go|rs|rb|cc|cpp)|[^/]+_spec\.rb|[^/]+Tests?\.(?:java|kt|cs|php|swift)|conftest\.py)$|\.(?:test|spec|e2e-spec)\.[cm]?[jt]sx?$/i;
const FIXTURE_RE = /(?:^|\/)(?:fixtures?|__fixtures__|__mocks__|mocks?|testdata|snapshots?)\//i;
const MIGRATION_RE = /(?:^|\/)(?:migrations?|migrate|alembic\/versions|db\/migrate|prisma\/migrations)\//i;
const SCHEMA_RE = /(?:^|\/)(?:schema\.prisma|[^/]+\.prisma|[^/]+\.graphql|[^/]+\.gql|openapi[^/]*\.(?:ya?ml|json)|swagger[^/]*\.(?:ya?ml|json)|[^/]+\.proto|schema\.sql)$/i;
const MANIFEST_RE = /(?:^|\/)(?:package\.json|Cargo\.toml|pyproject\.toml|setup\.py|setup\.cfg|requirements[^/]*\.txt|go\.mod|pom\.xml|build\.gradle(?:\.kts)?|Gemfile|composer\.json)$/;
const LOCKFILE_RE = /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|poetry\.lock|uv\.lock|go\.sum|Gemfile\.lock|composer\.lock|bun\.lockb?)$/;
const CONFIG_RE = /(?:^|\/)(?:tsconfig[^/]*\.json|jsconfig[^/]*\.json|\.eslintrc[^/]*|eslint\.config\.[cm]?js|\.prettierrc[^/]*|babel\.config\.[^/]+|vite\.config\.[^/]+|vitest\.config\.[^/]+|jest\.config\.[^/]+|webpack\.config\.[^/]+|rollup\.config\.[^/]+|next\.config\.[^/]+|nest-cli\.json|\.env[^/]*|Dockerfile[^/]*|docker-compose[^/]*\.ya?ml|Makefile|Procfile|[^/]+\.ini|tox\.ini|\.github\/workflows\/[^/]+\.ya?ml|\.gitlab-ci\.yml|lerna\.json|turbo\.json|nx\.json|rustfmt\.toml|clippy\.toml|\.cargo\/config(?:\.toml)?)$/i;
const DOC_RE = /\.(?:md|mdx|rst|txt|adoc)$/i;
const GENERATED_NAME_RE = /(?:\.generated\.|\.gen\.|_pb2(?:_grpc)?\.py$|\.pb\.go$|\.pb\.[cm]?[jt]s$|\.min\.[cm]?js$|\.d\.ts$|\.snap$)/i;
const GENERATED_HEADER_RE = /@generated|DO NOT EDIT|auto-?generated|Code generated by|This file (?:is|was) (?:automatically )?generated/i;
/** Small text files outside the indexed languages that the engine reads (bounded). */
const AUX_READ_RE = /(?:^|\/)(?:package\.json|tsconfig[^/]*\.json|jsconfig[^/]*\.json|Cargo\.toml|pyproject\.toml|setup\.cfg|go\.mod|\.causalloom\.json|\.env\.(?:example|sample|template))$|\.(?:sql|prisma|graphql|gql|proto|vue|svelte)$/i;
const MAX_AUX_BYTES = 400_000;

export function languageOf(filePath) {
  return LANGUAGE_BY_EXT.get(path.posix.extname(filePath).toLowerCase()) ?? 'other';
}

/**
 * Classify a path into review-relevant roles. Classification is path-based
 * (and header-based for generated code when content is available) and is
 * reported as heuristic metadata, not as a semantic fact.
 */
export function classifyPath(filePath, content) {
  const language = languageOf(filePath);
  const roles = [];
  if (VENDORED_RE.test(filePath)) roles.push('vendored');
  if (isBuildOutput(filePath, content)) roles.push('build-output');
  const generated = GENERATED_NAME_RE.test(filePath) || (typeof content === 'string' && GENERATED_HEADER_RE.test(content.slice(0, 800)));
  if (generated) roles.push('generated');
  if (TEST_RE.test(filePath)) roles.push('test');
  if (FIXTURE_RE.test(filePath)) roles.push('fixture');
  if (MIGRATION_RE.test(filePath)) roles.push('migration');
  if (SCHEMA_RE.test(filePath)) roles.push('schema');
  if (LOCKFILE_RE.test(filePath)) roles.push('lockfile');
  else if (MANIFEST_RE.test(filePath)) roles.push('manifest');
  if (CONFIG_RE.test(filePath)) roles.push('config');
  if (DOC_RE.test(filePath)) roles.push('docs');
  const primary = roles.includes('vendored') ? 'vendored'
    : roles.includes('generated') ? 'generated'
      : roles.includes('build-output') ? 'build-output'
        : roles.includes('lockfile') ? 'dependency-lock'
          : roles.includes('manifest') ? 'dependency-manifest'
            : roles.includes('migration') ? 'migration'
              : roles.includes('schema') ? 'schema'
                : roles.includes('test') || roles.includes('fixture') ? 'test'
                  : roles.includes('config') ? 'config'
                    : roles.includes('docs') ? 'docs'
                      : INDEXED_LANGUAGES.has(language) ? 'source'
                        : 'other';
  return { language, primary, roles };
}

function shouldRead(filePath, language) {
  return INDEXED_LANGUAGES.has(language) || AUX_READ_RE.test(filePath);
}

async function listFiles(root) {
  const listed = git(root, ['ls-files', '-co', '--exclude-standard', '-z']);
  if (listed !== null) {
    return { source: 'git', paths: [...new Set(listed.split('\0').filter(Boolean).map(file => file.replaceAll('\\', '/')))].sort() };
  }
  const paths = [];
  const stack = [''];
  while (stack.length && paths.length < LIMITS.maxFiles) {
    const dir = stack.pop();
    let entries;
    try { entries = await readdir(path.join(root, dir), { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const relative = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if ((!SKIP_DIRS.has(entry.name) || (/^(?:dist|build|target|coverage)$/.test(entry.name) && inSourceFolder(dir))) && !entry.name.startsWith('.')) stack.push(relative);
      } else if (entry.isFile() || entry.isSymbolicLink()) paths.push(relative);
    }
  }
  return { source: 'filesystem-walk', paths: paths.sort() };
}

/** `include` and `exclude` of .causalloom.json. A broken file must not stop the index: it is reported. */
async function readScope(root) {
  try {
    const config = validateProjectConfig(JSON.parse(await readFile(path.join(root, '.causalloom.json'), 'utf8')));
    return { included: pathMatcher(config.include), excluded: pathMatcher(config.exclude) };
  } catch (error) { return error.code === 'ENOENT' ? {} : { configProblem: `.causalloom.json is not valid (${error.message}); include and exclude are ignored` }; }
}
function asSource(classification) {
  if (!['build-output', 'vendored', 'generated'].includes(classification.primary)) return;
  classification.roles = classification.roles.filter(role => !['build-output', 'vendored', 'generated'].includes(role));
  classification.primary = classification.roles.includes('test') ? 'test' : 'source';
}

function gitInfo(root) {
  const head = git(root, ['rev-parse', '--verify', '-q', 'HEAD'])?.trim() || null;
  if (head === null && git(root, ['rev-parse', '--git-dir']) === null) return { available: false };
  const branch = git(root, ['rev-parse', '--abbrev-ref', 'HEAD'])?.trim() || null;
  const status = git(root, ['status', '--porcelain=v1', '--untracked-files=all']) ?? '';
  const dirtyPaths = status.split('\n').filter(Boolean).map(line => {
    let file = line.slice(3).trim();
    if (file.includes(' -> ')) file = file.split(' -> ').at(-1);
    if (file.startsWith('"') && file.endsWith('"')) { try { file = JSON.parse(file); } catch { /* keep */ } }
    return file;
  });
  return { available: true, head, branch, dirty: dirtyPaths.length > 0, dirtyPaths: dirtyPaths.slice(0, 500), dirtyPathCount: dirtyPaths.length };
}

function discoverPackages(files) {
  const packages = [];
  for (const [filePath, text] of Object.entries(files)) {
    const dir = path.posix.dirname(filePath);
    const normalizedDir = dir === '.' ? '' : dir;
    if (/(?:^|\/)package\.json$/.test(filePath)) {
      try {
        const json = JSON.parse(text);
        packages.push({ ecosystem: 'npm', name: typeof json.name === 'string' ? json.name : null, dir: normalizedDir, manifest: filePath,
          private: !!json.private, workspaces: Array.isArray(json.workspaces) ? json.workspaces : Array.isArray(json.workspaces?.packages) ? json.workspaces.packages : null,
          entryPoints: [json.main, json.module, json.types, typeof json.bin === 'string' ? json.bin : null, ...Object.values(typeof json.bin === 'object' && json.bin ? json.bin : {})].filter(value => typeof value === 'string'),
          dependencies: Object.keys(json.dependencies ?? {}).length, devDependencies: Object.keys(json.devDependencies ?? {}).length });
      } catch { packages.push({ ecosystem: 'npm', name: null, dir: normalizedDir, manifest: filePath, parseError: true }); }
    } else if (/(?:^|\/)Cargo\.toml$/.test(filePath)) {
      const name = tomlName(text, 'package')?.[1] ?? null;
      const workspace = /\[workspace\]/.test(text);
      packages.push({ ecosystem: 'cargo', name, dir: normalizedDir, manifest: filePath, workspace });
    } else if (/(?:^|\/)pyproject\.toml$/.test(filePath)) {
      const name = tomlName(text, 'project|tool\\.poetry')?.[1] ?? null;
      packages.push({ ecosystem: 'python', name, dir: normalizedDir, manifest: filePath });
    }
  }
  return packages.sort((a, b) => a.dir.localeCompare(b.dir) || a.manifest.localeCompare(b.manifest));
}

/** Nearest package (deepest directory prefix) owning a path. */
export function packageFor(packages, filePath) {
  let best = null;
  for (const pkg of packages) {
    if (pkg.dir === '' || filePath.startsWith(`${pkg.dir}/`)) {
      if (!best || pkg.dir.length > best.dir.length) best = pkg;
    }
  }
  return best;
}

export function hashContent(content) {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * Take a snapshot of a repository working tree.
 * @returns {Promise<RepoSnapshot>}
 */
/**
 * @param {string} rootPath
 * @param {{ limits?: object, previous?: object }} options `previous` lets unchanged files
 *   (same size, mtime, ctime and inode) reuse their content and hash instead of being re-read.
 */
export async function takeSnapshot(rootPath, { limits = LIMITS, previous = null } = {}) {
  const root = path.resolve(rootPath);
  const listing = await listFiles(root);
  const { included, excluded, configProblem } = await readScope(root);
  const excludedPaths = excluded ? listing.paths.filter(file => excluded(file)) : [];
  if (excluded) listing.paths = listing.paths.filter(file => !excluded(file));
  const entries = new Map();
  const contents = {};
  const omitted = { files: 0, bytes: 0, tooLarge: [], symlinks: [], readErrors: [], beyondFileLimit: 0 };
  let bytes = 0;
  let readCount = 0;
  for (const filePath of listing.paths.slice(0, limits.maxFiles)) {
    const classification = classifyPath(filePath);
    // `include` in .causalloom.json: the owner says this is source, whatever its folder is called.
    const wanted = included?.(filePath) ?? false;
    if (wanted) asSource(classification);
    const entry = { path: filePath, ...classification, read: false, hash: null, size: null };
    entries.set(filePath, entry);
    if (!shouldRead(filePath, classification.language)) continue;
    if (classification.primary === 'vendored' || classification.primary === 'build-output') continue;
    if (readCount >= limits.maxReadFiles) { omitted.files++; continue; }
    try {
      const stat = await lstat(path.join(root, filePath));
      // Never follow repository-controlled symlinks out of the worktree.
      if (stat.isSymbolicLink()) { omitted.files++; omitted.symlinks.push(filePath); continue; }
      if (!stat.isFile()) continue;
      entry.size = stat.size;
      entry.stat = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`;
      const prior = previous?.root === root ? previous.entries.get(filePath) : null;
      if (!wanted && prior?.primary === 'build-output' && prior.stat === entry.stat) { entries.set(filePath, prior); continue; }
      if (prior?.read && prior.stat === entry.stat && typeof previous.contents[filePath] === 'string') {
        const content = previous.contents[filePath];
        if (bytes + Buffer.byteLength(content) <= limits.maxTotalBytes) {
          contents[filePath] = content;
          bytes += Buffer.byteLength(content);
          readCount++;
          Object.assign(entry, { read: true, hash: prior.hash, primary: prior.primary, roles: prior.roles, reused: true });
          continue;
        }
      }
      const limit = INDEXED_LANGUAGES.has(classification.language) ? limits.maxFileBytes : MAX_AUX_BYTES;
      if (stat.size > limit || bytes + stat.size > limits.maxTotalBytes) {
        omitted.files++; omitted.bytes += stat.size; omitted.tooLarge.push(filePath); continue;
      }
      const content = await readFile(path.join(root, filePath), 'utf8');
      const reclassified = classifyPath(filePath, content);
      if (wanted) asSource(reclassified);
      entry.primary = reclassified.primary;
      entry.roles = reclassified.roles;
      if (entry.primary === 'build-output') continue;
      contents[filePath] = content;
      bytes += Buffer.byteLength(content);
      readCount++;
      entry.read = true;
      entry.hash = hashContent(content);
    } catch (error) {
      if (error.code !== 'ENOENT') omitted.readErrors.push({ path: filePath, message: error.message });
    }
  }
  if (excludedPaths.length) omitted.excluded = excludedPaths.length;
  if (configProblem) omitted.configProblem = configProblem;
  omitted.beyondFileLimit = Math.max(0, listing.paths.length - limits.maxFiles);
  const identity = createHash('sha256');
  for (const entry of [...entries.values()]) {
    identity.update(entry.path).update('\0').update(entry.hash ?? '-').update('\0');
  }
  const gitState = gitInfo(root);
  return {
    schema: SNAPSHOT_SCHEMA,
    id: identity.digest('hex').slice(0, 24),
    root,
    takenAt: new Date().toISOString(),
    listing: listing.source,
    git: gitState,
    entries,
    contents,
    packages: discoverPackages(contents),
    bytes,
    omitted,
    identityBasis: 'sha256 over every listed path plus the content hash of every read file; unread files are identified by path only'
  };
}

/** Build a snapshot from an in-memory file map (tests, base revisions, evaluation fixtures). */
export function snapshotFromFiles(files, { root = '<memory>', git: gitState = { available: false } } = {}) {
  const entries = new Map();
  const contents = {};
  const identity = createHash('sha256');
  for (const [filePath, content] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) {
    const classification = classifyPath(filePath, content);
    const hash = hashContent(content);
    entries.set(filePath, { path: filePath, ...classification, read: true, hash, size: Buffer.byteLength(content) });
    contents[filePath] = content;
    identity.update(filePath).update('\0').update(hash).update('\0');
  }
  return {
    schema: SNAPSHOT_SCHEMA, id: identity.digest('hex').slice(0, 24), root, takenAt: new Date().toISOString(),
    listing: 'in-memory', git: gitState, entries, contents, packages: discoverPackages(contents),
    bytes: Object.values(contents).reduce((sum, text) => sum + Buffer.byteLength(text), 0),
    omitted: { files: 0, bytes: 0, tooLarge: [], symlinks: [], readErrors: [], beyondFileLimit: 0 },
    identityBasis: 'sha256 over every path and content hash'
  };
}

/** Summarize a snapshot for tool output (bounded). */
export function describeSnapshot(snapshot) {
  const byLanguage = {};
  const byRole = {};
  for (const entry of snapshot.entries.values()) {
    byLanguage[entry.language] = (byLanguage[entry.language] ?? 0) + 1;
    byRole[entry.primary] = (byRole[entry.primary] ?? 0) + 1;
  }
  return {
    id: snapshot.id,
    root: snapshot.root,
    takenAt: snapshot.takenAt,
    git: snapshot.git.available
      ? { head: snapshot.git.head, branch: snapshot.git.branch, dirty: snapshot.git.dirty, dirtyPathCount: snapshot.git.dirtyPathCount }
      : { available: false },
    files: snapshot.entries.size,
    filesRead: Object.keys(snapshot.contents).length,
    bytesRead: snapshot.bytes,
    byLanguage, byRole,
    omitted: { files: snapshot.omitted.files, bytes: snapshot.omitted.bytes, tooLarge: snapshot.omitted.tooLarge.slice(0, 20), symlinks: snapshot.omitted.symlinks.slice(0, 20), readErrors: snapshot.omitted.readErrors.slice(0, 20), beyondFileLimit: snapshot.omitted.beyondFileLimit },
    identityBasis: snapshot.identityBasis
  };
}
