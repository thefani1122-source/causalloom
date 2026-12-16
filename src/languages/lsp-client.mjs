/**
 * Minimal Language Server Protocol client over stdio (JSON-RPC 2.0 with
 * Content-Length framing).
 *
 * Used to ask an external semantic engine (Pyright, rust-analyzer) about
 * locations CausalLoom extracted syntactically. Only what that needs is
 * implemented: initialize/shutdown, didOpen, requests with timeouts, and
 * polite answers to the server's own requests (configuration, capability
 * registration, progress tokens). Nothing here edits files: no workspace
 * edits are ever applied.
 */
import { spawn } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

export class LspClient {
  /**
   * @param {string} command
   * @param {string[]} args
   * @param {{ cwd?: string, env?: object, settings?: object, onNotification?: (method: string, params: any) => void }} options
   */
  constructor(command, args, { cwd, env, settings = {}, onNotification = () => {} } = {}) {
    this.process = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    this.settings = settings;
    this.onNotification = onNotification;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = Buffer.alloc(0);
    this.stderr = '';
    this.closed = false;
    this.process.stdout.on('data', chunk => this.#receive(chunk));
    this.process.stderr.on('data', chunk => { this.stderr = (this.stderr + chunk).slice(-20000); });
    this.process.on('error', error => this.#failAll(error));
    this.process.on('exit', code => { this.closed = true; this.#failAll(new Error(`language server exited (${code}): ${this.stderr.slice(-500)}`)); });
  }

  #failAll(error) {
    for (const { reject, timer } of this.pending.values()) { clearTimeout(timer); reject(error); }
    this.pending.clear();
  }

  #send(message) {
    if (this.closed) throw new Error('language server is not running');
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }), 'utf8');
    this.process.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
    this.process.stdin.write(body);
  }

  #receive(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const length = Number(/Content-Length: *(\d+)/i.exec(this.buffer.subarray(0, headerEnd).toString('ascii'))?.[1]);
      if (!Number.isFinite(length)) { this.buffer = this.buffer.subarray(headerEnd + 4); continue; }
      if (this.buffer.length < headerEnd + 4 + length) return;
      const message = JSON.parse(this.buffer.subarray(headerEnd + 4, headerEnd + 4 + length).toString('utf8'));
      this.buffer = this.buffer.subarray(headerEnd + 4 + length);
      this.#dispatch(message);
    }
  }

  #dispatch(message) {
    if (message.id !== undefined && (message.result !== undefined || message.error !== undefined) && message.method === undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(`${pending.method}: ${message.error.message}`));
      else pending.resolve(message.result);
      return;
    }
    if (message.id !== undefined && message.method) {
      // A request from the server. Answer what a passive client can answer; refuse edits.
      let result = null;
      if (message.method === 'workspace/configuration') result = (message.params?.items ?? []).map(item => this.#setting(item.section));
      else if (message.method === 'workspace/workspaceFolders') result = this.workspaceFolders ?? [];
      else if (message.method === 'workspace/applyEdit') result = { applied: false, failureReason: 'read-only client' };
      this.#send({ id: message.id, result });
      return;
    }
    if (message.method) this.onNotification(message.method, message.params);
  }

  #setting(section) {
    if (!section) return this.settings;
    return section.split('.').reduce((value, key) => (value && typeof value === 'object' ? value[key] : undefined), this.settings) ?? null;
  }

  request(method, params, { timeoutMs = 60000 } = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method}: no answer within ${timeoutMs} ms`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try { this.#send({ id, method, params }); } catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }

  notify(method, params) { this.#send({ method, params }); }

  async initialize(rootPath, { capabilities = {}, initializationOptions } = {}) {
    const rootUri = pathToFileURL(rootPath).href;
    this.workspaceFolders = [{ uri: rootUri, name: 'root' }];
    const result = await this.request('initialize', {
      processId: process.pid, rootUri, rootPath, workspaceFolders: this.workspaceFolders, initializationOptions,
      capabilities: {
        workspace: { configuration: true, workspaceFolders: true },
        textDocument: { definition: { linkSupport: false }, references: {}, synchronization: { didSave: false }, publishDiagnostics: { relatedInformation: false } },
        window: { workDoneProgress: true },
        ...capabilities
      }
    }, { timeoutMs: 120000 });
    this.notify('initialized', {});
    this.notify('workspace/didChangeConfiguration', { settings: this.settings });
    return result;
  }

  open(filePath, languageId, text) {
    this.notify('textDocument/didOpen', { textDocument: { uri: pathToFileURL(filePath).href, languageId, version: 1, text } });
  }

  /** Definition locations of the symbol at (line, character), both 0-based as in LSP. */
  async definition(filePath, line, character, options) {
    const result = await this.request('textDocument/definition', { textDocument: { uri: pathToFileURL(filePath).href }, position: { line, character } }, options);
    const list = result ? (Array.isArray(result) ? result : [result]) : [];
    return list.map(item => {
      const uri = item.targetUri ?? item.uri;
      const range = item.targetSelectionRange ?? item.range;
      return { file: uri?.startsWith('file:') ? fileURLToPath(uri) : uri, line: range.start.line, character: range.start.character };
    });
  }

  /** Reference locations of the symbol at (line, character), 0-based. */
  async references(filePath, line, character, { includeDeclaration = false, ...options } = {}) {
    const result = await this.request('textDocument/references', { textDocument: { uri: pathToFileURL(filePath).href }, position: { line, character }, context: { includeDeclaration } }, options);
    return (result ?? []).map(item => ({ file: item.uri?.startsWith('file:') ? fileURLToPath(item.uri) : item.uri, line: item.range.start.line, character: item.range.start.character }));
  }

  async close() {
    if (this.closed) return;
    try { await this.request('shutdown', null, { timeoutMs: 10000 }); this.notify('exit', null); } catch { /* already gone */ }
    setTimeout(() => { if (!this.closed) this.process.kill('SIGKILL'); }, 2000).unref();
  }
}
