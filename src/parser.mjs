import { inSourceFolder } from './snapshot.mjs';
import ts from 'typescript';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TsModuleResolver } from './languages/ts-resolution.mjs';

// TypeScript's bundled standard-library declarations (read from the installed
// `typescript` package, never from the analyzed repository). Parsed once per
// process and shared across Program rebuilds.
// The bundled build ships them next to itself in lib/.
const BUNDLED_LIB = fileURLToPath(new URL('./lib/', import.meta.url)).replace(/[\\/]$/, '');
const LIB_DIR = (existsSync(path.join(BUNDLED_LIB, 'lib.d.ts')) ? BUNDLED_LIB : path.dirname(ts.getDefaultLibFilePath({}))).replaceAll('\\', '/');
const libSourceFiles = new Map();
function libSourceFile(fileName, languageVersion) {
  if (!libSourceFiles.has(fileName)) {
    const text = existsSync(fileName) ? readFileSync(fileName, 'utf8') : undefined;
    libSourceFiles.set(fileName, text === undefined ? undefined : ts.createSourceFile(fileName, text, languageVersion, true, ts.ScriptKind.TS));
  }
  return libSourceFiles.get(fileName);
}
const isLibFile = fileName => fileName.startsWith(`${LIB_DIR}/`);

const CODE_EXT = new Set(['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs']);
const VIRTUAL_ROOT = '/__causalloom__';

export function normalizeProjectPath(value) {
  const normalized = path.posix.normalize(String(value).replaceAll('\\', '/').replace(/^\/+/, '').replace(/^\.\//, ''));
  if (normalized === '..' || normalized.startsWith('../')) throw new Error(`Project path escapes the repository: ${value}`);
  return normalized;
}

export function isCodeFile(filePath) {
  if (!CODE_EXT.has(path.extname(filePath).toLowerCase()) || /(^|\/)(node_modules|\.next|\.git|vendor|\.turbo)(\/|$)/.test(filePath)) return false;
  const output = /^(.*?)(?:^|\/)(?:dist|coverage|target)\//.exec(filePath);
  return !output || inSourceFolder(output[1]);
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

/**
 * Build a real TypeScript Program over an immutable in-memory repository snapshot.
 *
 * `reuse` enables incremental rebuilds: SourceFile objects are cached by
 * (path, content hash) and the previous Program is passed to TypeScript so
 * unchanged files keep their parsed ASTs and structure is reused.
 */
export function createProject(files, reuse = {}) {
  const normalized = new Map();
  for (const [rawPath, content] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) {
    if (typeof content !== 'string' || !isCodeFile(rawPath)) continue;
    const filePath = normalizeProjectPath(rawPath);
    if (normalized.has(filePath)) throw new Error(`Two input paths normalize to the same project file: ${filePath}`);
    normalized.set(filePath, content);
  }

  const pathToVirtual = new Map([...normalized.keys()].map(filePath => [filePath, `${VIRTUAL_ROOT}/${filePath}`]));
  const virtualToPath = new Map([...pathToVirtual].map(([filePath, virtual]) => [virtual, filePath]));
  const resolver = reuse.resolver ?? new TsModuleResolver(files, [...normalized.keys()]);
  const sourceFileCache = reuse.sourceFileCache ?? null;
  const contentHash = filePath => createHash('sha256').update(normalized.get(filePath)).digest('hex');
  const hashes = new Map();
  const hashOf = filePath => { if (!hashes.has(filePath)) hashes.set(filePath, contentHash(filePath)); return hashes.get(filePath); };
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
    experimentalDecorators: true,
    ...(reuse.withLib ? { noLib: false, lib: ['lib.es2023.d.ts', 'lib.dom.d.ts'], types: [] } : {}),
  };
  const host = ts.createCompilerHost(options, true);
  host.getCurrentDirectory = () => VIRTUAL_ROOT;
  host.getCanonicalFileName = fileName => fileName;
  host.useCaseSensitiveFileNames = () => true;
  host.getNewLine = () => '\n';
  host.getDefaultLibLocation = () => LIB_DIR;
  host.getDefaultLibFileName = opts => path.join(LIB_DIR, ts.getDefaultLibFileName(opts));
  host.fileExists = fileName => virtualToPath.has(fileName) || (reuse.withLib && isLibFile(fileName) && existsSync(fileName));
  host.readFile = fileName => {
    if (reuse.withLib && isLibFile(fileName)) return existsSync(fileName) ? readFileSync(fileName, 'utf8') : undefined;
    const filePath = virtualToPath.get(fileName);
    return filePath ? normalized.get(filePath) : undefined;
  };
  host.getSourceFile = (fileName, languageVersion, onError) => {
    if (reuse.withLib && isLibFile(fileName)) return libSourceFile(fileName, languageVersion);
    const filePath = virtualToPath.get(fileName);
    if (!filePath) return undefined;
    const content = normalized.get(filePath);
    if (content === undefined) { onError?.(`Missing virtual file ${fileName}`); return undefined; }
    if (sourceFileCache) {
      const cached = sourceFileCache.get(filePath);
      if (cached && cached.hash === hashOf(filePath)) return cached.sourceFile;
    }
    let sourceFile = ts.createSourceFile(fileName, content, languageVersion, true, scriptKindFor(filePath));
    // In a file without imports or exports, `declare module 'x'` replaces x for the whole program, even when x is a
    // package of this repository. Such a file is meant to add to x: read it as a module, which TypeScript merges.
    const replacesProjectModule = !ts.isExternalModule(sourceFile) && sourceFile.statements.some(item => ts.isModuleDeclaration(item) && ts.isStringLiteral(item.name) && virtualToPath.has(pathToVirtual.get(resolver.resolve(item.name.text, filePath).resolved)));
    if (replacesProjectModule) sourceFile = ts.createSourceFile(fileName, `${content}${content.endsWith('\n') ? '' : ' /**/ '}export {};`, languageVersion, true, scriptKindFor(filePath));
    sourceFileCache?.set(filePath, { hash: hashOf(filePath), sourceFile });
    return sourceFile;
  };
  host.resolveModuleNames = (moduleNames, containingFile) => moduleNames.map(specifier => {
    const from = virtualToPath.get(containingFile);
    if (!from) return undefined;
    const { resolved } = resolver.resolve(specifier, from);
    if (!resolved) return undefined;
    const resolvedFileName = pathToVirtual.get(resolved);
    if (!resolvedFileName) return undefined;
    const ext = path.extname(resolved).toLowerCase();
    const extension = /\.d\.[cm]?ts$/i.test(resolved) ? ts.Extension.Dts
      : ext === '.tsx' ? ts.Extension.Tsx
      : ext === '.jsx' ? ts.Extension.Jsx
      : ['.js', '.mjs', '.cjs'].includes(ext) ? ts.Extension.Js
      : ext === '.mts' ? ts.Extension.Mts
      : ext === '.cts' ? ts.Extension.Cts : ts.Extension.Ts;
    return { resolvedFileName, extension, isExternalLibraryImport: false };
  });

  const rootNames = [...normalized.keys()].map(filePath => pathToVirtual.get(filePath));
  const program = ts.createProgram({ rootNames, options, host, oldProgram: reuse.oldProgram });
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
    if (reuse.skipFunctionIndex) { parsedFiles.push({ path: filePath, sourceFile, functions, contentHash: hashOf(filePath) }); continue; }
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
    parsedFiles.push({ path: filePath, sourceFile, functions, contentHash: hashOf(filePath) });
  }
  return { files: normalized, parsedFiles, diagnostics, program, checker, resolver, pathToVirtual, isProjectFile: fileName => virtualToPath.has(fileName), pathOf: sourceFile => virtualToPath.get(sourceFile.fileName) };
}

export function parseProject(files, reuse) {
  return createProject(files, reuse);
}

export { ts };
