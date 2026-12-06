#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { analyzeFiles, explainFunction } from './index.mjs';
import { planReviewIntent } from './review-intent.mjs';
import { gitReviewState, loadWorkspace } from './workspace.mjs';

const SERVER_INFO = { name: 'causalloom', version: '0.4.0' };
const MODERN_PROTOCOL_VERSION = '2026-07-28';
const LEGACY_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18'];
const SUPPORTED_PROTOCOL_VERSIONS = [MODERN_PROTOCOL_VERSION, ...LEGACY_PROTOCOL_VERSIONS];
const SERVER_INSTRUCTIONS = 'CausalLoom is read-only. Static findings are candidates, never confirmed bugs. Inspect exact spans and independently reproduce behavior before reporting a defect. Zero findings does not mean bug-free.';
const MAX_REVIEW_PAGE = 100;
const DEFAULT_REVIEW_PAGE = 30;
const TOOLS = [
  {
    name: 'review_repository',
    description: 'Review the current repository using CausalLoom causal-path analysis. Defaults to changed files when the worktree has changes, otherwise the full repository. Read-only. Returns a paginated structured report; every finding is a candidate that the agent must independently verify.',
    inputSchema: {
      type: 'object',
      properties: {
        request: { type: 'string', description: 'Natural-language review goal, e.g. review my code for correctness, security, data loss and regressions.' },
        scope: { type: 'string', enum: ['auto', 'diff', 'repo', 'path', 'tests'], description: 'Review scope. auto selects diff when changes exist, repository otherwise.' },
        path: { type: 'string', description: 'Exact path or directory when scope=path.' },
        base: { type: 'string', description: 'Git base ref for a diff review, such as origin/main.' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_REVIEW_PAGE, description: 'Maximum findings in this response (default 30).' },
        offset: { type: 'integer', minimum: 0, maximum: 100000, description: 'Finding offset for pagination (default 0).' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'inspect_repository',
    description: 'Return a fresh repository inventory, function index and causal graph size. Use this to orient before deeper review.',
    inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Maximum functions returned (default 150).' }, offset: { type: 'integer', minimum: 0, maximum: 100000, description: 'Function offset (default 0).' } }, additionalProperties: false }
  },
  {
    name: 'list_causal_candidates',
    description: 'List source-to-effect candidate paths from the current analysis snapshot. Candidates are not confirmed bugs. Separate application findings from test and fixture findings. Results are paginated.',
    inputSchema: {
      type: 'object',
      properties: {
        surface: { type: 'string', enum: ['all', 'application', 'test-or-fixture'], description: 'Optional finding surface filter.' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_REVIEW_PAGE, description: 'Maximum findings to return (default 30).' },
        offset: { type: 'integer', minimum: 0, maximum: 100000, description: 'Finding offset (default 0).' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'read_source_evidence',
    description: 'Read exact source lines from the same freshly indexed repository snapshot used by the analysis tools. Read-only, path traversal is rejected, and the result includes the snapshot ID and file hash.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, description: 'Repository-relative source file path.' },
        startLine: { type: 'integer', minimum: 1, description: '1-based first line.' },
        endLine: { type: 'integer', minimum: 1, description: '1-based last line; at most 120 lines per read.' }
      },
      required: ['path', 'startLine', 'endLine'], additionalProperties: false
    }
  },
  {
    name: 'explain_function',
    description: 'Explain the indexed calls, inputs, outputs and connected behavior around an exact function name. Names must resolve uniquely to an indexed function.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', minLength: 1, description: 'Exact function or method name.' } },
      required: ['name'], additionalProperties: false
    }
  },
  {
    name: 'investigate_finding',
    description: 'Build a bounded, snapshot-consistent proof dossier for one exact candidate ID: source/sink excerpts, causal-path evidence, enclosing function contexts, hashes, guard evidence and falsification questions. Read-only; it does not claim the candidate is a bug.',
    inputSchema: {
      type: 'object',
      properties: { findingId: { type: 'string', minLength: 1, maxLength: 200, description: 'Exact finding ID returned by review_repository or list_causal_candidates.' } },
      required: ['findingId'], additionalProperties: false
    }
  }
];

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function assertObject(value, label = 'arguments') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object.`);
  return value;
}

function optionalString(value, label, max = 2000) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > max) throw new Error(`${label} must be a string of at most ${max} characters.`);
  return value;
}

function pageArguments(args, maxLimit = MAX_REVIEW_PAGE, defaultLimit = DEFAULT_REVIEW_PAGE) {
  const limit = args.limit ?? defaultLimit;
  const offset = args.offset ?? 0;
  if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) throw new Error(`limit must be an integer from 1 to ${maxLimit}.`);
  if (!Number.isInteger(offset) || offset < 0 || offset > 100000) throw new Error('offset must be a non-negative integer up to 100000.');
  return { limit, offset };
}

function validateArgs(name, raw) {
  const args = assertObject(raw ?? {});
  const definition = TOOLS.find(tool => tool.name === name);
  if (!definition) throw new Error(`Unknown CausalLoom tool: ${name}`);
  const allowed = new Set(Object.keys(definition.inputSchema.properties));
  for (const key of Object.keys(args)) if (!allowed.has(key)) throw new Error(`Unknown argument: ${key}`);

  if (name === 'review_repository') {
    const request = optionalString(args.request, 'request', 4000);
    const scope = optionalString(args.scope, 'scope', 20) ?? 'auto';
    const targetPath = optionalString(args.path, 'path', 1000);
    const base = optionalString(args.base, 'base', 300);
    if (!['auto', 'diff', 'repo', 'path', 'tests'].includes(scope)) throw new Error('scope must be auto, diff, repo, path, or tests.');
    if (scope === 'path' && !targetPath) throw new Error('path is required when scope=path.');
    return { request: request ?? 'review my code', scope, path: targetPath, base, ...pageArguments(args) };
  }
  if (name === 'inspect_repository') return pageArguments(args, 500, 150);
  if (name === 'list_causal_candidates') {
    const surface = optionalString(args.surface, 'surface', 30) ?? 'all';
    if (!['all', 'application', 'test-or-fixture'].includes(surface)) throw new Error('surface must be all, application, or test-or-fixture.');
    return { surface, ...pageArguments(args) };
  }
  if (name === 'read_source_evidence') {
    const sourcePath = optionalString(args.path, 'path', 1000);
    if (!sourcePath || sourcePath.startsWith('/') || /^[A-Za-z]:/.test(sourcePath)) throw new Error('path must be repository-relative.');
    const normalized = sourcePath.replaceAll('\\', '/').replace(/^\.\//, '');
    if (normalized.split('/').some(part => part === '..' || part === '')) throw new Error('path traversal and empty path segments are not allowed.');
    const startLine = args.startLine;
    const endLine = args.endLine;
    if (!Number.isInteger(startLine) || startLine < 1 || !Number.isInteger(endLine) || endLine < startLine || endLine - startLine > 119) throw new Error('startLine/endLine must select 1 to 120 lines.');
    return { path: normalized, startLine, endLine };
  }
  if (name === 'investigate_finding') {
    const findingId = optionalString(args.findingId, 'findingId', 200)?.trim();
    if (!findingId) throw new Error('findingId is required.');
    return { findingId };
  }
  if (name === 'explain_function') {
    const functionName = optionalString(args.name, 'name', 300)?.trim();
    if (!functionName) throw new Error('name is required.');
    return { name: functionName };
  }
  return {};
}

function fingerprintWorkspace(workspace) {
  const hash = createHash('sha256');
  for (const [file, content] of Object.entries(workspace.files).sort(([a], [b])