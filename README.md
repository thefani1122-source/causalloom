# CausalLoom

CausalLoom is an evidence-backed code understanding and review prototype.

## v0.4.0 source release

The complete source tree for this release is available in the release archive committed to this repository:

- `CausalLoom-v0.4.0-final-source.zip` — complete source tree, tests, fixtures, docs and agent integrations.
- `CausalLoom-v0.4.0-final.bundle` — Git bundle containing the local repository history through the verified v0.4.0 snapshot.
- `causalloom-0.4.0.tgz` — installable npm package.

Extract the source ZIP to browse and run the project normally. See the included README for installation, CLI and MCP setup.

## What it does

- Builds a causal representation of source-to-effect paths.
- Produces typed function capsules and bounded control-flow summaries.
- Exposes repository investigation tools through a stdio MCP server.
- Creates evidence dossiers for candidate findings.
- Includes adversarial regression cases and a deterministic evaluation corpus.

## Verification

The v0.4.0 release verification record is included in the source archive at `docs/verification-2026-12-06.md`.

The synthetic evaluation corpus is a regression gate, not a claim of real-world bug-detection accuracy.

## License

See [LICENSE](LICENSE) in the source archive.
