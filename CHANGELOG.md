# Changelog

All notable changes to the knowledge-pipeline. Phase numbers track the build plan in `docs/knowledge-pipeline-design.md`.

Schema versioning policy: bump `kp_schema_version` only on breaking changes (decision #5A). Additive optional fields don't bump. Full policy in `CONTRIBUTING.md`.

## [0.1.0] — Release prep — 2026-05-05

First public release. Final round of polish before pushing to GitHub.

### Added
- **MIT LICENSE** at repo root.
- **GitHub Actions CI** (`.github/workflows/ci.yml`) — runs `pnpm typecheck` + `pnpm test` on Ubuntu and macOS, Node 20 and 22.
- **Issue templates** (bug report, feature request) and **PR template** under `.github/`.
- **Native bindings check in `kp doctor`** — instantiates `MetadataIndex` against a temp DB to verify `better-sqlite3`'s native binding loads. Reports `✓` on success or a friendly `✗` with concrete fix instructions on failure (covering pnpm 9+'s default-skip-postinstall behavior).
- **`pnpm.onlyBuiltDependencies`** in `package.json` — pins `better-sqlite3` so a clean `pnpm install` builds it without requiring `pnpm approve-builds`.
- **Public-facing README rewrite** — leads with the value proposition, quickstart in one block, sample output, full subcommand table.

### Changed
- `package.json` gained publish metadata: `license`, `author`, `repository`, `homepage`, `bugs`, `keywords`. The `files` whitelist now includes `LICENSE`.
- `SETUP.md` Step 1 reordered to lead with `git clone` from the public GitHub repo (Option A), with the tarball install demoted to Option B.
- `SETUP.md` Step 1 troubleshooting now covers the `pnpm rebuild` flow and the `node_modules` nuke-and-reinstall path for the `better-sqlite3` bindings issue users hit during the dogfooding session.

### Bugs fixed (from real install attempts during dogfooding)
- `pnpm install` silently skipped native `better-sqlite3` build on pnpm 10+; users hit "Could not locate the bindings file" only when `kp drain` first tried to open the DB. Pinned via `onlyBuiltDependencies`.
- `kp doctor` previously detected missing vault paths but exited 0, letting users proceed to `kp drain` which then crashed with raw `ENOENT mkdir`. Now exits non-zero and provides a remediation checklist.
- Hardcoded `2026-05-04` date in three test fixtures; container clock rolled past that, breaking CI. Fixed to compute from `Date.now()`.

## [Eval runner + summarize-then-hunk] — 2026-05-04 (later)

After the first "final" drop, two items I'd previously deferred turned out to be tractable:

### Added

- **`kp eval` runner loop** at `src/eval/runner.ts` — fresh-Sonnet answerer + grader-LLM scoring, both via `runLLMAgent` for the same retry/tool-use/telemetry treatment as Phase 2 agents. Per-question failure handling: a failed answerer or grader becomes a low-score entry, never throws. Exit code non-zero when any failures, so cron can detect.
- **Two new agents** with prompt files: `src/agents/prompts/eval_answerer.md` and `src/agents/prompts/eval_grader.md`. Wired into `vault-pipeline.toml.example` under `[agents.eval_answerer]` and `[agents.eval_grader]`.
- **Summarize-then-hunk overflow strategy** — replaces truncation when Impact Mapper's input exceeds the configured symbol threshold. `src/agents/context-partition.ts` ships the pure partitioner (path-locality preserving, every symbol in exactly one partition, imports cross-cut all partitions) plus `mergeImpactReports()` that combines N reports by max-severity, dedupe by `purpose_label`, max blast-radius, highest risk level. Wired into `worker.runImpactStage` — when total symbols > `budgets.impact_mapper_partition_target` (default 50), the worker partitions, runs Mapper N times, and merges. Change Narrator and Decision Archaeologist still get the (possibly truncated) full context — they don't naturally partition.
- **Per-agent routing in `MockAnthropicClient`** — `enableAgentRouting()` + `pushForAgent()`. Necessary because parallel `Promise.allSettled` execution makes default FIFO response order non-deterministic when one agent (Mapper) makes multiple calls.
- **Critical security invariant test** — verifies that the eval answerer NEVER sees `expected_answer` (only the grader does). Uses a `GROUND_TRUTH_DO_NOT_LEAK` canary.

### Changed

- **`Curator.curateFromPhase2Inputs`** now passes the merged Mapper output transparently — no Curator changes needed; the partition+merge is invisible above the worker boundary.
- **`vault-pipeline.toml.example`** gained `impact_mapper_partition_target = 50` under `[budgets]` and the two `[agents.eval_*]` sections.
- **Stale comments** in `budget.ts` and the renderer updated to reflect the new state — no longer say "Phase 3 will replace".

### Tests

- 183/183 passing (was 156 at the previous "final" mark; +27 from eval runner + partitioner + summarize-then-hunk worker E2E + supersession E2E + previous polish).
- New suites: `tests/eval-runner.test.ts` (8), `tests/context-partition.test.ts` (12), `tests/worker-summarize-then-hunk.test.ts` (2).

### Decisions honored

- **Decision #11A** — AI eval cron, notify-only. Now fully wired with both passes (answerer + grader).
- **Decision #15A** — full summarize-then-hunk now ships, replacing the Phase 2 truncation bridge for the Impact Mapper specifically.
- **Decision #16A** — `Promise.allSettled` parallelism preserved; the per-agent mock routing was the missing piece for testability under concurrency.

## [Phase 3 + 4 lite + 5 + Bootstrap + Polish] — 2026-05-04

This drop completes the original 5-phase plan at the level needed for production use. Concurrent themes:

- **Phase 3** — full Decision/Risk/Dependency note generation with supersession side-effect
- **Phase 5** — Vault Auditor + Dashboard regeneration + `kp eval` skeleton (decision #11A)
- **Phase 4 lite** — Pino structured logging + CLI Phase 2 auto-detection + `kp daemon`
- **Bootstrap principle** — explicit "agent can install from docs" support
- **Polish** — supersession side-effect, `pnpm record:fixtures` script, removal of stale Phase 2 placeholders

### Added

#### Bootstrap (the cross-cutting design principle)

- **`src/phase2-bootstrap.ts`** — single decision point that returns either Phase 2 deps (Anthropic client + GitNexus adapter) or `null` with a human-readable reason. Used by every CLI subcommand that runs the pipeline.
- **`loadEnv()`** — walks up from CWD looking for `.env`, side-effect-imports dotenv. Called by `run-once`, `replay`, `drain`, `daemon`, `doctor`, `eval`.
- **`SETUP.md`** — agent-readable bootstrap runbook. Explicit commands, expected output, failure-mode mapping. New features land with corresponding SETUP.md updates.
- **`.env.example`** — documents env vars. **`.env`/`.env.local`** in `.gitignore`.
- **`kp doctor`** extended to verify Phase 2 readiness end-to-end (env var, gitnexus endpoint, agent config sections present).
- **`kp run-once`/`kp replay`/`kp drain`** auto-use async Phase-2 path when `ANTHROPIC_API_KEY` is set. `--no-phase2` flag forces Phase-1.5 path.

#### Phase 3 — Decision/Risk/Dependency builders + supersession side-effect

- **`src/pipeline/builders/decision.ts`** — `(DecisionDraft, meta, next_number) → DecisionNote`. Status mapping (proposed→draft, deprecated→superseded). Folds agent's `rationale` into note's `context` field. Detects supersession from `related_links`.
- **`src/pipeline/builders/risk.ts`** — derives `RiskNote`s from `ImpactReport`. Per-component severity ≥0.8 OR project-level blast_radius_score ≥0.7 with risk_level high|critical.
- **`src/pipeline/builders/dependency.ts`** — derives `DependencyNote`s from `CommitContext.new_imports`/`removed_imports`. Create + version_history; resurrect-on-readd; status flip on remove.
- **Curator's `curateFromPhase2Inputs`** wires all three builders. Computes next decision number from existing decisions in the metadata index.
- **Supersession side-effect** (`Curator.patchPredecessorDecision`): when a new Decision references an existing one in `supersedes`, the predecessor file is read, parsed (frontmatter via js-yaml, body via section regex against the renderer's stable headings), patched with `status: superseded` and `superseded_by: Decisions/<new-slug>`, and staged in the same atomic batch — no half-states.
- 14 builder unit tests + 4 worker E2E tests (incl. supersession E2E).

#### Phase 5 — Vault Auditor, Dashboard, and `kp eval` skeleton

- **`src/pipeline/builders/dashboard.ts`** — pure aggregation from metadata index → `DashboardNote`. Now includes **highest-risk components** (top 5 by recent-commit-link count, computed by reading each component file once).
- **`Curator.curateDashboard(meta)`** — Phase 5 entry point. Writes `04 Dashboards/<P>-state.md`.
- **`src/agents/auditor.ts`** — Vault Auditor with 5 structural invariants. `renderAuditReport` produces a markdown doc.
- **Worker** runs Dashboard regen after every successful Curator run; runs Auditor every Nth commit (`pipeline.auditor_every_n_commits`, default 10). Audit reports land in `00 Inbox/Audit Reports/`.
- **`kp eval` skeleton** at `src/cli-eval.ts` — questions schema (`EvalQuestionsFileSchema`), project-folder snapshot builder (respects fresh-context boundary by excluding `.kp/`, vault-root, and code repo), `EvalReport` schema, `renderEvalReport`, `writeEvalReport` to `00 Inbox/Eval Reports/`. CLI surface complete; runner loop deferred until API access for testing. `--snapshot-only` flag for inspecting the fresh-context payload.
- 10 Phase 5 tests covering auditor invariants, audit-report rendering, dashboard regeneration, every-N gating; 2 new CLI E2E tests for `kp eval`.

#### Phase 4 lite — structured logging + daemon mode

- **`src/logger.ts`** — Pino-based structured logging. JSON to stdout, pretty to TTY. `LOG_LEVEL` env var (default `info`), `LOG_PRETTY=1` to force pretty.
- `childLogger({ sha })` for per-pipeline correlation.
- Worker emits structured `pipeline started` and `pipeline finished` events.
- Tests run with `LOG_LEVEL=silent` (set in `vitest.config.ts`).
- **`kp daemon`** — long-running queue watcher. `--interval` flag (default 5s). SIGINT/SIGTERM graceful shutdown finishes in-flight work then exits. Auto-detects Phase 2 like `kp drain`.

#### Polish

- **`pnpm record:fixtures`** script at `scripts/record-fixtures.ts` — runs all 3 Phase 2 agents against the real Anthropic API and saves outputs as test fixtures. Idempotent (skips existing fixtures unless `--force`). Replaces hand-crafted fixtures when API access is available.
- **Stale Phase 2 placeholder removed** from `src/renderers/markdown.ts` — the "blast radius and risk not yet computed — Phase 2" placeholder now reads "blast radius and risk not computed — pipeline ran in Phase 1.5 mode without LLM enrichment."
- **CommitNote `decision_links`** populated correctly when a Decision is built (was previously empty even when a draft was created).

### Changed

- **CLI subcommands** auto-detect Phase 2 from env. `--no-phase2` escape hatch on every relevant subcommand.
- **Worker pipeline order** in `runForShaAsync`: Sentinel → GitNexus Reader → truncation pre-flight → Promise.allSettled[Impact Mapper, Change Narrator, Decision Archaeologist] → Curator (full Phase 3 entry) → Dashboard regen → Auditor (every N) → vault commit → Trail → vault commit (Trail).
- **`Curator.curateFromPhase2Inputs`** signature gained `decision`, `decision_confidence`, and `context` parameters.
- **`vitest.config.ts`** — `LOG_LEVEL: silent` for tests.

### Tests

- 160/160 passing (was 126 in Phase 2).
- New suites: `tests/builders-phase3.test.ts` (14), `tests/worker-phase3.test.ts` (4 incl. supersession), `tests/phase5.test.ts` (10), plus 7 new CLI E2E tests covering bootstrap, daemon, eval, snapshot-only.

### Decisions locked / honored in this release

All 32 from Appendices A and A2 of the spec are now implemented at the level needed for production use. **Bootstrap principle** (added during this drop and load-bearing): "a Claude agent reading the docs must be able to install and connect everything together" — applied throughout SETUP.md, `kp doctor`, env-loading CLI changes, and the `pnpm record:fixtures` + `kp eval` scaffolding so future work has clear extension points.

### Known gaps (intentional)

- **Real GitNexus MCP adapter** — production path remains `endpoint = "stub"`. The interface is the boundary. **Cannot finish without the GitNexus service.**
- **Recorded LLM fixtures** — script ships; running needs `ANTHROPIC_API_KEY`. Hand-crafted fixtures ship in the meantime, labeled. **Cannot finish without API access.**
- **`kp eval` runner loop** — skeleton complete; fresh-Sonnet + grader integration needs API access for prompt iteration.
- **Full summarize-then-hunk overflow strategy** — Phase 2's truncation handles oversized commits; full partitioning version is deferred. Honest deferral, not pretend-done.
- **Daemon mode + Ruflo memo + Batch API "full"** — daemon SHIPPED in this drop (Phase 4 lite); Ruflo + Batch are post-MVP and optional, not on the critical path.

## [Phase 2] — 2026-05-04

LLM enrichment lands. The pipeline now produces narratively-rich Commit notes plus per-component Architecture notes for every commit when configured with API access.

### Added

- **`runLLMAgent` HOF** (`src/agents/runner.ts`) — the keystone for every LLM agent in the pipeline. Implements decisions #6A, #8A, #10A, #14A:
  - tool_use API for forced structured output (no JSON-parse drama).
  - Layered retry: 3 transport/429/5xx retries with exponential backoff, 1 schema-repair attempt on Zod validation failure, 1 refusal retry.
  - Prompt-version hashing: SHA1(prompt content) → 12 hex chars → memo key suffix. Prompt edits invalidate cache automatically.
  - Per-call cost telemetry with per-model pricing.
  - Fail-loud after exhaustion; worker decides dead-letter vs replay.
- **SDK boundary types** (`src/agents/sdk-types.ts`) — `AnthropicLikeClient`, `LLMError` with category-aware classification.
- **Three LLM agents** as thin wrappers over `runLLMAgent`: Impact Mapper (Sonnet), Change Narrator (Sonnet), Decision Archaeologist (Haiku detect → Sonnet draft).
- **GitNexus integration** — types, in-memory stub, blocking Reader with timeout policy.
- **Component builder** with slug-resolution per the locked component-identity strategy.
- **Worker `runForShaAsync`** entry point with Phase-1.5 fallback when GitNexus or Impact Mapper fails.
- **Token budget pre-flight** (decision #15A).
- **Cost telemetry persistence** (`<vault>/.kp/telemetry.jsonl`).
- **`kp status` subcommand** with cost rollup by agent / model / time window.
- **SDK boundary mock + 3 hand-crafted JSON fixtures**.
- **CommitNote `truncated` and `truncation_reason` fields** (additive, no schema bump per decision #5A).

### Tests

- 126 passing (was 70 in Phase 1.5; +56 net new).

## [Phase 1.5] — 2026-05-04

Closes the kit-integration gap before LLM agents land in Phase 2.

### Added

- **Trail.md** per-project temporal narrative regenerated on every commit.
- **Per-type builders extracted to pure functions** in `src/pipeline/builders/`.
- **`kp save-note`** — manual save path for Claude Code sessions.
- **`kp session-summary`** — SessionEnd hook handler.
- **`kp init --kit`** — installs CLAUDE.md files, templates, hooks, .gitignore.
- **Bundled kit content** under `kit/`.
- **Composable scenario factories** in `tests/scenarios/`.
- **Spec §5.5** — two-layer role split + folder ownership table.

### Changed

- **Vault commits are now deterministic** via `GIT_AUTHOR_DATE`/`GIT_COMMITTER_DATE` env injection.

### Tests

- 70 passing (was 40 in Phase 1; +30 net new).

## [Phase 1] — 2026-05-04

Initial deterministic backbone. No LLM agents.

### Added

- **Sentinel** — `CommitMeta` extraction with rename detection.
- **Curator** — single writer to the vault, stage-and-promote transactional pattern.
- **Worker, Queue, Memoization, Metadata Index** — all SQLite-backed.
- **Vault git auto-commit**.
- **Schemas** — Zod-validated for all 7 initial note types.
- **Renderers** — deterministic markdown output.
- **CLI** — `kp init`, `kp doctor`, `kp run-once`, `kp replay`, `kp enqueue`, `kp drain`, `kp rebuild-index`.
- **post-commit hook** + **failure notes** path.

### Tests

- 40 passing.
