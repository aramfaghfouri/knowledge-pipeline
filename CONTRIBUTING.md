# Contributing to knowledge-pipeline

Quick orientation for anyone (human or AI) modifying this codebase.

## How the project is structured

- `src/` — production TypeScript. Organized by concern (decision #7A), not by phase. Don't introduce phase-named directories.
- `src/models/` — Zod schemas + types for every note kind. Each note type has its own file plus an entry in `index.ts`.
- `src/pipeline/builders/` — pure functions per note type (decision #2A). Curator orchestrates these.
- `src/pipeline/` — Sentinel, Curator, worker, queue, memoization, message types.
- `src/vault/` — vault-side: metadata index (SQLite), git auto-commit, atomic-rename helpers.
- `src/agents/` — Phase 2+: LLM agents using the shared `runLLMAgent` HOF.
- `src/kit/` — kit-integration glue: save-note, session-summary, install-kit.
- `src/renderers/` — model → markdown.
- `tests/` — vitest. Each module gets a sibling `.test.ts`.
- `tests/scenarios/` — composable commit-history factories (decision #12A) used by E2E tests.
- `kit/` — content files copied into user environments by `kp init --kit`.

## Engineering principles

- **Engineered enough.** Not under (fragile, hacky), not over (premature abstraction). When uncertain, lean toward the simpler version that's easy to refactor later.
- **Explicit over clever.** Names that say what they do. Comments that explain *why*, not *what*.
- **Pure where possible.** Note construction, slug derivation, prompt formatting, frontmatter rendering — all pure functions. Side effects concentrate in Curator (filesystem) and the worker (orchestration).
- **Tests are non-negotiable.** Every behavior change ships with tests. Idempotency assertions are the load-bearing tests of the pipeline; don't relax them lightly.

## Schema versioning policy (decision #5A)

The notes carry `kp_schema_version` in their frontmatter and a global `KP_SCHEMA_VERSION` constant in `src/models/base.ts`. The policy is **bump only on breaking changes**.

### What's a breaking change?

- Removing a field
- Renaming a field
- Changing the semantics of an existing field (e.g. `confidence: 0..1` → `confidence: -1..1`)
- Changing the type of a field
- Removing a value from an enum

### What's *not* a breaking change?

- Adding an optional field with a default
- Adding a new value to an enum (additive)
- Adding a new note kind
- Re-wording rendered prose without changing structured data

When in doubt, treat it as breaking. Cheap to be conservative; expensive to be wrong.

### When you bump

1. Increment `KP_SCHEMA_VERSION` in `src/models/base.ts`.
2. Add a migrator function in `src/models/migrations/v<old>-to-v<new>.ts` that takes `(v_old_frontmatter, v_old_body) → (v_new_frontmatter, v_new_body)`.
3. Register the migrator in the migration registry (Phase 3+ when this exists).
4. Update test fixtures that pin the old version.
5. Note the bump and rationale in `CHANGELOG.md`.

The migrator runs lazily: when Curator (or any reader) sees a note with `kp_schema_version < KP_SCHEMA_VERSION`, it applies the relevant migrators in order before parsing.

## Folder ownership in the vault

Two systems write to the vault. The "single writer" rule (decision #1A) means *single writer per folder*, not single writer overall. Don't violate the boundaries:

| Folder | Owner | Don't touch from |
|---|---|---|
| `Commits/` | Curator | save-note, humans |
| `Architecture/` | Curator | save-note, humans (read-only) |
| `Decisions/ADR-*.md` | Curator | save-note, humans |
| `Decisions/Manual/` | save-note | Curator |
| `Risks/`, `Dependencies/` | Curator | save-note, humans |
| `Trail.md` (per-project) | Curator | everyone (regenerated each commit) |
| `Research/`, `Meetings/`, `Snippets/`, `Scratch/` | save-note | Curator |
| `00 Inbox/Session Summaries/` | session-summary hook | Curator |
| `00 Inbox/Pipeline Failures/` | worker | everyone (gitignored) |
| `02 Concepts/`, `03 Sources/`, `05 Writing/` | humans | both writers |

If you need to add a new note kind, decide which writer owns it before touching code.

## Test conventions

- Idempotency E2E tests in `tests/idempotency.test.ts` are the most important tests. Don't change their assertions without a strong reason.
- Use the scenario factories in `tests/scenarios/` to build commit histories. Don't add inline `gitCommitFile()` chains to new tests — extract a scenario.
- Mock the SDK boundary, not HTTP (decision #9A — comes online in Phase 2).
- VCR fixtures live in `tests/fixtures/llm/<agent>/<test-name>.json` (Phase 2+).
- A failing chaos test (Phase 2+) is *not* a flake. Fix the retry logic.

## Don't

- Add Phase-named directories (`src/phase2/`).
- Introduce new agents without going through `runLLMAgent` (Phase 2+, decision #6A).
- Add a "manual override" code path that skips memoization or stage-and-promote.
- Reproduce content from third-party sources (license risk).
- Touch the vault from anywhere except Curator, save-note, session-summary, or installKit.
