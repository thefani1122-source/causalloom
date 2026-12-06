import ts from 'typescript';
import { createHash } from 'node:crypto';
import path from 'node:path';

const CODE_EXT = new Set(['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs']);
const EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const VIRTUAL_ROOT = '/__causalloom__';

export function normalizeProjectPath(value) {
  const normalized = path.posix.normalize(String(value).replaceAll('\\', '/').replace(/^\/+/, '').replace(/^\.\//, ''));
  if (normalized === '..' || normalized.startsWith('../')) throw new Error(`Project path escapes the repository: ${value}`);
  return normalized;
}

export function isCodeFile(filePath) {
  return CODE_EXT.has(path.extname(filePath).toLowerCase()) &&
    !/(^|\/)(node_modules|dist|build|coverage|\.next|\.git|vendor|target|\.turbo)(\/|$)/.test(filePath);
}

export function scriptKindFor(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.tsx') return ts.ScriptKind.TSX;
  if (ext === '.jsx') return ts.ScriptKind.JSX;
  if (['.js', '.mjs', '.cjs'].includes(ext)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

export function stableId(...parts) {
  return createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 24);
}

export function sourceEvidence(sourceFile, node, filePath) {
  const startOffset = node.getStart(sourceFile, false);
  const endOffset = node.getEnd();
  const startLC = sourceFile.getLineAndCharacterOfPosition(startOffset);
  const endLC = sourceFile.getLineAndCharacterOfPosition(endOffset);
  return {
    file: normalizeProjectPath(filePath),
    startOffset,
    endOffset,
    startLine: startLC.line + 1,
    startColumn: startLC.character + 1,
    endLine: endLC.line + 1,
    endColumn: endLC.character + 1,
    excerpt: sourceFile.text.slice(startOffset, Math.min(endOffset, startOffset + 320)).replace(/\s+/g, ' ').trim(),
    basis: 'typescript-ast'
  };
}

export function nodeText(sourceFile, node) {
  return node.getText(sourceFile).replace(/\s+/g, ' ').trim();
}

export function calleeName(expression, sourceFile) {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return `${nodeText(sourceFile, expression.expression)}.${expression.name.text}`;
  if (ts.isElementAccessExpression(expression)) return nodeText(sourceFile, expression);
  return nodeText(sourceFile, expression);
}

export function isFunctionLike(node) {
  return ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) || ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) || ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node);
}

function functionLabel(node, sourceFile) {
  if (node.name && ts.isIdentifier(node.name)) return node.name.text;
  const parent = node.parent;
  if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  if (parent && ts.isPropertyAssignment(parent)) return nodeText(sourceFile, parent.name);
  if (parent && ts.isMethodDeclaration(parent)) return nodeText(sourceFile, parent.name);
  return `<anonymous:${sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1}>`;
}

function parsePathAliases(files) {
  let best;
  for (const [rawPath, text] of Object.entries(files)) {
    const filePath = normalizeProjectPath(rawPath);
    if (!/(?:^|\/)(?:tsconfig|jsconfig)(?:\.[\w.-]+)?\.json$/i.test(filePath)) continue;
    const depth = filePath.split('/').length;
    if (!best || depth < best.depth) {
      const parsed = ts.parseConfigFileTextToJson(filePath, text);
      if (!parsed.error && parsed.config?.compilerOptions?.paths) best = { depth, base: path.posix.dirname(filePath), paths: parsed.config.compilerOptions.paths };
    }
  }
  return best;
}

function resolveProjectModule(specifier, containingFile, pathToVirtual, aliasConfig) {
  const from = normalizeProjectPath(containingFile.slice(VIRTUAL_ROOT.length + 1));
  let candidates = [];
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), specifier));
    candidates = [base, ...EXTENSIONS.map(ext => base + ext), ...EXTENSIONS.map(ext => `${base}/index${ext}`)];
    if (base.endsWith('.js')) candidates.push(...EXTENSIONS.map(ext => base.slice(0, -3) + ext));
  } else if (specifier.startsWith('/')) {
    const base = normalizeProjectPath(specifier);
    candidates = [base, ...EXTENSIONS.map(ext => base + ext)];
  } else if (aliasConfig) {
    for (const [pattern, targets] of Object.entries(aliasConfig.paths ?? {})) {
      const star = pattern.indexOf('*');
      const prefix = star < 0 ? pattern : pattern.slice(0, star);
      const suffix = star < 0 ? '' : pattern.slice(star + 1);
      if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) continue;
      const middle = specifier.slice(prefix.length, specifier.length - suffix.length || undefined);
      for (const target of targets) {
        const targetPath = path.posix.normalize(path.posix.join(aliasConfig.base, target.replace('*', middle)));
        candidates.push(targetPath, ...EXTENSIONS.map(ext => targetPath + ext), ...EXTENSIONS.map(ext => `${targetPath}/index${ext}`));
      }
    }
  }
  for (const candidate of candidates) {
    const normalized = normalizeProjectPath(candidate);
    const virtual = pathToVirtual.get(normalized);
    if (virtual) return virtual;
  }
  return undefined;
}

/** Build a real TypeScript Program over an immutable in-memory repository snapshot. */
export function createProject(files) {
  const normalized = new Map();
  for (const [rawPath, content] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) {
    if (typeof content !== 'string' || !isCodeFile(rawPath)) continue;
    const filePath = normalizeProjectPath(rawPath);
    if (normalized.has(filePath)) throw new Error(`Two input paths normalize to the same project file: ${filePath}`);
    normalized.set(filePath, content);
  }

  const pathToVirtual = new Map([...normalized.keys()].map(filePath => [filePath, `${VIRTUAL_ROOT}/${filePath}`]));
  const virtualToPath = new Map([...pathToVirtual].map(([filePath, virtual]) => [virtual, filePath]));
  const aliases = parsePathAliases(files);
  const options = {
    allowJs: true,
    checkJs: false,
    noLib: true,
    noResolve: false,
    skipLibCheck: true,
    strict: false,
    target: ts.ScriptTarget.Latest,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.Preserve,
  };
  const host = ts.createCompilerHost(options, true);
  host.getCurrentDirectory = () => VIRTUAL_ROOT;
  host.getCanonicalFileName = fileName => fileName;
  host.useCaseSensitiveFileNames = () => true;
  host.getNewLine = () => '\n';
  host.fileExists = fileName => virtualToPath.has(fileName) || fileName === `${VIRTUAL_ROOT}/__no_lib__.d.ts`;
  host.readFile = fileName => {
    const filePath = virtualToPath.get(fileName);
    return filePath ? normalized.get(filePath) : undefined;
  };
  host.getSourceFile = (fileName, languageVersion, onError) => {
    const filePath = virtualToPath.get(fileName);
    if (!filePath) return undefined;
    const content = normalized.get(filePath);
    if (content === undefined) { onError?.(`Missing virtual file ${fileName}`); return undefined; }
    return ts.createSourceFile(fileName, content, languageVersion, true, scriptKindFor(filePath));
  };
  host.resolveModuleNames = (moduleNames, containingFile) => moduleNames.map(specifier => {
    const resolvedFileName = resolveProjectModule(specifier, containingFile, pathToVirtual, aliases);
    if (!resolvedFileName) return undefined;
    const filePath = virtualToPath.get(resolvedFileName);
    const ext = path.extname(filePath ?? '').toLowerCase();
    const extension = ['.tsx', '.jsx'].includes(ext) ? (ext === '.tsx' ? ts.Extension.Tsx : ts.Extension.Jsx)
      : ['.js', '.mjs', '.cjs'].includes(ext) ? ts.Extension.Js
      : ['.mts'].includes(ext) ? ts.Extension.Mts
      : ['.cts'].includes(ext) ? ts.Extension.Cts : ts.Extension.Ts;
    return { resolvedFileName, extension, isExternalLibraryImport: false };
  });

  const rootNames = [...normalized.keys()].map(filePath => pathToVirtual.get(filePath));
  const program = ts.createProgram({ rootNames, options, host });
  const checker = program.getTypeChecker();
  const parsedFiles = [];
  const diagnostics = [];
  for (const filePath of [...normalized.keys()]) {
    const virtual = pathToVirtual.get(filePath);
    const sourceFile = program.getSourceFile(virtual);
    if (!sourceFile) continue;
    for (const diagnostic of sourceFile.parseDiagnostics ?? []) {
      const position = diagnostic.start ?? 0;
      const location = sourceFile.getLineAndCharacterOfPosition(position);
      diagnostics.push({
        kind: 'parse-error', path: filePath, line: location.line + 1, column: location.character + 1,
        message: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'), certainty: 'observed'
      });
    }
    const functions = [];
    const visit = node => {
      if (isFunctionLike(node)) {
        const label = functionLabel(node, sourceFile);
        const startLine = sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        const endLine = sourceFile.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
        const evidence = sourceEvidence(sourceFile, node, filePath);
        const id = stableId('function', filePath, label, evidence.startOffset, evidence.endOffset);
        functions.push({ id, name: label, path: filePath, startLine, endLine, node, sourceFile, evidence });
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    parsedFiles.push({ path: filePath, sourceFile, functions, contentHash: createHash('sha256').update(normalized.get(filePath)).digest('hex') });
  }
  return { files: normalized, parsedFiles, diagnostics, program, checker, pathOf: sourceFile => virtualToPath.get(sourceFile.fileName) };
}

export function parseProject(files) {
  return createProject(files);
}

export { ts };
