# Verification record — 2026-12-06

This record describes the exact committed source snapshot tested for the v0.4.0 release candidate.

## Snapshot and environment

- Source commit before this record: `e5b49fd5f7c6accca5d26e5b89561a9171ac091d`
- Node.js: `v22.16.0`
- TypeScript: `5.8.3` (satisfies the package's `^5.8.3` dependency range)
- Repository source remained read-only during `audit` and `review` commands.

## Automated checks

| Check | Result |
|---|---:|
| `npm test` | 78 passed, 0 failed |
| `npm run eval` | 20/20 expected outcomes |
| Synthetic benchmark true positives | 12 |
| Synthetic benchmark false positives | 0 |
| Synthetic benchmark true negatives | 8 |
| Synthetic benchmark false negatives | 0 |
| Synthetic benchmark precision / recall / F1 | 1.00 / 1.00 / 1.00 |

The benchmark is a controlled synthetic regression corpus. It is not a measurement of real-world review accuracy, vulnerability exploitability, or completeness.

## Repository self-audit

Command: `node src/cli.mjs review . "review the entire repository" --scope repo --json`

- Files discovered / analyzed: `17 / 17`
- Source functions indexed: `444`
- Behavior atoms: `3,448`
- Causal claims: `3`
- Parse errors: `0`
- Unresolved project imports: `0`
- Bytes read: `193,907`
- Omitted files / bytes: `0 / 0`
- Coverage complete: `true`
- Findings: `1` test/fixture candidate, `0` application candidates

The one candidate is the intentionally vulnerable fixture at `test/fixtures/vulnerable-checkout.ts`. It is expected in the test surface and must not be represented as an application vulnerability. A zero application-candidate count is not a bug-free guarantee.

## Package inspection

`npm pack --dry-run --json` reports 29 package entries, including the CLI, MCP server, tests, docs, evaluation corpus, and agent integration examples. No dependencies are bundled into the tarball; consumers install the declared TypeScript dependency through npm.

A fresh `npm install` was attempted but the environment could not resolve `registry.npmjs.org` (`EAI_AGAIN`). Tests were therefore run against the system-provided TypeScript 5.8.3 through a local, ignored `node_modules/typescript` symlink. This verifies the source against the declared dependency version but is not a successful clean network install.

## Scope of the result

CausalLoom is a static TypeScript/JavaScript causal-analysis prototype. Findings are review candidates, not runtime proof. The static model does not establish that a candidate is exploitable, that a validation guard satisfies every business rule, or that a project is free of defects. Runtime reproduction remains a separate verification step for the connected coding agent.
