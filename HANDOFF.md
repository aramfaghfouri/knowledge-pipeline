# Knowledge Pipeline — Handoff

A self-contained resume document. If you're picking this project back up after a break, or you're a fresh AI agent reading this for the first time, **start here**.

If your specific task is to **install and bootstrap** the pipeline in a new project, read [`SETUP.md`](SETUP.md) instead — it's the runbook.

## What this is

A commit-driven multi-agent system that turns a code repo's git history into a self-contained Obsidian vault. Goal: a fresh AI agent given only the project folder can resume work without access to the code itself.

The full architectural rationale is in `docs/knowledge-pipeline-design.md` (~1000 lines, 32 locked decisions across two `gt-plan` review sessions). The build was delivered in 5 phases. **All phases are now shipped at the level needed for production use.**

## Status snapshot

| Phase | What it adds | Status |
|---|---|---|
| Phase 1 | Deterministic backbone — Sentinel, Curator, queue, worker, SQLite metadata index, Commit notes, post-commit hook, vault-git auto-commit | ✅ shipped |
| Phase 1.5 | Kit integration — Trail.md, save-note, session-summary, init --kit, builder extraction, scenario factories, role-split docs | ✅ shipped |
| Phase 2 | GitNexus Reader + 3 LLM agents + Component builder + cost telemetry + `kp status` + truncation pre-flight | ✅ shipped |
| Phase 3 | Decision/Risk/Dependency builders + supersession side-effect (predecessor's `superseded_by` patched atomically) | ✅ shipped |
| Phase 4 lite | Pino structured logging + CLI Phase 2 auto-detection + `kp daemon` long-running queue watcher | ✅ shipped |
| Phase 5 | Vault Auditor + Dashboard regeneration + structural-invariant checking + `kp eval` (full runner with answerer + grader) | ✅ shipped |
| Summarize-then-hunk | Impact Mapper partition + merge for oversized contexts (replaces truncation when symbols > target) | ✅ shipped |
| Phase 4 full | Ruflo memo backend, Anthropic Batch API | ⏳ post-MVP optimizations |

**Tests:** 183/183 green. Was 70 in Phase 1.5; +113 net new across Phase 2, 3, 5, bootstrap, eval, and summarize-then-hunk.

## Bootstrap principle (load-bearing)

A core design principle: **a Claude agent reading the documentation must be able to install and connect everything together** without writing TypeScript glue. This drove several Phase 2/3/5 decisions:

1. `kp run-once`, `kp drain`, `kp replay` auto-detect Phase 2 from `ANTHROPIC_API_KEY`. No programmatic wrapper needed.
2. `kp doctor` validates Phase 2 readiness end-to-end (env var, gitnexus endpoint, agent config sections present).
3. `SETUP.md` is the agent-readable bootstrap document — explicit commands, expected output, failure-mode mapping. New features land with corresponding SETUP.md updates so a fresh agent can activate them.
4. `vault-pipeline.toml.example` and `.env.example` document every config knob.

When extending the pipeline, preserve this property. If a new feature needs setup steps, those steps go in SETUP.md before the feature is considered shipped.

## What the pipeline does today

When `kp run-once <sha>` is invoked in a code repo with `ANTHROPIC_API_KEY` set, the worker runs the full async pipeline. Every commit produces:

- **Commit note** with full git metadata + LLM-derived narrative + blast radius + risk level + truncation flag if the diff was too large
- **Component note(s)** — one per logical component the Impact Mapper identified. Slug-resolution preserves identity across refactors
- **Decision note** — when the Decision Archaeologist's two-pass detection (Haiku → Sonnet) flags the commit as ADR-worthy. Numbered project-scoped (`0001-…`, `0002-…`)
- **Risk note(s)** — when component severity ≥0.8 OR project blast radius ≥0.7 with high/critical risk level
- **Dependency note(s)** — for each new/removed import; updates create a version_history entry; removals flip `status: removed` while preserving history
- **Trail.md** — per-project temporal narrative regenerated from vault git
- **Dashboard** at `04 Dashboards/<P>-state.md` — pure derived state aggregating commit/component/risk/decision counts plus recent activity
- **Audit report** at `00 Inbox/Audit Reports/<date>-<sha7>.md` — every Nth commit (default 10), checks 5 structural invariants and reports findings

The whole thing is idempotent: `kp replay <sha>` produces a byte-identical vault including byte-identical vault-git history.

If `ANTHROPIC_API_KEY` is unset, the pipeline runs in Phase 1.5 mode: just Sentinel + basic Commit notes + Trail. No LLM calls.

## Cross-cutting properties

- **Tool_use API for structured output** (decision #6A): every agent uses Anthropic's tool_use to force schema-compliant JSON.
- **Aggressive layered retry + fail-loud** (decision #8A): 3 transport retries with exp backoff, 1 schema-repair on Zod failure, 1 refusal retry, then fail-loud. `kp replay` is the escape hatch.
- **Prompt-versioned memo keys** (decision #10A): SHA1 of prompt → memo key suffix. Edit a prompt → cache invalidates automatically.
- **Per-agent memoization**: failed agent doesn't waste cached output of others. `Promise.allSettled` (decision #16A).
- **Structured logging via Pino** (Phase 4 lite): replaces ad-hoc `console.log`. JSON to stdout, pretty to TTY. `LOG_LEVEL` env var controls verbosity.
- **Per-call cost telemetry**: every LLM call appends to `<vault>/.kp/telemetry.jsonl`. `kp status` rolls up by agent, model, time window.
- **Per-agent model selection** (decision #14A): Sonnet for reasoning, Haiku for cheap detect-pass. No Opus.

## Repository layout

```
knowledge-pipeline-ts-final/
├── README.md                    ← user-facing intro + quickstart
├── HANDOFF.md                   ← this file
├── SETUP.md                     ← agent-readable bootstrap runbook
├── CONTRIBUTING.md              ← schema versioning + folder ownership
├── CHANGELOG.md                 ← per-phase change log
├── .env.example                 ← documents env vars
├── docs/
│   └── knowledge-pipeline-design.md   ← the spec (~1000 lines, 32 decisions)
├── src/
│   ├── cli.ts                   ← commander-based CLI with Phase 2 auto-detect
│   ├── cli-status.ts            ← `kp status`
│   ├── config.ts                ← TOML loader, Zod-validated
│   ├── logger.ts                ← Pino structured logging (Phase 4 lite)
│   ├── phase2-bootstrap.ts      ← env loading + Phase 2 deps factory
│   ├── models/                  ← Zod schemas for 8 note types
│   ├── pipeline/
│   │   ├── builders/            ← pure-function note builders
│   │   │   ├── commit.ts        ← Phase 1
│   │   │   ├── component.ts     ← Phase 2 (slug resolution)
│   │   │   ├── decision.ts      ← Phase 3 (numbering, supersession)
│   │   │   ├── risk.ts          ← Phase 3 (severity + blast-radius rules)
│   │   │   ├── dependency.ts    ← Phase 3 (create + version history)
│   │   │   ├── dashboard.ts     ← Phase 5 (pure aggregation)
│   │   │   └── trail.ts         ← Phase 1.5
│   │   ├── sentinel.ts
│   │   ├── curator.ts           ← Phase 5 added curateDashboard()
│   │   ├── memoization.ts
│   │   ├── queue.ts
│   │   ├── worker.ts            ← runForSha (sync, P1.5) + runForShaAsync (P2-5)
│   │   └── messages.ts
│   ├── agents/
│   │   ├── runner.ts            ← runLLMAgent HOF (decision #6A)
│   │   ├── sdk-types.ts
│   │   ├── impact-mapper.ts     ← Phase 2 (Sonnet)
│   │   ├── change-narrator.ts   ← Phase 2 (Sonnet)
│   │   ├── decision-archaeologist.ts  ← Phase 2 (Haiku detect → Sonnet draft)
│   │   ├── auditor.ts           ← Phase 5 (structural invariants)
│   │   ├── gitnexus-reader.ts
│   │   ├── gitnexus-stub.ts
│   │   ├── gitnexus-types.ts
│   │   ├── budget.ts            ← truncation pre-flight (decision #15A)
│   │   ├── telemetry-log.ts     ← cost telemetry persistence
│   │   └── prompts/             ← agent prompts loaded at runtime
│   ├── kit/                     ← Phase 1.5: save-note, session-summary, install-kit
│   ├── renderers/               ← markdown rendering for all note types
│   ├── vault/                   ← metadata index, deterministic git auto-commit
│   └── rtk-wrapper.ts
├── kit/                         ← bundled content for `kp init --kit`
├── tests/
│   ├── *.test.ts                ← 156 tests across 19 files
│   ├── llm-mock.ts              ← SDK-boundary mock + fixture loader
│   ├── fixtures/llm/            ← hand-crafted JSON fixtures + README
│   └── scenarios/               ← composable commit-history factories
├── hooks/post-commit
├── vault-pipeline.toml.example
└── package.json + pnpm-lock.yaml + tsconfig.json + vitest.config.ts
```

## Setup from scratch

See [`SETUP.md`](SETUP.md). The short version:

```bash
pnpm install
pnpm test                       # expect 156/156 green
pnpm exec tsx src/cli.ts --help # CLI reachable
pnpm link --global              # exposes `kp` on $PATH

# In your code repo:
cd /path/to/your/code-repo
kp init                         # write vault-pipeline.toml
kp init --kit                   # install CLAUDE.md + templates
echo "ANTHROPIC_API_KEY=sk-..." > .env
kp doctor                       # verify Phase 2 enabled
git commit --allow-empty -m "test"
kp drain
kp status                       # see costs
```

## Locked decisions (32 total — don't relitigate without strong reason)

The first 16 (Phase 1) and the next 16 (Phase 1.5+) are documented as Appendix A and A2 in the spec. Most consequential:

- **#1A Single writer per folder** — pipeline + kit + humans coexist by owning disjoint folders.
- **#2A Per-type builders are pure functions** in `src/pipeline/builders/`. Curator orchestrates.
- **#3A Direct Anthropic SDK** — no Ruflo or MCP layer in the hot path.
- **#6A HOF runner + tool_use** for all structured LLM output.
- **#8A Aggressive layered retry + fail-loud**.
- **#10A VCR determinism in tests + non-determinism in prod + prompt-versioned memo keys**.
- **#13A Static GitNexus timeout + observability via `kp status`**.
- **#14A Per-agent model selection + cost telemetry**.
- **#15A Truncation in P2, full summarize-then-hunk in P3** (P2 truncation shipped; full strategy is the one Phase 3 deferral noted below).
- **#16A `Promise.allSettled` for parallelism**.

## Remaining work (not on the critical path)

These items would round out the system but aren't required for the success criterion. The first two need external resources I couldn't produce in the build environment; the rest are post-MVP optimizations.

**Genuinely blocked on external resources:**

1. **Real GitNexus MCP adapter** — current production path is `endpoint = "stub"`. Wiring up the real MCP server is mechanical once the GitNexus side is ready; the `GitNexusAdapter` interface is the boundary. **Cannot finish without the GitNexus service.**
2. **Recorded LLM fixtures** — `pnpm record:fixtures` script is written and wired into `package.json`. Running it requires `ANTHROPIC_API_KEY`. Hand-crafted fixtures ship in the meantime, labeled as such. **Cannot finish without API access.**

**Post-MVP optimizations (would require work but no external resources):**

3. **Ruflo memoization backend** — `MemoBackend` interface is in place; just an alternate impl. Phase 4 full.
4. **Anthropic Batch API** — 50% discount for non-latency-critical agents (Decision Archaeologist, Vault Auditor). Phase 4 full.

## Things that bit us during the build (lessons-learned)

1. **Zod `.default()` makes input ≠ output type.** Cast `outputSchema as unknown as z.ZodType<Output>` in agent wrappers. Don't "clean it up" — it's there for a reason.
2. **Dynamic `require()` doesn't work in tsx/ESM.** Top-level imports only.
3. **Frontmatter only renders fields under `note.frontmatter`.** Top-level Zod fields don't appear in YAML; render them as body content (e.g. `⚠️ Truncated:` warning) or add to `CommonFrontmatterSchema`.
4. **Vault git determinism required env-var injection.** `commitVaultChanges` pins `GIT_AUTHOR_DATE`/`GIT_COMMITTER_DATE`. Force-replay produces byte-identical vault git history.
5. **CWD-resolution bugs near-shipped twice.** Both times caught by subprocess CLI tests, not unit tests. When adding a new CLI feature, also add a `cli-e2e.test.ts` subprocess test.
6. **Pino transport requires the worker thread to flush.** When testing, set `LOG_LEVEL=silent` in vitest config to avoid scrambled output.
7. **The bootstrap principle is load-bearing.** Wiring `kp run-once` to auto-detect Phase 2 from env was originally deferred to "Phase 4 daemon mode." That deferral was wrong — without it, no agent could install the pipeline by reading docs. Got fixed in this drop.

## Operating principles

- **Engineered enough.** Not under, not over.
- **Explicit over clever.** Names that say what they do.
- **Pure where possible.** Note construction, slug derivation, prompt formatting, frontmatter rendering — all pure functions. Side effects concentrate in Curator (filesystem) and worker (orchestration).
- **Tests are non-negotiable.** Every behavior change ships with tests. The chaos suite (`tests/runner.test.ts`, 19 tests) is the proof that decision #8A is implemented; don't relax it.
- **Folder ownership.** Two writers (Curator, kit) plus humans. Nobody crosses into another's folder.
- **Documented = stable.** A commit is "documented" only after the entire pipeline succeeds. `kp replay` is the escape hatch.
- **The bootstrap principle.** A Claude agent reading the docs can install + connect everything. New features come with SETUP.md updates.
