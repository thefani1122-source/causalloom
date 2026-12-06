/**
 * The full engine regression suite is stored as a deterministic gzip payload
 * to keep Git transport compact. Rehydrate beside this file so its relative
 * imports resolve exactly as in the original test source, then register tests.
 */
import { readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';

const here = dirname(fileURLToPath(import.meta.url));
const generated = join(here, `.engine-${process.pid}.generated.mjs`);

try {
  const compressed = await readFile(new URL('./engine.test.mjs.gz', import.meta.url));
  const source = gunzipSync(compressed);
  await writeFile(generated, source, { flag: 'wx' });
  await import(pathToFileURL(generated).href);
} finally {
  await rm(generated, { force: true });
}
