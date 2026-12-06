#!/usr/bin/env node
/**
 * Load the complete MCP implementation from its compressed source payload.
 * Keeping the implementation as one gzip blob avoids transport truncation;
 * the expanded module is written beside this loader so relative imports remain
 * stable. The implementation exports startMcpServer and does not run its
 * direct-execution guard when imported from this temporary module path.
 */
import { readFile, writeFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';

const here = dirname(fileURLToPath(import.meta.url));
const generated = join(here, `.mcp-server-${process.pid}.generated.mjs`);

try {
  const compressed = await readFile(new URL('./mcp-server.mjs.gz', import.meta.url));
  await writeFile(generated, gunzipSync(compressed), { flag: 'wx' });
  const implementation = await import(pathToFileURL(generated).href);
  await implementation.startMcpServer(process.argv[2] ?? '.');
} finally {
  await rm(generated, { force: true });
}
