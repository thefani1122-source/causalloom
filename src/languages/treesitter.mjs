/**
 * Shared loading and helpers for Tree-sitter based adapters.
 *
 * Tree-sitter provides exact syntax trees and nothing more: no types, no
 * name resolution, no module system. Adapters built on it resolve names only
 * through bindings visible in the source (imports, definitions, `self`) and
 * label every such relationship as heuristic. The WASM runtime and grammars
 * are optional dependencies; when they are missing the adapters report
 * themselves unavailable and the files are listed as not analyzed.
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync } from 'node:zlib';

const require = createRequire(import.meta.url);
let runtime = null;
const languages = new Map();

/** A WASM file shipped beside the bundled build, else the one in its npm package. */
function wasmPathOf(packageName, file) {
  const bundled = fileURLToPath(new URL(`./wasm/${file}`, import.meta.url));
  return existsSync(bundled) ? bundled : require.resolve(`${packageName}/${file}`);
}

export async function loadGrammar(packageName, wasmFile) {
  if (!runtime) {
    const module = await import('web-tree-sitter');
    await module.Parser.init({ locateFile: file => wasmPathOf('web-tree-sitter', file) });
    runtime = module;
  }
  if (!languages.has(wasmFile)) {
    const packed = fileURLToPath(new URL(`./wasm/${wasmFile}.br`, import.meta.url)); // the bundled build ships large grammars compressed
    const source = existsSync(packed) ? new Uint8Array(brotliDecompressSync(readFileSync(packed))) : wasmPathOf(packageName, packageName === 'tree-sitter-wasms' ? `out/${wasmFile}` : wasmFile);
    languages.set(wasmFile, await runtime.Language.load(source));
  }
  const parser = new runtime.Parser();
  parser.setLanguage(languages.get(wasmFile));
  return parser;
}

export const lineOf = node => node.startPosition.row + 1;
export const endLineOf = node => node.endPosition.row + 1;
export const spanOfNode = node => ({ startLine: node.startPosition.row + 1, startColumn: node.startPosition.column + 1, endLine: node.endPosition.row + 1, endColumn: node.endPosition.column + 1 });

/** Named children of a node, as an array. */
export function namedChildren(node) {
  const out = [];
  for (let index = 0; index < node.namedChildCount; index++) out.push(node.namedChild(index));
  return out;
}

/** Depth-first walk; `visit` returns false to skip a subtree. */
export function walk(node, visit) {
  const stack = [node];
  while (stack.length) {
    const current = stack.pop();
    if (visit(current) === false) continue;
    for (let index = current.namedChildCount - 1; index >= 0; index--) stack.push(current.namedChild(index));
  }
}

/** Parse, run `fn(tree)`, and always free the WASM-side tree. */
export function withTree(parser, content, fn) {
  const tree = parser.parse(content);
  try { return fn(tree); } finally { tree.delete(); }
}
