const REPO_SCOPE = /\b(entire|whole|full|all|every)\s+(?:repository|repo|project|codebase|code)\b|\b(repo-wide|repository-wide|full audit|complete audit|audit the codebase)\b/i;
const DIFF_SCOPE = /\b(?:diff|pull request|pr review|working tree|working diff|changed files|modified files|this branch|branch changes|commit review)\b/i;
const PATH_HINT = /(?:^|\s)([\w./-]+\.(?:tsx?|jsx?|mts|cts|mjs|cjs))(?=$|[\s,;:!?])/i;
const TEST_SCOPE = /\b(tests?|test suite|specs?|specification tests|unit tests|integration tests|e2e tests)\b/i;

const FOCUS_RULES = [
  ['security', /\b(security|vulnerability|vulnerabilities|injection|xss|csrf|ssrf|authn|authentication|authorization|permissions|secrets)\b/i],
  ['correctness', /\b(correctness|logic|bugs?|regressions?|edge cases?|race conditions?)\b/i],
  ['data-integrity', /\b(data integrity|transactions?|consistency|persistence|migration|database)\b/i],
  ['performance', /\b(performance|memory|latency|throughput|scaling|slow|bottleneck)\b/i],
  ['reliability', /\b(reliability|timeouts?|retries|recovery|resilience|concurrency|deadlocks?)\b/i],
  ['api-compatibility', /\b(api compatibility|backward compatibility|breaking changes|contract changes)\b/i],
  ['testing', /\b(test coverage|missing tests|test gaps|untested paths)\b/i]
];

/**
 * Translate natural-language review requests into an explicit review contract.
 * Ambiguity is resolved from repository state, not by silently broadening a diff review.
 */
export function planReviewIntent(request = 'review my code', { changedFiles = [], explicitScope, explicitPath } = {}) {
  const text = String(request ?? '').trim();
  const requested = explicitScope ?? (explicitPath ? 'path' : null);
  let scope;
  let reason;
  let targetPath = explicitPath ?? null;

  if (requested) {
    scope = requested;
    reason = explicitPath ? 'A target path was supplied.' : 'An explicit scope was supplied.';
  } else if (REPO_SCOPE.test(text)) {
    scope = 'repo';
    reason = 'The request explicitly asks for a repository-wide review.';
  } else if (DIFF_SCOPE.test(text)) {
    scope = 'diff';
    reason = 'The request explicitly targets a proposed or working change.';
  } else if (TEST_SCOPE.test(text)) {
    scope = 'tests';
    reason = 'The request explicitly targets test code or test coverage.';
  } else {
    const pathMatch = PATH_HINT.exec(text);
    if (pathMatch) {
      scope = 'path';
      targetPath = pathMatch[1];
      reason = 'A source file path was named.';
    } else if (changedFiles.length > 0) {
      scope = 'diff';
      reason = 'No wider scope was requested; the current changed-file set is the least-surprising review target.';
    } else {
      scope = 'repo';
      reason = 'No working change set was found, so the current repository is the review target.';
    }
  }

  if (!['diff', 'repo', 'path', 'tests'].includes(scope)) throw new Error(`Unsupported review scope: ${scope}`);
  if (scope === 'path' && !targetPath) throw new Error('Path scope requires --path or a path in the review request.');

  const focus = FOCUS_RULES.filter(([, pattern]) => pattern.test(text)).map(([name]) => name);
  return {
    schema: 'causalloom.review-intent.v1',
    request: text || 'review my code',
    scope,
    path: targetPath,
    focus: focus.length ? focus : ['correctness', 'security', 'reliability'],
    readOnly: true,
    reason,
    changedFiles: [...new Set(changedFiles)].sort()
  };
}
