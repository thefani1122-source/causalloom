/**
 * Build the self-contained distribution in plugin/dist/: one JavaScript file with the
 * TypeScript compiler inside, TypeScript's standard library declarations and
 * the Tree-sitter grammars. It needs Node.js and nothing else, which is what
 * lets the plugin run right after it is downloaded, without npm install.
 *
 *   node scripts/build.mjs           write plugin/dist/
 *   node scripts/build.mjs --check   fail when plugin/dist/ does not match the sources
 */
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants } from 'node:zlib';

/** Grammars of the languages served by src/languages/typed; compressed, because their tables are large and repetitive. */
const TYPED_GRAMMARS = ['go', 'java', 'kotlin', 'c_sharp', 'php', 'ruby', 'swift', 'cpp'];

const root = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(import.meta.url);
const check = process.argv.includes('--check');
const dist = path.join(root, 'plugin', 'dist');
const out = check ? await mkdtemp(path.join(os.tmpdir(), 'causalloom-dist-')) : dist;

if (!check) await rm(dist, { recursive: true, force: true });
await mkdir(path.join(out, 'lib'), { recursive: true });
await mkdir(path.join(out, 'wasm'), { recursive: true });

await build({
  absWorkingDir: root,
  entryPoints: ['src/cli.mjs'],
  outfile: path.join(out, 'causalloom.mjs'),
  bundle: true, platform: 'node', format: 'esm', target: 'node20', minify: true, legalComments: 'none', charset: 'utf8',
  // The TypeScript compiler is CommonJS and calls require() for Node built-ins.
  banner: { js: "import { createRequire as __createRequire } from 'node:module';\nimport { fileURLToPath as __toPath } from 'node:url';\nconst require = __createRequire(import.meta.url), __filename = __toPath(import.meta.url), __dirname = __toPath(new URL('.', import.meta.url));" },
  define: { CAUSALLOOM_BUNDLED_VERSION: JSON.stringify(JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).version) },
  logLevel: 'warning'
});

// Starts on every file the agent opens, so it is its own small file.
await build({ absWorkingDir: root, entryPoints: ['src/notes/hook.mjs'], outfile: path.join(out, 'hook.mjs'), bundle: true, platform: 'node', format: 'esm', target: 'node20', minify: true, legalComments: 'none', charset: 'utf8', logLevel: 'warning' });

const typescript = path.dirname(require.resolve('typescript'));
for (const file of (await readdir(typescript)).filter(name => /^lib\..*d\.ts$/.test(name)).sort()) await cp(path.join(typescript, file), path.join(out, 'lib', file));
for (const [name, file] of [['web-tree-sitter', 'tree-sitter.wasm'], ['tree-sitter-python', 'tree-sitter-python.wasm'], ['tree-sitter-rust', 'tree-sitter-rust.wasm']]) await cp(require.resolve(`${name}/${file}`), path.join(out, 'wasm', file), { mode: 0 });
for (const grammar of TYPED_GRAMMARS) {
  const source = await readFile(require.resolve(`tree-sitter-wasms/out/tree-sitter-${grammar}.wasm`));
  await writeFile(path.join(out, 'wasm', `tree-sitter-${grammar}.wasm.br`), brotliCompressSync(source, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: source.length } }));
}

const packageDir = name => { const entry = require.resolve(name === 'typescript' ? 'typescript' : `${name}/${name === 'web-tree-sitter' ? 'tree-sitter.wasm' : `${name}.wasm`}`); return name === 'typescript' ? path.dirname(path.dirname(entry)) : path.dirname(entry); };
const notices = [];
for (const [name, files] of [['typescript', ['LICENSE.txt', 'ThirdPartyNoticeText.txt']], ['web-tree-sitter', ['LICENSE']], ['tree-sitter-python', ['LICENSE']], ['tree-sitter-rust', ['LICENSE']]]) {
  const { version } = JSON.parse(await readFile(path.join(packageDir(name), 'package.json'), 'utf8'));
  notices.push(`${'='.repeat(78)}\n${name} ${version}\n${'='.repeat(78)}\n`);
  for (const file of files) notices.push(`${(await readFile(path.join(packageDir(name), file), 'utf8')).replaceAll('\r\n', '\n').trim()}\n`);
}
{
  const dir = path.dirname(require.resolve('tree-sitter-wasms/package.json'));
  const { version } = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'));
  notices.push(`${'='.repeat(78)}\ntree-sitter-wasms ${version}: compiled grammars ${TYPED_GRAMMARS.join(', ')}\n${'='.repeat(78)}\n`, `${(await readFile(path.join(dir, 'LICENSE'), 'utf8')).trim()}\n\nThe grammars themselves (github.com/tree-sitter/tree-sitter-<language>, fwcd/tree-sitter-kotlin,\nalex-pinkus/tree-sitter-swift) are distributed under the MIT License.\n`);
}
await writeFile(path.join(out, 'THIRD_PARTY_NOTICES.txt'), `dist/ contains the following third-party software.\n\n${notices.join('\n')}`);

if (check) {
  const list = async dir => (await readdir(dir, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile()).map(entry => path.relative(dir, path.join(entry.parentPath, entry.name))).sort();
  const expected = await list(out);
  const actual = await list(dist).catch(() => []);
  const stale = [...new Set([...expected, ...actual])].filter(file => !expected.includes(file) || !actual.includes(file));
  for (const file of expected.filter(name => actual.includes(name))) if (!(await readFile(path.join(out, file))).equals(await readFile(path.join(dist, file)))) stale.push(file);
  await rm(out, { recursive: true, force: true });
  if (stale.length) { console.error(`plugin/dist/ is out of date (${stale.slice(0, 5).join(', ')}). Run: npm run build`); process.exit(1); }
  console.log('plugin/dist/ matches the sources.');
}
