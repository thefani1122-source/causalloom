#!/usr/bin/env node
/**
 * A scripted language server for tests (no Pyright or rust-analyzer needed).
 *
 * FAKE_LSP=1        required (the file is otherwise inert, since `node --test` loads files under test/)
 * FAKE_LSP_DEFS     JSON: identifier → "relative/file:line[:character]" (line 1-based, character 0-based)
 * FAKE_LSP_REFS     JSON: identifier → ["relative/file:line", …] answered for references requests
 * FAKE_LSP_MODE     normal | hang (never answers definition/references) | crash (exits on the first one)
 *                   | crash-once (exits on the first one, unless FAKE_LSP_MARKER exists; creates it)
 * FAKE_LSP_VERSION  serverInfo.version
 * FAKE_LSP_DIAG     JSON: "relative/file" → [{ line, message, code }] published on didOpen
 */
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// `node --test` also loads files under test/: do nothing unless started as a server.
if (process.env.FAKE_LSP !== '1') process.exit(0);

const defs = JSON.parse(process.env.FAKE_LSP_DEFS ?? '{}');
const refs = JSON.parse(process.env.FAKE_LSP_REFS ?? '{}');
const diags = JSON.parse(process.env.FAKE_LSP_DIAG ?? '{}');
const mode = process.env.FAKE_LSP_MODE ?? 'normal';
const documents = new Map();
let root = process.cwd();
let buffer = Buffer.alloc(0);

const send = message => {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }));
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
};
const location = spec => {
  const [file, line, character = '0'] = spec.split(':');
  const start = { line: Number(line) - 1, character: Number(character) };
  return { uri: pathToFileURL(path.join(root, file)).href, range: { start, end: start } };
};
const wordAt = (uri, position) => {
  const text = documents.get(uri) ?? '';
  const line = text.split('\n')[position.line] ?? '';
  return /^[A-Za-z_][A-Za-z0-9_]*/.exec(line.slice(position.character))?.[0] ?? null;
};

function handle(message) {
  if (message.method === 'initialize') {
    root = fileURLToPath(message.params.rootUri);
    send({ id: message.id, result: { capabilities: { definitionProvider: true, referencesProvider: true }, serverInfo: { name: 'fake-lsp', version: process.env.FAKE_LSP_VERSION ?? '0.0.1' } } });
  } else if (message.method === 'shutdown') send({ id: message.id, result: null });
  else if (message.method === 'exit') process.exit(0);
  else if (message.method === 'textDocument/didOpen') {
    const { uri, text } = message.params.textDocument;
    documents.set(uri, text);
    const rel = path.relative(root, fileURLToPath(uri));
    if (diags[rel]) send({ method: 'textDocument/publishDiagnostics', params: { uri, diagnostics: diags[rel].map(item => ({ range: { start: { line: item.line - 1, character: 0 }, end: { line: item.line - 1, character: 1 } }, message: item.message, code: item.code, severity: 1, source: 'fake-lsp' })) } });
  } else if (message.method === 'textDocument/definition' || message.method === 'textDocument/references') {
    if (mode === 'hang') return;
    if (mode === 'crash') process.exit(3);
    if (mode === 'crash-once' && !existsSync(process.env.FAKE_LSP_MARKER)) { writeFileSync(process.env.FAKE_LSP_MARKER, 'x'); process.exit(3); }
    const word = wordAt(message.params.textDocument.uri, message.params.position);
    if (message.method === 'textDocument/definition') send({ id: message.id, result: word && defs[word] ? [location(defs[word])] : [] });
    else send({ id: message.id, result: (word && refs[word] ? refs[word] : []).map(location) });
  } else if (message.id !== undefined && message.method) send({ id: message.id, result: null });
}

process.stdin.on('data', chunk => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const end = buffer.indexOf('\r\n\r\n');
    if (end < 0) return;
    const length = Number(/Content-Length: *(\d+)/i.exec(buffer.subarray(0, end).toString())[1]);
    if (buffer.length < end + 4 + length) return;
    const message = JSON.parse(buffer.subarray(end + 4, end + 4 + length).toString());
    buffer = buffer.subarray(end + 4 + length);
    handle(message);
  }
});
process.stdin.on('end', () => process.exit(0));
