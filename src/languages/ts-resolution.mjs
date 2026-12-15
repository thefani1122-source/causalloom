/**
 * Project-local TypeScript/JavaScript module resolution over an in-memory
 * snapshot. It resolves only to files that exist in the snapshot; anything
 * else is reported as external or unresolved, never guessed.
 *
 * Supported: relative specifiers, Node16-style `.js` specifiers that point at
 * `.ts` sources, `index` files, `tsconfig`/`jsconfig` `paths` and `baseUrl`
 * taken from the *nearest* config to the importing file (following
 * project-local `extends`), and npm/yarn/pnpm workspace packages by name.
 */
import path from 'node:path';
import ts from 'typescript';

export const TS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const DTS_RE = /\.d\.[cm]?ts$/i;

const posix = path.posix;

function parseJsonLoose(fileName, text) {
  const parsed = ts.parseConfigFileTextToJson(fileName, text ?? '');
  return parsed.error ? null : parsed.config;
}

function isConfigFile(filePath) {
  return /(?:^|\/)(?:tsconfig|jsconfig)(?:\.[\w.-]+)?\.json$/i.test(filePath);
}

/** Read every tsconfig/jsconfig, apply project-local `extends`, keep paths/baseUrl. */
function loadConfigs(files) {
  const raw = new Map();
  for (const [filePath, text] of Object.entries(files)) {
    if (!isConfigFile(filePath) || typeof text !== 'string') continue;
    const config = parseJsonLoose(filePath, text);
    if (config) raw.set(filePath, config);
  }
  const resolved = new Map();
  const resolveOne = (filePath, seen = new Set()) => {
    if (resolved.has(filePath)) return resolved.get(filePath);
    const config = raw.get(filePath);
    if (!config || seen.has(filePath)) return null;
    seen.add(filePath);
    const dir = posix.dirname(filePath);
    let paths = null;
    let pathsBase = null;
    let baseUrl = null;
    const extendsList = Array.isArray(config.extends) ? config.extends : config.extends ? [config.extends] : [];
    for (const parentRef of extendsList) {
      if (typeof parentRef !== 'string' || !(parentRef.startsWith('./') || parentRef.startsWith('../'))) continue;
      let parentPath = posix.normalize(posix.join(dir, parentRef));
      if (!parentPath.endsWith('.json')) parentPath += '.json';
      const parent = resolveOne(parentPath, seen);
      if (parent) {
        if (parent.paths) { paths = parent.paths; pathsBase = parent.pathsBase; }
        if (parent.baseUrl !== null) baseUrl = parent.baseUrl;
      }
    }
    const options = config.compilerOptions ?? {};
    if (typeof options.baseUrl === 'string') baseUrl = posix.normalize(posix.join(dir, options.baseUrl));
    if (options.paths && typeof options.paths === 'object') {
      paths = options.paths;
      // TypeScript resolves `paths` relative to baseUrl when set, otherwise
      // relative to the config file that declares them.
      pathsBase = baseUrl ?? dir;
    } else if (paths && typeof options.baseUrl === 'string') {
      pathsBase = baseUrl;
    }
    const result = { file: filePath, dir: dir === '.' ? '' : dir, paths, pathsBase: pathsBase === '.' ? '' : pathsBase, baseUrl: baseUrl === '.' ? '' : baseUrl };
    resolved.set(filePath, result);
    return result;
  };
  for (const filePath of raw.keys()) resolveOne(filePath);
  // Only configs that actually configure resolution are useful for lookup.
  return [...resolved.values()].filter(config => config.paths || config.baseUrl !== null);
}

/** Workspace packages: every package.json with a name, keyed by package name. */
export function loadWorkspacePackages(files) {
  const packages = new Map();
  for (const [filePath, text] of Object.entries(files)) {
    if (!/(?:^|\/)package\.json$/.test(filePath) || typeof text !== 'string') continue;
    if (/(?:^|\/)node_modules\//.test(filePath)) continue;
    let json;
    try { json = JSON.parse(text); } catch { continue; }
    if (!json || typeof json.name !== 'string') continue;
    const dir = posix.dirname(filePath);
    const entryHints = [json.types, json.typings, json.module, json.main, json.source]
      .filter(value => typeof value === 'string');
    // Do not let a nested sample/fixture package shadow a real workspace
    // package of the same name: keep the shallowest declaration.
    const existing = packages.get(json.name);
    if (!existing || dir.split('/').length < existing.dir.split('/').length) {
      packages.set(json.name, { name: json.name, dir: dir === '.' ? '' : dir, entryHints });
    }
  }
  return packages;
}

function withExtensions(base) {
  const out = [base];
  for (const ext of TS_EXTENSIONS) out.push(base + ext);
  for (const ext of TS_EXTENSIONS) out.push(`${base}/index${ext}`);
  // Node16/ESM sources import `./x.js` while the file on disk is `./x.ts`.
  const jsExt = /\.(?:[cm]?js|jsx)$/.exec(base);
  if (jsExt) {
    const stem = base.slice(0, -jsExt[0].length);
    for (const ext of TS_EXTENSIONS) out.push(stem + ext);
  }
  return out;
}

function join(...parts) {
  return posix.normalize(posix.join(...parts.filter(part => part !== undefined && part !== null)));
}

export class TsModuleResolver {
  /** @param {Record<string,string>} files repository snapshot (code + manifests) */
  constructor(files, codePaths) {
    this.codePaths = new Set(codePaths ?? Object.keys(files));
    this.configs = loadConfigs(files).sort((a, b) => b.dir.length - a.dir.length);
    this.packages = loadWorkspacePackages(files);
    this.cache = new Map();
  }

  /** Nearest config whose directory contains the importing file. */
  configFor(fromFile) {
    for (const config of this.configs) {
      if (config.dir === '' || fromFile === config.dir || fromFile.startsWith(`${config.dir}/`)) return config;
    }
    return null;
  }

  firstExisting(candidates) {
    for (const candidate of candidates) {
      if (candidate.startsWith('..')) continue;
      const normalized = candidate.replace(/^\.\//, '').replace(/^\//, '');
      if (this.codePaths.has(normalized) && !DTS_RE.test(normalized)) return normalized;
    }
    // A declaration file is a weaker match than source, but still project-local.
    for (const candidate of candidates) {
      const normalized = candidate.replace(/^\.\//, '').replace(/^\//, '');
      if (this.codePaths.has(normalized)) return normalized;
    }
    return null;
  }

  /**
   * @returns {{ resolved: string|null, kind: 'relative'|'alias'|'base-url'|'workspace-package'|'external'|'unresolved' }}
   */
  resolve(specifier, fromFile) {
    const key = `${fromFile}\0${specifier}`;
    if (this.cache.has(key)) return this.cache.get(key);
    const result = this.#resolve(specifier, fromFile);
    this.cache.set(key, result);
    return result;
  }

  #resolve(specifier, fromFile) {
    if (specifier.startsWith('./') || specifier.startsWith('../') || specifier === '.' || specifier === '..') {
      const resolved = this.firstExisting(withExtensions(join(posix.dirname(fromFile), specifier)));
      return { resolved, kind: resolved ? 'relative' : 'unresolved' };
    }
    if (specifier.startsWith('/')) {
      const resolved = this.firstExisting(withExtensions(join(specifier.slice(1))));
      return { resolved, kind: resolved ? 'relative' : 'unresolved' };
    }
    if (/^(?:node|bun|deno):/.test(specifier)) return { resolved: null, kind: 'external' };
    const config = this.configFor(fromFile);
    if (config?.paths) {
      for (const [pattern, targets] of Object.entries(config.paths)) {
        if (!Array.isArray(targets)) continue;
        const star = pattern.indexOf('*');
        const prefix = star < 0 ? pattern : pattern.slice(0, star);
        const suffix = star < 0 ? '' : pattern.slice(star + 1);
        if (star < 0 ? specifier !== pattern : !(specifier.startsWith(prefix) && specifier.endsWith(suffix) && specifier.length >= prefix.length + suffix.length)) continue;
        const middle = star < 0 ? '' : specifier.slice(prefix.length, specifier.length - suffix.length);
        for (const target of targets) {
          if (typeof target !== 'string') continue;
          const resolved = this.firstExisting(withExtensions(join(config.pathsBase ?? '', target.replace('*', middle))));
          if (resolved) return { resolved, kind: 'alias' };
        }
      }
    }
    if (config && config.baseUrl !== null && config.baseUrl !== undefined) {
      const resolved = this.firstExisting(withExtensions(join(config.baseUrl, specifier)));
      if (resolved) return { resolved, kind: 'base-url' };
    }
    const workspace = this.#resolveWorkspacePackage(specifier);
    if (workspace) return { resolved: workspace, kind: 'workspace-package' };
    const looksLocalAlias = specifier.startsWith('@/') || specifier.startsWith('~/') || specifier.startsWith('#');
    return { resolved: null, kind: looksLocalAlias ? 'unresolved' : 'external' };
  }

  #resolveWorkspacePackage(specifier) {
    const parts = specifier.split('/');
    const nameLength = specifier.startsWith('@') ? 2 : 1;
    const name = parts.slice(0, nameLength).join('/');
    const pkg = this.packages.get(name);
    if (!pkg) return null;
    const subpath = parts.slice(nameLength).join('/');
    if (subpath) {
      return this.firstExisting([
        ...withExtensions(join(pkg.dir, subpath)),
        ...withExtensions(join(pkg.dir, 'src', subpath))
      ]);
    }
    const hinted = pkg.entryHints.flatMap(hint => {
      const stem = hint.replace(/\.d\.[cm]?ts$/, '').replace(/\.[cm]?[jt]sx?$/, '');
      const srcStem = stem.replace(/^(?:\.\/)?(?:dist|lib|build|out)\//, 'src/');
      return [...withExtensions(join(pkg.dir, srcStem)), ...withExtensions(join(pkg.dir, stem))];
    });
    return this.firstExisting([...withExtensions(join(pkg.dir, 'index')), ...withExtensions(join(pkg.dir, 'src', 'index')), ...hinted]);
  }
}
