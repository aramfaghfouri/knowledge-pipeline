# knowledge-pipeline

> Turn your git history into a self-documenting Obsidian vault.

[![CI](https://github.com/aramfaghfouri/knowledge-pipeline/actions/workflows/ci.yml/badge.svg)](https://github.com/aramfaghfouri/knowledge-pipeline/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node](https://img.shields.io/badge/node-%E2%89%A520-brightgreen)](https://nodejs.org/)

`kp` is a commit-driven AI pipeline that watches your code repo and produces a structured Obsidian vault. Every commit becomes a markdown note with a narrative summary, blast-radius score, and links to the components it touched. Architectural decisions are detected automatically and promoted to ADRs. Risk flags surface when a change touches multiple high-severity components.

The whole thing is **deterministic and idempotent** — replay a commit and you get a byte-identical vault.

## Why?

Most projects accumulate context faster than humans can write it down. Six months later, the codebase has grown, the team has rotated, and nobody remembers why `auth.py` was rewritten three times. AI tools that read code can answer "what does this do?" but not "why was this decision made?" — because that answer lived in the commit message, the PR thread, and the Slack conversation that's now gone.

This pipeline captures that context **as it happens** and writes it to a vault you actually own. The vault is markdown files in git, not a SaaS knowledge base — so you can search it offline, link it from Obsidian, hand it to a fresh AI agent, or grep it from the terminal.

The success criterion: **a fresh AI agent given only the vault folder (no source code) can resume work on the project**. The `kp eval` subcommand is built specifically to test this.

## What you get

For each commit, the pipeline writes:

| Note type | When | Contents |
|---|---|---|
| **Commit** | Every commit | git metadata + AI-written narrative + blast-radius score (0–1) + risk level (low/medium/high/critical) |
| **Component** | When the commit touches a logical component | Cross-commit history of how this component evolved; slugs preserve identity across renames and refactors |
| **Decision** | When the commit is ADR-worthy (Haiku detect → Sonnet draft) | Project-scoped numbered decisions (0001, 0002, …) with predecessor supersession |
| **Risk** | When severity ≥0.8 or project-wide blast ≥0.7 | What's risky, where, why |
| **Dependency** | When imports change | New/removed dependencies tracked with version history |
| **Trail.md** | Every commit | Temporal narrative — what's happened in this project lately |
| **Dashboard** | On demand | Project state aggregated from the vault |
| **Audit report** | Every N commits | Structural-invariant checks; surfaces orphaned notes, broken links |

## Quickstart

You'll need: macOS or Linux, Node 20+, pnpm 10+, an Obsidian vault you can write to, and (optionally) an Anthropic API key for full enrichment.

```bash
# 1. Install
git clone https://github.com/aramfaghfouri/knowledge-pipeline ~/.local/lib/knowledge-pipeline
cd ~/.local/lib/knowledge-pipeline
pnpm install
pnpm link --global

# 2. Initialize in your code repo
cd /path/to/your/code/repo
kp init                # writes vault-pipeline.toml
kp init --kit          # installs CLAUDE.md, templates, vault scaffolding

# 3. Edit vault-pipeline.toml
#    - [project].name and [project].slug → your project's identity
#    - [vault].path → absolute path to your Obsidian vault
#    - [vault].project_folder → e.g. "01 Projects/MyProject"

# 4. (optional) Add your API key for LLM enrichment
echo "ANTHROPIC_API_KEY=sk-ant-..." >> .env

# 5. Verify everything is wired
kp doctor              # exits non-zero if anything is broken; ✓ if clean

# 6. Install the post-commit hook
cp ~/.local/lib/knowledge-pipeline/hooks/post-commit .git/hooks/post-commit
chmod +x .git/hooks/post-commit

# 7. Process commits
git commit --allow-empty -m "test pipeline"
kp drain               # processes the queue; one-shot
# OR
kp daemon              # processes continuously, polls every 5s
```

After that, every commit you make will land as a structured note in your vault. See [`SETUP.md`](SETUP.md) for the full bootstrap with troubleshooting.

## Example output

A commit titled "rewrite auth to use PASETO instead of JWT" produces a note like:

```markdown
---
kp_type: commit
sha: 3142faa1c
date: 2026-05-05T14:23:11Z
branch: aram-dev
files: [src/auth/token.py, src/auth/middleware.py, tests/auth_test.py]
blast_radius: 0.74
risk_level: high
truncated: false
---

# Rewrite auth to use PASETO instead of JWT

## Narrative

This commit replaces the JWT-based authentication layer with PASETO v4 tokens.
The change is motivated by [JWT's specification footguns][1] (algorithm
confusion, none-alg, key confusion attacks). PASETO removes the algorithm
selection ambiguity and uses cryptographically clean primitives.

The blast radius is high (0.74) because every authenticated request path
in the codebase calls `verify_token()` — modified here in the auth layer,
with downstream callers in middleware, the API handler, and the
background-job worker.

## Components affected

- [[Architecture/Components/auth-token-verification|auth-token-verification]] (severity 0.85, modified)
- [[Architecture/Components/middleware-pipeline|middleware-pipeline]] (severity 0.40, modified)

## Possible decisions detected

- [[Decisions/0003-paseto-over-jwt|0003 — PASETO over JWT]]

[1]: https://github.com/paragonie/paseto
```

Plus a Decision note with the full rationale, supersession graph linking back to the original "use JWT" decision, and Component notes that grew their cross-commit history by one entry.

## Run modes

| Without API key (Phase 1.5) | With API key (Phase 2+) |
|---|---|
| Commit notes with git metadata | + AI narrative bodies, blast radius, risk level |
| Trail.md temporal narrative | + Component identification with slug-resolution |
| Vault-side git auto-commit | + Decision detection (Haiku → Sonnet two-pass) |
| Idempotent replay | + Risk and Dependency notes |
|  | + Vault Auditor every N commits |
|  | + Vault eval (`kp eval`) — fresh-context Q&A scoring |

The pipeline auto-detects which mode to run based on `ANTHROPIC_API_KEY`. There's no separate "enable Phase 2" toggle.

## Subcommands

| Command | What it does |
|---|---|
| `kp init [--kit]` | Scaffold `vault-pipeline.toml`; with `--kit`, install CLAUDE.md and vault templates |
| `kp doctor` | Verify config + dependencies + native bindings. Non-zero exit if anything's broken |
| `kp run-once <sha>` | Process one commit (synchronous) |
| `kp replay <sha>` | Force re-run, ignoring memoization |
| `kp drain` | Process every queued entry, then exit |
| `kp daemon` | Long-running queue watcher (default 5s poll) |
| `kp status` | Queue depth + recent failures + cost rollup (last 7 days) |
| `kp eval` | AI eval against project folder — answerer + grader, both fresh-context |
| `kp save-note` | Manual save path for Claude Code (research, decisions, snippets, scratch) |
| `kp session-summary` | Manual session-end summary save |
| `kp rebuild-index` | Rebuild SQLite metadata index from filesystem |

`kp <subcommand> --help` for full options.

## How it works

```
git commit
   ↓
post-commit hook: kp enqueue <sha>
   ↓
kp drain  (or kp daemon picks it up)
   ↓
┌─────────────────────────────────────────────────────────────┐
│ Sentinel                                                    │ ← deterministic
│ ↓                                                           │
│ GitNexus Reader                                             │ ← deterministic
│ ↓                                                           │
│ Token-budget pre-flight (truncate or summarize-then-hunk)   │
│ ↓                                                           │
│ ┌────────────┬────────────────┬───────────────────────────┐ │
│ │ Impact     │ Change         │ Decision Archaeologist    │ │
│ │ Mapper     │ Narrator       │ (Haiku detect →           │ │
│ │            │                │  Sonnet draft if ≥0.7)    │ │
│ └────────────┴────────────────┴───────────────────────────┘ │ ← parallel LLM
│   ↓ Promise.allSettled                                      │
│ Curator (single writer per folder)                          │ ← deterministic
│   ↓                                                         │
│ Notes written to vault                                      │
│   ↓                                                         │
│ Vault git auto-commit                                       │
│   ↓                                                         │
│ Trail.md regenerated                                        │
│   ↓                                                         │
│ Vault Auditor (every N commits)                             │ ← LLM, structural
└─────────────────────────────────────────────────────────────┘
```

The architectural rationale, including 32 locked design decisions, lives in [`docs/knowledge-pipeline-design.md`](docs/knowledge-pipeline-design.md).

## Cross-cutting properties

- **Idempotent**: `kp replay <sha>` produces a byte-identical vault, including byte-identical git history (`GIT_AUTHOR_DATE`/`GIT_COMMITTER_DATE` env injection).
- **Tool_use API**: every agent uses Anthropic's tool_use to force schema-compliant JSON output (Zod-validated).
- **Layered retry**: 3 transport retries with exponential backoff, 1 schema-repair on Zod failure, 1 refusal retry, then fail-loud. `kp replay` is the escape hatch.
- **Prompt-versioned memo keys**: SHA1 of the prompt becomes part of the memo key. Edit a prompt → cache invalidates automatically.
- **Per-agent memoization**: a failed agent doesn't invalidate cached output of the others.
- **Structured logging**: Pino — JSON to stdout, pretty to TTY. `LOG_LEVEL=silent` for tests.
- **Cost telemetry**: every LLM call logs to `<vault>/.kp/telemetry.jsonl`. `kp status` rolls up the last 7 days.

## Status & roadmap

Current version: **0.1.0** (alpha). The pipeline is **functionally complete** for the success criterion above (183/183 tests, type-check clean), but two integrations remain stubbed:

- **Real GitNexus MCP adapter** — the production code-knowledge graph backend. Currently uses a deterministic stub.
- **Recorded LLM fixtures** — the `pnpm record:fixtures` script ships, but running it needs an API key. Hand-crafted fixtures ship in the meantime.

See [`CHANGELOG.md`](CHANGELOG.md) for what shipped in each release. See `kp eval` for testing whether your vault is good enough that an AI agent could resume work from it alone.

## Documentation

| Document | When to read |
|---|---|
| [`SETUP.md`](SETUP.md) | Bootstrap runbook — for both humans and AI agents |
| [`docs/knowledge-pipeline-design.md`](docs/knowledge-pipeline-design.md) | Architecture, design decisions |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | Schema versioning, folder ownership rules, engineering principles |
| [`CHANGELOG.md`](CHANGELOG.md) | Per-release notes |

## License

[MIT](LICENSE) © Aram Faghfouri
