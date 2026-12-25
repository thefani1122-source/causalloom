/**
 * Opt-in semantic second opinion from Pyright (Python) and rust-analyzer (Rust).
 *
 * The Tree-sitter adapters stay syntactic: their edges are never upgraded or
 * overwritten. When enabled, this service asks a language server about a
 * bounded set of locations (call sites in and into the targets, references to
 * the targets, diagnostics on changed lines) and returns the answers next to
 * CausalLoom's own, each with provenance:
 *   server, server version, LSP request, snapshot id, configuration hash,
 *   environment fingerprint, exact position, target, outcome and evidence class.
 * Outcomes: agree | conflict (both named, different project symbols: both are
 * shown) | gain (only the server names a project symbol) | server-external |
 * server-none | server-non-symbol | ours-only | position-not-found | error.
 * `static-derived` is used only where the server actually returned a target.
 *
 * Enabling: Engine option `semantic: { languages: ['python','rust'] }` or the
 * environment variable CAUSALLOOM_SEMANTIC=python,rust (or "all").
 * Python uses the interpreter in CAUSALLOOM_PYTHON, else `python3` on PATH; no
 * virtual environment is created or chosen automatically. rust-analyzer runs
 * with build scripts, proc macros and cargo check disabled, a private target
 * directory and toolchain auto-install off: no repository code is executed.
 *
 * Operation: servers start lazily, one per language and engine; each request
 * has a timeout; a run has a query budget; a crashed server is restarted once
 * per run; a server that cannot start or crashes twice is reported
 * unavailable and the review continues without it. Answers are cached on disk
 * per snapshot, keyed by server version, configuration hash and environment
 * fingerprint; a fingerprint change discards the cache and says so.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EVIDENCE } from '../languages/contract.mjs';
import { LspClient } from '../languages/lsp-client.mjs';

export const SEMANTIC_SCHEMA = 'causalloom.semantic.v1';
const CACHE_FORMAT = 'semantic-cache.v1';
const MAX_CACHE_FILES = 16;

export const SERVER_DEFAULTS = {
  python: {
    command: 'pyright-langserver', args: ['--stdio'], languageId: 'python', extensions: ['.py', '.pyi'],
    settings: { python: { analysis: { autoSearchPaths: true, diagnosticMode: 'openFilesOnly', useLibraryCodeForTypes: true } } },
    configFiles: ['pyrightconfig.json', 'pyproject.toml', 'setup.cfg']
  },
  rust: {
    command: 'rust-analyzer', args: [], languageId: 'rust', extensions: ['.rs'], settings: {},
    initializationOptions: { cargo: { buildScripts: { enable: false } }, procMacro: { enable: false }, checkOnSave: false, check: { workspace: false }, cachePriming: { enable: true } },
    capabilities: { experimental: { serverStatusNotification: true } },
    waitForQuiescent: true,
    configFiles: ['Cargo.toml', 'Cargo.lock', 'rust-toolchain', 'rust-toolchain.toml', 'rust-analyzer.toml', '.cargo/config.toml']
  }
};

const hash = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');

/** Languages enabled by CAUSALLOOM_SEMANTIC (python, rust, all; empty = off). */
export function semanticLanguagesFromEnv(env = process.env) {
  const raw = String(env.CAUSALLOOM_SEMANTIC ?? '').trim().toLowerCase();
  if (!raw || raw === '0' || raw === 'off' || raw === 'false') return [];
  if (raw === 'all' || raw === '1' || raw === 'on' || raw === 'true') return ['python', 'rust'];
  return raw.split(/[,\s]+/).filter(language => language in SERVER_DEFAULTS);
}

function onPath(command, env = process.env) {
  if (command.includes('/')) return existsSync(command) ? command : null;
  for (const dir of String(env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, command);
    try { if (statSync(candidate).isFile()) return candidate; } catch { /* not here */ }
  }
  return null;
}

/** Python environment: interpreter facts and installed distributions (no repository code runs). */
function pythonEnvironment(root, interpreterSetting) {
  const interpreter = interpreterSetting ? onPath(interpreterSetting) ?? interpreterSetting : onPath('python3') ?? onPath('python');
  const details = { interpreter, source: interpreterSetting ? 'CAUSALLOOM_PYTHON' : 'PATH', issues: [] };
  if (!interpreter) return { fingerprint: hash('no-interpreter'), details: { ...details, issues: ['No Python interpreter found; Pyright resolves stdlib and project code only.'] } };
  try {
    const script = "import sys,sysconfig,json;p=sysconfig.get_paths();print(json.dumps({'executable':sys.executable,'version':sys.version.split()[0],'prefix':sys.prefix,'purelib':p.get('purelib'),'platlib':p.get('platlib')}))";
    // -I: isolated (ignores PYTHON* variables and the current directory); -S: no site hooks.
    const info = JSON.parse(execFileSync(interpreter, ['-I', '-S', '-c', script], { cwd: os.tmpdir(), timeout: 10000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    const distributions = new Set();
    for (const dir of new Set([info.purelib, info.platlib].filter(Boolean))) {
      try { for (const name of readdirSync(dir)) if (/\.(?:dist|egg)-info$/.test(name)) distributions.add(name); } catch { /* missing */ }
    }
    Object.assign(details, { executable: info.executable, version: info.version, prefix: info.prefix, distributions: distributions.size });
    for (const venv of ['.venv', 'venv', 'env']) if (existsSync(path.join(root, venv, 'pyvenv.cfg')) && !String(info.prefix).startsWith(path.join(root, venv))) details.issues.push(`A virtual environment exists at ${venv}/ but is not used; set CAUSALLOOM_PYTHON=${venv}/bin/python to use it.`);
    return { fingerprint: hash([info.executable, info.version, info.prefix, [...distributions].sort()]), details, pythonPath: info.executable };
  } catch (error) {
    details.issues.push(`The interpreter could not be queried (${String(error.message).slice(0, 120)}).`);
    return { fingerprint: hash(['interpreter-failed', interpreter]), details };
  }
}

/**
 * Configuration files the server itself reads from disk (Cargo manifests, lockfile, toolchain, server config).
 * They are not source files, so the snapshot does not hold them: they are listed with `git ls-files` (read-only)
 * and read from the working tree, which is what the server sees.
 */
function configFilesOnDisk(root, patterns) {
  try {
    const listed = execFileSync('git', ['ls-files', '-z', '--', ...patterns], { cwd: root, timeout: 10000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 8 * 1024 * 1024 });
    return listed.split('\0').filter(Boolean).slice(0, 2000);
  } catch {
    return patterns.filter(file => !file.includes('*') && existsSync(path.join(root, file)));
  }
}

/** Rust environment: lockfile, manifests and toolchain file contents (nothing is executed). */
function rustEnvironment(root) {
  const files = configFilesOnDisk(root, ['Cargo.toml', '*/Cargo.toml', 'Cargo.lock', 'rust-toolchain', 'rust-toolchain.toml']);
  const parts = files.filter(file => /(?:^|\/)(?:Cargo\.(?:toml|lock)|rust-toolchain(?:\.toml)?)$/.test(file)).sort();
  const details = { manifests: parts.filter(file => file.endsWith('Cargo.toml')).length, lockfile: parts.includes('Cargo.lock'), issues: [] };
  if (!details.lockfile) details.issues.push('No Cargo.lock at the root: dependency versions are whatever cargo metadata resolves, and rust-analyzer may need network access to fetch them.');
  return { fingerprint: hash(parts.map(file => { try { return [file, hash(readFileSync(path.join(root, file), 'utf8'))]; } catch { return [file, null]; } })), details };
}

/**
 * rust-analyzer loads the workspace with `cargo metadata`, which creates or updates Cargo.lock.
 * Recent rust-analyzer redirects that lockfile to a scratch path; older versions write it into
 * the repository. The oldest release this project verified not to write one (on a crate without Cargo.lock) is below; older ones
 * are not started unless CAUSALLOOM_RUST_ANALYZER_UNVERIFIED=1. Whatever the version, lockfiles are
 * compared before and after every run, and a change is reported (never undone). A repository without
 * a root Cargo.lock also gets CARGO_RESOLVER_LOCKFILE_PATH outside the repository: 1.100 needs it.
 */
export const RUST_ANALYZER_VERIFIED_SINCE = '2025-09-14'; // 1.90.0; bisected: 1.89.0 (2025-08-04) creates Cargo.lock, 1.90, 1.91, 1.93 and 1.97 do not

/** Release date from `rust-analyzer --version`, e.g. "rust-analyzer 1.97.0 (2d8144b 2026-07-07)". */
export function rustAnalyzerDate(versionText) {
  return /\b(\d{4}-\d{2}-\d{2})\)?\s*$/.exec(String(versionText).trim())?.[1] ?? null;
}

/** Content hash (or null when absent) of the Cargo.lock next to every Cargo.toml and at the root. */
export function cargoLockState(root) {
  const manifests = configFilesOnDisk(root, ['Cargo.toml', '*/Cargo.toml']);
  const dirs = new Set(['.', ...manifests.map(file => path.posix.dirname(file))]);
  const state = {};
  for (const dir of [...dirs].slice(0, 500)) {
    const file = dir === '.' ? 'Cargo.lock' : `${dir}/Cargo.lock`;
    try { state[file] = hash(readFileSync(path.join(root, file))); } catch { state[file] = null; }
  }
  return state;
}

export function cargoLockChanges(before, after) {
  return Object.keys({ ...before, ...after }).filter(file => (before[file] ?? null) !== (after[file] ?? null))
    .map(file => ({ file, change: before[file] == null ? 'created' : after[file] == null ? 'removed' : 'modified' }));
}

export class SemanticService {
  /**
   * @param {{ root: string, cacheDir?: string|null, languages?: string[], servers?: object, python?: { interpreter?: string },
   *   requestTimeoutMs?: number, startupTimeoutMs?: number, maxQueries?: number, idleMs?: number }} options
   */
  constructor({ root, cacheDir = null, languages = semanticLanguagesFromEnv(), servers = {}, python = {}, requestTimeoutMs = 30000, startupTimeoutMs = 300000, maxQueries = 400, idleMs = 120000 } = {}) {
    this.root = root;
    this.cacheDir = cacheDir ? path.join(cacheDir, 'semantic') : null;
    this.languages = new Set(languages);
    this.servers = Object.fromEntries(Object.entries(SERVER_DEFAULTS).map(([language, defaults]) => [language, { ...defaults, ...(servers[language] ?? {}) }]));
    this.python = { interpreter: python.interpreter ?? process.env.CAUSALLOOM_PYTHON ?? null };
    this.requestTimeoutMs = requestTimeoutMs;
    this.startupTimeoutMs = startupTimeoutMs;
    this.maxQueries = maxQueries;
    this.idleMs = idleMs;
    this.running = new Map();
    this.unavailable = new Map();
  }

  enabled(language) { return this.languages.has(language); }

  status() {
    const servers = {};
    for (const language of Object.keys(SERVER_DEFAULTS)) {
      const server = this.servers[language];
      if (!this.enabled(language)) servers[language] = { state: 'disabled', enable: `CAUSALLOOM_SEMANTIC=${language}` };
      else if (this.unavailable.has(language)) servers[language] = { state: 'unavailable', reason: this.unavailable.get(language) };
      else if (this.running.has(language)) servers[language] = { state: 'running', server: this.running.get(language).version };
      else servers[language] = { state: onPath(server.command) ? 'not-started' : 'not-installed', command: server.command };
    }
    return { schema: SEMANTIC_SCHEMA, servers, adapterCapabilities: 'unchanged: Python and Rust adapters remain syntactic; server answers are reported separately per relationship' };
  }

  #environment(language) {
    return language === 'python' ? pythonEnvironment(this.root, this.python.interpreter) : rustEnvironment(this.root);
  }

  #configHash(language) {
    const server = this.servers[language];
    const fileHash = file => { try { return hash(readFileSync(path.join(this.root, file), 'utf8')); } catch { return null; } };
    return hash([server.command, server.args, server.settings, server.initializationOptions ?? null, (server.configFiles ?? []).map(file => [file, fileHash(file)])]).slice(0, 16);
  }

  async #start(language, environment) {
    const server = this.servers[language];
    const executable = onPath(server.command);
    if (!executable) throw new Error(`${server.command} is not installed (not found on PATH)`);
    if (language === 'rust' && path.basename(server.command) === 'rust-analyzer' && process.env.CAUSALLOOM_RUST_ANALYZER_UNVERIFIED !== '1') {
      let versionText = '';
      try { versionText = execFileSync(executable, ['--version'], { cwd: os.tmpdir(), timeout: 20000, encoding: 'utf8', env: { ...process.env, RUSTUP_AUTO_INSTALL: '0' }, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* reported below */ }
      const date = rustAnalyzerDate(versionText);
      if (!date || date < RUST_ANALYZER_VERIFIED_SINCE) {
        throw new Error(`${versionText || 'rust-analyzer (version unknown)'} is not started: versions released before ${RUST_ANALYZER_VERIFIED_SINCE} were not verified to keep cargo metadata from creating or updating Cargo.lock in the repository (1.89 does). Install a newer rust-analyzer, or set CAUSALLOOM_RUST_ANALYZER_UNVERIFIED=1 to accept that risk; a changed lockfile is then reported`);
      }
    }
    let quiescentResolve;
    const quiescent = new Promise(resolve => { quiescentResolve = resolve; if (!server.waitForQuiescent) resolve(); });
    const diagnostics = new Map();
    const env = language === 'rust'
      ? { CARGO_TARGET_DIR: path.join(os.tmpdir(), `causalloom-ra-target-${hash(this.root).slice(0, 12)}`), RUSTUP_AUTO_INSTALL: '0', CARGO_NET_OFFLINE: process.env.CARGO_NET_OFFLINE ?? 'false', ...(existsSync(path.join(this.root, 'Cargo.lock')) ? {} : { CARGO_RESOLVER_LOCKFILE_PATH: path.join(os.tmpdir(), `causalloom-ra-lock-${hash(this.root).slice(0, 12)}`, 'Cargo.lock') }), ...(server.env ?? {}) }
      : { ...(server.env ?? {}) };
    const settings = language === 'python' && environment.pythonPath ? { ...server.settings, python: { ...server.settings.python, pythonPath: environment.pythonPath } } : server.settings;
    const client = new LspClient(executable, server.args, {
      cwd: this.root, env, settings,
      onNotification: (method, params) => {
        if (method === 'experimental/serverStatus' && params?.quiescent) quiescentResolve();
        if (method === 'textDocument/publishDiagnostics' && params?.uri) diagnostics.set(params.uri, params.diagnostics ?? []);
      }
    });
    const withTimeout = (promise, ms, what) => {
      let timer;
      return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} within ${ms} ms`)), ms); timer.unref?.(); })]).finally(() => clearTimeout(timer));
    };
    try {
      const init = await withTimeout(client.initialize(this.root, { capabilities: server.capabilities, initializationOptions: server.initializationOptions }), this.startupTimeoutMs, `${server.command} did not initialize`);
      await withTimeout(quiescent, this.startupTimeoutMs, `${server.command} did not finish loading the workspace`);
      const version = init?.serverInfo ? `${init.serverInfo.name} ${init.serverInfo.version ?? ''}`.trim() : server.command;
      const state = { client, version, opened: new Set(), diagnostics, languageId: server.languageId };
      this.running.set(language, state);
      return state;
    } catch (error) {
      await client.close().catch(() => {});
      throw error;
    }
  }

  #touch(language) {
    const state = this.running.get(language);
    if (!state) return;
    clearTimeout(state.idleTimer);
    state.idleTimer = setTimeout(() => this.#stop(language), this.idleMs);
    state.idleTimer.unref?.();
  }

  async #stop(language) {
    const state = this.running.get(language);
    if (!state) return;
    this.running.delete(language);
    clearTimeout(state.idleTimer);
    await state.client.close().catch(() => {});
  }

  async close() { await Promise.all([...this.running.keys()].map(language => this.#stop(language))); }

  async #loadCache(language, snapshotId, identity) {
    if (!this.cacheDir) return { answers: {}, status: 'disabled' };
    const file = path.join(this.cacheDir, `${language}-${snapshotId}.json`);
    try {
      const data = JSON.parse(await readFile(file, 'utf8'));
      if (data.format !== CACHE_FORMAT) return { answers: {}, status: 'miss' };
      if (data.identity.environment !== identity.environment) return { answers: {}, status: 'stale-environment', previous: data.identity.environment.slice(0, 12) };
      if (data.identity.server !== identity.server || data.identity.config !== identity.config) return { answers: {}, status: 'stale-server-or-config' };
      return { answers: data.answers ?? {}, status: 'hit' };
    } catch { return { answers: {}, status: 'miss' }; }
  }

  async #saveCache(language, snapshotId, identity, answers) {
    if (!this.cacheDir) return;
    await mkdir(this.cacheDir, { recursive: true, mode: 0o700 });
    const file = path.join(this.cacheDir, `${language}-${snapshotId}.json`);
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temp, JSON.stringify({ format: CACHE_FORMAT, identity, answers }), { mode: 0o600 });
    await rename(temp, file);
    // Bounded: keep the most recent files only.
    const entries = await readdir(this.cacheDir).catch(() => []);
    const withTimes = await Promise.all(entries.filter(name => name.endsWith('.json')).map(async name => ({ name, mtime: (await stat(path.join(this.cacheDir, name)).catch(() => ({ mtimeMs: 0 }))).mtimeMs })));
    for (const old of withTimes.sort((a, b) => b.mtime - a.mtime).slice(MAX_CACHE_FILES)) await rm(path.join(this.cacheDir, old.name), { force: true });
  }

  /**
   * Second opinion for target symbols of one language.
   * @param {{ index: CodeIndex, symbolIds: string[], changedLines?: Map<string, Array<[number, number]>>, signal?: AbortSignal, maxQueries?: number }} request
   */
  async analyze({ index, symbolIds, changedLines = new Map(), signal = null, maxQueries = this.maxQueries }) {
    const symbols = symbolIds.map(id => index.symbols.get(id)).filter(symbol => symbol && symbol.language in SERVER_DEFAULTS);
    const byLanguage = new Map();
    for (const symbol of symbols) { if (!byLanguage.has(symbol.language)) byLanguage.set(symbol.language, []); byLanguage.get(symbol.language).push(symbol); }
    const results = [];
    for (const [language, targets] of byLanguage) results.push(await this.#analyzeLanguage(language, targets, index, { changedLines, signal, maxQueries }));
    return { schema: SEMANTIC_SCHEMA, status: this.status(), results };
  }

  async #analyzeLanguage(language, targets, index, { changedLines, signal, maxQueries }) {
    const server = this.servers[language];
    const contents = index.snapshot.contents;
    const out = { language, provenance: null, calls: [], references: [], diagnostics: [], unknowns: [], limits: { maxQueries, queries: 0, truncated: false }, cache: null };
    if (!this.enabled(language)) { out.unavailable = `disabled (enable with CAUSALLOOM_SEMANTIC=${language})`; return out; }
    if (this.unavailable.has(language)) { out.unavailable = this.unavailable.get(language); return out; }
    if (index.snapshot.listing === 'in-memory') out.unknowns.push('This snapshot is a committed revision, not the working tree: files the analysis opens are sent to the server with their snapshot text, but every other file the server reads comes from the working tree on disk, which may differ.');
    const environment = this.#environment(language);
    const configHash = this.#configHash(language);
    out.environment = { fingerprint: environment.fingerprint.slice(0, 16), ...environment.details };

    // Queries: call sites inside the targets, call sites that reach them (callers incl. name-only), and references to each target.
    const queries = [];
    const seen = new Set();
    const addCall = (file, call) => {
      const key = `def:${file}:${call.line}:${call.column}:${call.member}`;
      if (seen.has(key)) return;
      seen.add(key);
      queries.push({ kind: 'definition', key, file, call });
    };
    for (const symbol of targets) {
      for (const ref of index.callsOut.get(symbol.id) ?? []) addCall(ref.file, index.call(ref));
      for (const site of index.callers(symbol.id, { limit: 100, includeNameOnly: true })?.items ?? []) {
        const call = (index.callsOut.get(site.from) ?? []).map(ref => ({ ref, call: index.call(ref) })).find(item => item.call.line === site.line);
        if (call) addCall(call.ref.file, call.call);
      }
      queries.push({ kind: 'references', key: `refs:${symbol.id}`, symbol });
    }
    const references = queries.filter(query => query.kind === 'references');
    const definitions = queries.filter(query => query.kind === 'definition');
    // References first (one per target), then definitions up to the budget.
    const planned = [...references, ...definitions].slice(0, maxQueries);
    if (planned.length < queries.length) { out.limits.truncated = true; out.unknowns.push(`${queries.length - planned.length} quer(ies) beyond the budget of ${maxQueries} were not sent.`); }

    let identity = { server: null, config: configHash, environment: environment.fingerprint };
    let state = this.running.get(language) ?? null;
    let restarts = 0;
    const ensure = async () => {
      if (state && !state.client.closed) return state;
      if (state?.client.closed) {
        this.running.delete(language);
        if (++restarts > 1) throw new Error(`${server.command} exited twice during this run`);
        out.unknowns.push(`${server.command} exited and was restarted once.`);
      }
      state = await this.#start(language, environment);
      return state;
    };
    // Read-only check: lockfiles before the server can run cargo, compared again before returning.
    const locksBefore = language === 'rust' ? cargoLockState(this.root) : null;
    const checkWrites = async () => {
      if (!locksBefore) return;
      const changes = cargoLockChanges(locksBefore, cargoLockState(this.root));
      if (!changes.length) return;
      const list = changes.map(item => `${item.file} ${item.change}`).join(', ');
      out.environment.issues.push(`The repository changed while rust-analyzer ran (${list}); CausalLoom did not undo it. The server is stopped for this session.`);
      out.repositoryChanges = changes;
      await this.#stop(language);
      this.unavailable.set(language, `${server.command} changed the repository (${list}); stopped`);
    };
    // The server version is part of the cache identity, so the server is started first (lazily, once per engine).
    let cache;
    try {
      await ensure();
      identity = { ...identity, server: state.version };
      cache = await this.#loadCache(language, index.snapshot.id, identity);
    } catch (error) {
      const reason = `${server.command}: ${String(error.message).slice(0, 600)}`;
      this.unavailable.set(language, reason);
      out.unavailable = reason;
      out.unknowns.push('No semantic answers: the review continues with CausalLoom\'s own (syntactic/heuristic) relationships.');
      await checkWrites();
      return out;
    }
    const answers = cache.answers;
    out.cache = { status: cache.status, ...(cache.previous ? { previousEnvironment: cache.previous, note: 'the environment changed since the cached answers; they were discarded' } : {}) };
    out.provenance = { server: identity.server, configHash, environmentFingerprint: environment.fingerprint.slice(0, 16), snapshot: index.snapshot.id, buildScripts: language === 'rust' ? 'disabled' : undefined, procMacros: language === 'rust' ? 'disabled' : undefined };

    const opened = new Set();
    const open = async file => {
      await ensure();
      if (state.opened.has(file)) return;
      const text = contents[file];
      if (typeof text !== 'string') return;
      state.client.open(path.join(this.root, file), state.languageId, text);
      state.opened.add(file);
      opened.add(file);
    };
    const ask = async query => {
      if (query.key in answers) return answers[query.key];
      if (signal?.aborted) throw new Error('cancelled');
      out.limits.queries++;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await ensure();
          if (query.kind === 'definition') {
            await open(query.file);
            const position = calleePosition(contents[query.file], query.call);
            if (!position) return (answers[query.key] = { outcome: 'position-not-found' });
            const found = await state.client.definition(path.join(this.root, query.file), position.line, position.character, { timeoutMs: this.requestTimeoutMs });
            return (answers[query.key] = { position, locations: found.slice(0, 5).map(item => relativeLocation(this.root, item)) });
          }
          const symbol = query.symbol;
          await open(symbol.file);
          const position = namePosition(contents[symbol.file], symbol);
          if (!position) return (answers[query.key] = { outcome: 'position-not-found' });
          const found = await state.client.references(path.join(this.root, symbol.file), position.line, position.character, { timeoutMs: this.requestTimeoutMs });
          return (answers[query.key] = { position, locations: found.slice(0, 200).map(item => relativeLocation(this.root, item)), total: found.length });
        } catch (error) {
          if (state?.client.closed && attempt === 0) continue; // crashed: restart once and retry
          return { error: String(error.message).slice(0, 200) }; // not cached: a timeout may succeed next time
        } finally { this.#touch(language); }
      }
      return { error: 'server unavailable' };
    };

    const errors = [];
    try {
      for (const query of planned) {
        const answer = await ask(query);
        if (answer.error) errors.push(answer.error);
        if (query.kind === 'definition') out.calls.push(compareDefinition(index, query, answer, identity));
        else out.references.push(compareReferences(index, query.symbol, answer, identity));
      }
    } catch (error) {
      out.unknowns.push(`Stopped early: ${error.message}.`);
      if (!state || state.client.closed) { this.unavailable.set(language, `${server.command}: ${error.message}`); out.unavailable = this.unavailable.get(language); }
    }
    if (errors.length) out.unknowns.push(`${errors.length} request(s) failed (${[...new Set(errors)].slice(0, 3).join('; ')}); those relationships keep CausalLoom's own resolution only.`);

    // Diagnostics the server published for opened files, on changed lines first.
    if (state) {
      await new Promise(resolve => setTimeout(resolve, opened.size ? 300 : 0));
      for (const [uri, list] of state.diagnostics) {
        const file = path.relative(this.root, new URL(uri).pathname).split(path.sep).join('/');
        if (!targets.some(symbol => symbol.file === file) && !changedLines.has(file)) continue;
        for (const item of list) {
          const line = item.range.start.line + 1;
          const onChangedLine = (changedLines.get(file) ?? []).some(([start, end]) => line >= start && line <= end);
          out.diagnostics.push({ file, line, code: item.code ?? null, severity: ['error', 'warning', 'information', 'hint'][(item.severity ?? 1) - 1], message: String(item.message).slice(0, 300), onChangedLine, source: item.source ?? identity.server, evidence: EVIDENCE.STATIC });
        }
      }
      out.diagnostics.sort((a, b) => Number(b.onChangedLine) - Number(a.onChangedLine) || a.file.localeCompare(b.file) || a.line - b.line);
      const missingImports = out.diagnostics.filter(item => /reportMissingImports|reportMissingModuleSource|unresolved-import/.test(String(item.code)));
      if (missingImports.length) {
        out.environment.complete = false;
        out.environment.issues.push(`${missingImports.length} import(s) could not be resolved in this environment (e.g. ${missingImports[0].message.slice(0, 80)}); calls into them stay unresolved.`);
      }
      out.diagnostics = out.diagnostics.slice(0, 40);
    }
    await this.#saveCache(language, index.snapshot.id, identity, answers).catch(error => out.unknowns.push(`Cache not written: ${error.message}`));
    out.counts = Object.fromEntries(['agree', 'conflict', 'gain', 'server-external', 'server-none', 'server-non-symbol', 'ours-only', 'position-not-found', 'error'].map(key => [key, out.calls.filter(item => item.outcome === key).length]));
    if (language === 'python') out.unknowns.push('Pyright does not see monkeypatching, setattr/getattr with computed names, dynamic imports, decorators that replace functions at runtime, or star-import side effects; such sites stay unresolved.');
    else out.unknowns.push('rust-analyzer runs without build scripts and proc macros: items generated by them, cfg-disabled code and macro-expanded calls may be missing.');
    await checkWrites();
    return out;
  }
}

function relativeLocation(root, item) {
  const inside = item.file && item.file.startsWith(`${root}${path.sep}`);
  return { file: inside ? path.relative(root, item.file).split(path.sep).join('/') : item.file, line: item.line + 1, character: item.character + 1, inProject: !!inside };
}

const escapeRe = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 0-based position of a call's callee name. */
export function calleePosition(text, call) {
  const lines = typeof text === 'string' ? text.split('\n') : [];
  const member = String(call.member ?? '').replace(/!$/, '');
  if (!member || !/^[\p{L}_][\p{L}\p{N}_]*$/u.test(member)) return null;
  const patterns = [new RegExp(`\\b${escapeRe(member)}\\s*(?:::\\s*<[^()]*>\\s*)?[(!]`, 'u'), new RegExp(`\\b${escapeRe(member)}\\b`, 'u')];
  for (const pattern of patterns) {
    for (let line = call.line - 1; line <= Math.min((call.endLine ?? call.line) - 1, lines.length - 1); line++) {
      const from = line === call.line - 1 ? Math.max(0, (call.column ?? 1) - 1) : 0;
      const match = pattern.exec(lines[line].slice(from));
      if (match) return { line, character: from + match.index };
    }
  }
  return null;
}

/** 0-based position of a declaration's name on its first lines. */
function namePosition(text, symbol) {
  const lines = typeof text === 'string' ? text.split('\n') : [];
  const re = new RegExp(`\\b${escapeRe(symbol.name)}\\b`, 'u');
  for (let line = symbol.startLine - 1; line < Math.min(symbol.startLine + 2, lines.length); line++) {
    const from = line === symbol.startLine - 1 ? Math.max(0, (symbol.startColumn ?? 1) - 1) : 0;
    const match = re.exec(lines[line].slice(from));
    if (match) return { line, character: from + match.index };
  }
  return null;
}

function symbolAtLocation(index, location) {
  if (!location.inProject) return null;
  const lines = String(index.snapshot.contents[location.file] ?? '').split('\n');
  const name = /^[\p{L}\p{N}_]+/u.exec((lines[location.line - 1] ?? '').slice(location.character - 1))?.[0];
  if (!name) return null;
  let best = null;
  for (const id of index.fileSymbols.get(location.file) ?? []) {
    const symbol = index.symbols.get(id);
    if (symbol.kind === 'module' || symbol.name !== name || location.line < symbol.startLine || location.line > symbol.endLine) continue;
    if (!best || symbol.endLine - symbol.startLine < best.endLine - best.startLine) best = symbol;
  }
  return best;
}

const sameTarget = (index, a, b) => a === b || index.symbols.get(a)?.container === b || index.symbols.get(b)?.container === a;

function compareDefinition(index, query, answer, identity) {
  const { call, file } = query;
  const ours = { to: call.to ?? null, qualifiedName: call.to ? index.symbols.get(call.to)?.qualifiedName ?? null : null, resolution: call.resolution, method: call.method, evidence: call.evidence };
  const base = { file, line: call.line, column: call.column, call: call.name, from: index.symbols.get(call.from)?.qualifiedName ?? null, ours, request: 'textDocument/definition', server: identity.server };
  if (answer.error) return { ...base, outcome: 'error', error: answer.error };
  if (answer.outcome) return { ...base, outcome: answer.outcome };
  const locations = answer.locations ?? [];
  if (!locations.length) return { ...base, outcome: call.to ? 'ours-only' : 'server-none', serverAnswer: null };
  const inProject = locations.filter(item => item.inProject);
  if (!inProject.length) return { ...base, outcome: 'server-external', serverAnswer: { location: locations[0], evidence: EVIDENCE.STATIC } };
  const symbols = inProject.map(item => ({ item, symbol: symbolAtLocation(index, item) })).filter(entry => entry.symbol);
  if (!symbols.length) return { ...base, outcome: 'server-non-symbol', serverAnswer: { location: inProject[0], note: 'a variable, parameter or import alias, not a declaration CausalLoom records', evidence: EVIDENCE.STATIC } };
  const serverAnswer = { to: symbols[0].symbol.id, qualifiedName: symbols[0].symbol.qualifiedName, location: symbols[0].item, evidence: EVIDENCE.STATIC };
  if (!call.to) return { ...base, outcome: 'gain', serverAnswer, note: `CausalLoom: ${call.resolution} (${call.method}); the server names ${serverAnswer.qualifiedName}` };
  if (symbols.some(entry => sameTarget(index, entry.symbol.id, call.to))) return { ...base, outcome: 'agree', serverAnswer };
  return { ...base, outcome: 'conflict', serverAnswer, note: `CausalLoom (${call.method}, ${call.evidence}) names ${ours.qualifiedName}; ${identity.server} names ${serverAnswer.qualifiedName}. Both are shown; neither is chosen.` };
}

function compareReferences(index, symbol, answer, identity) {
  const base = { target: { id: symbol.id, qualifiedName: symbol.qualifiedName, file: symbol.file, line: symbol.startLine }, request: 'textDocument/references', server: identity.server };
  if (answer.error) return { ...base, outcome: 'error', error: answer.error };
  if (answer.outcome) return { ...base, outcome: answer.outcome };
  const ours = index.callers(symbol.id, { limit: 500, includeNameOnly: true })?.items ?? [];
  const oursAt = new Set(ours.map(site => `${site.file}:${site.line}`));
  const serverRefs = (answer.locations ?? []).filter(item => item.inProject).map(item => ({ file: item.file, line: item.line, from: index.enclosingSymbol(item.file, item.line)?.qualifiedName ?? null, alsoFoundByCausalLoom: oursAt.has(`${item.file}:${item.line}`), evidence: EVIDENCE.STATIC }));
  const serverAt = new Set(serverRefs.map(item => `${item.file}:${item.line}`));
  const oursOnly = ours.filter(site => !serverAt.has(`${site.file}:${site.line}`)).map(site => ({ file: site.file, line: site.line, resolution: site.resolution, method: site.method ?? site.via ?? null, evidence: site.evidence ?? EVIDENCE.HEURISTIC }));
  return {
    ...base, total: answer.total ?? serverRefs.length,
    confirmed: serverRefs.filter(item => item.alsoFoundByCausalLoom).length,
    serverOnly: serverRefs.filter(item => !item.alsoFoundByCausalLoom).slice(0, 25),
    oursOnly: oursOnly.slice(0, 25),
    note: 'references include non-call uses (imports, assignments, type positions); ours-only items are CausalLoom call edges the server did not list, which can be heuristic over-matches or uses the server cannot see.'
  };
}
