# Knowledge Pipeline — Design Specification

A commit-driven multi-agent system that turns a code repository's git history into a self-contained Obsidian vault, structured so a fresh AI agent can resume the project from the vault alone.

---

## 1. Goal and non-goals

### Goal

On every commit to a code repository, automatically produce and update Obsidian notes that capture: what changed, why, what's affected, what risks were introduced, and how the change fits into the project's evolving architecture. The vault must be **comprehensive enough that another AI agent, given only the relevant project folder in the vault, can make sound decisions for continuing the project without access to the code repo or this conversation.**

### Non-goals

- **Not a documentation generator.** This system documents *change*, not the codebase as it stands. Code-explanation lives in code; this captures decisions, evolution, and architectural state.
- **Not a replacement for human-curated notes.** Per the kit's philosophy: `02 Concepts/` and `05 Writing/` remain human-controlled. The pipeline only writes to project-specific folders under `01 Projects/<Project>/`.
- **Not real-time.** The pipeline runs after each commit, asynchronously. Commits are not blocked.
- **Not multi-repo aware in v1.** One pipeline serves one code repo paired with one vault project. Multi-repo orchestration is future work.

---

## 2. System overview

### Three external tools, one orchestrator, seven agents

External tools (already exist):

- **GitNexus** — code knowledge graph engine, MCP-native. Provides `detect_changes` (blast radius), `query` (symbol search), `cypher` (raw graph queries). PostToolUse hook fires when its index is fresh.
- **RTK** — Rust CLI proxy that compresses git, gh, read, grep, find, diff output by 60–90% before the agent sees it. Used at every git/file boundary.
- **Ruflo** — agent orchestration runtime built on Claude Code. Hosts the swarm, provides persistent memory, handles inter-agent message routing.

Pipeline (this spec):

- **Knowledge Pipeline** — a Ruflo workflow definition with seven agents organized in a hierarchical topology. Triggered by a git `post-commit` hook on the code repo. Writes to a separate vault git repo.

### Top-level flow

```
git commit on code repo
    │
    ▼
post-commit hook (fires async, releases git immediately)
    │
    ▼
Pipeline queue (bounded FIFO, capacity 20)
    │
    ▼
Worker (single, serial) waits for GitNexus index-ready signal
    │
    ▼
Sentinel → GitNexus Reader → [Impact Mapper, Change Narrator, Decision Archaeologist] (parallel)
    │
    ▼
Curator (single writer, transactional stage-and-promote)
    │
    ▼
Graph Linker → vault git commit
    │
    ▼
Periodic: Vault Auditor (every Nth commit)
```

---

## 3. Architecture (decisions baked in)

The architectural decisions from the review:

| # | Decision | Rationale |
|---|---|---|
| 1 | **Single writer (Curator)** has vault write access | Atomicity, DRY templates, deterministic state |
| 2 | **Async indexing with index-ready signal** | Honors per-commit goal without commit latency |
| 3 | **Pure message-passing** between agents | Testable per-agent, replayable per stage |
| 4 | **Vault as separate git repo** | Rollback isolation, audit history, kit alignment |

### Component boundaries

- **Code repo** — source of truth for code. Owns `.gitnexus/`, `.rtk/`, `.claude/` configs, `.claude/hooks/post-commit.py`, `vault-pipeline.toml`.
- **Vault repo** — source of truth for project knowledge. Owns the project folder structure, Obsidian config, vault-side git history.
- **Pipeline runtime** — Python package (own repo or `vault-pipeline/` subdir of code repo, your choice). Defines agents, schemas, Curator, Sentinel, queue, hooks. The single piece of code we own.
- **GitNexus, RTK, Ruflo** — installed dependencies. We configure but do not modify.

### Dependency graph

```
post-commit hook (bash)
    └── pipeline runtime (Python)
            ├── ruflo (MCP client) ──── ruflo daemon
            ├── gitnexus (MCP client) ── gitnexus daemon
            ├── rtk (subprocess) ─────── rtk binary
            └── curator (writes to vault repo)
                    └── obsidian-cli (subprocess, optional)
```

The pipeline runtime is the only first-party code. Everything else is a stable dependency.

---

## 4. Pipeline stages and agent contracts

Pure message-passing (#3A): each stage takes a structured input and produces a structured output. No shared mutable state. Outputs are serializable (JSON) and form the VCR fixture surface for testing.

### Stage 0: Trigger (bash)

- **Trigger:** git `post-commit` hook on code repo.
- **Action:** writes commit SHA + repo path to pipeline queue file (`~/.knowledge-pipeline/queue.jsonl`), exits immediately. Does not block git.

### Stage 1: Sentinel

- **Input:** `{commit_sha, repo_path}`
- **Action:** waits for GitNexus PostToolUse index-ready signal for this SHA. Then collects raw commit metadata using RTK-compressed git commands.
- **Output:**
  ```
  CommitMeta {
    sha, parent_shas[], author, committer, timestamp,
    message_subject, message_body,
    changed_files[] { path, change_type (A/M/D/R), additions, deletions },
    raw_diff_compressed (RTK aggressive),
    branch, is_merge_commit
  }
  ```
- **Failure modes:** index-ready signal times out (30s default) → fail stage; queue retains entry for retry.

### Stage 2: GitNexus Reader

- **Input:** `CommitMeta`
- **Action:** one consolidated GitNexus query (#13A) for everything downstream agents need.
- **Output:**
  ```
  CommitContext {
    commit: CommitMeta,
    impact: {
      changed_symbols[] { name, kind, file, change_type },
      direct_dependents[] { symbol, file, distance: 1 },
      transitive_dependents[] { symbol, file, distance: 2..N },
      blast_radius_score (0..1),
      affected_processes[],   // from gitnexus detect_changes
      risk_level (low/medium/high)
    },
    signature_changes[] { symbol, before, after },
    new_symbols[],
    removed_symbols[],
    new_imports[]              // potential new dependencies
  }
  ```
- **Token budget:** 8k. Overflow → see §12.

### Stage 3: Parallel agents

These three run concurrently from the same `CommitContext`. They do not communicate with each other.

#### 3a. Impact Mapper

- **Input:** `CommitContext`
- **Action:** produces a structured impact summary suitable for the Component note updates.
- **Output:**
  ```
  ImpactReport {
    affected_components[] {
      component_id, component_name,
      change_summary (1-3 sentences),
      symbols_touched[],
      backlinks_to_other_components[]
    },
    new_components[],
    removed_components[]
  }
  ```
- **Token budget:** 12k.

#### 3b. Change Narrator

- **Input:** `CommitContext` + recent vault context (last 5 commit notes for this project, fetched via SQLite metadata index — see §5)
- **Action:** produces a human-readable narrative of what changed and why, using commit message + diff + recent context for continuity.
- **Output:**
  ```
  Narrative {
    headline (1 sentence),
    body (markdown, 3-8 paragraphs),
    references_prior_commits[] { sha, reason }
  }
  ```
- **Token budget:** 30k. Largest budget; this is the agent that produces the most prose. Overflow → summarize-then-hunk (§12).

#### 3c. Decision Archaeologist

- **Input:** `CommitContext` + recent Decisions (last 10 decision notes, via SQLite index)
- **Action:** detects ADR-worthy events (signature changes to public APIs, new third-party deps, removed/deprecated symbols, config shifts). Drafts a Decision note only if warranted; otherwise outputs `None`.
- **Output:**
  ```
  DecisionDraft | None {
    title,
    context (paragraph),
    decision (paragraph),
    consequences (paragraph),
    superseded_decisions[],   // existing decision notes this overrides
    confidence (0..1)         // <0.7 marks it as draft for human review
  }
  ```
- **Token budget:** 15k.

### Stage 4: Curator

- **Input:** `CommitMeta`, `CommitContext`, `ImpactReport`, `Narrative`, `DecisionDraft | None`
- **Action:** the only writer (#1A). Renders all notes from Pydantic models (#5A). Writes to a tmp staging directory; on success, atomic-moves to the vault and triggers a vault-side git commit (#7A).
- **Output:**
  ```
  CurationResult {
    notes_written[] { path, note_type, action: created|updated },
    failures[]
  }
  ```
- **Failure modes:** any render failure or filesystem error aborts the entire stage; nothing is moved to vault; failure note dropped in `00 Inbox/Pipeline Failures/<sha>-error.md`.

### Stage 5: Graph Linker

- **Input:** `CurationResult` + SQLite metadata index
- **Action:** ensures Obsidian wikilinks resolve and that the new commit note is backlinked from related notes (other commits touching same files, affected component notes, related decisions). Updates SQLite index. Idempotent: link-set semantics, never list-append.
- **Output:**
  ```
  LinkResult {
    links_added: int,
    links_repaired: int,
    orphans_detected[]
  }
  ```

### Stage 6: Vault git commit

- **Input:** all preceding stages succeeded.
- **Action:** `git add . && git commit -m "kp: <sha7> <commit_subject>"` in the vault repo. Tagged as a pipeline-generated commit.

### Stage 7: Vault Auditor (periodic, not per-commit)

Runs every 10th commit, or on a weekly cron, whichever fires first.

- **Input:** vault path + project name.
- **Action:** validates structural invariants — every Component note links to ≥1 Commit, no orphan Risks, every wikilink resolves, Dashboard counts match folder size, every Decision links to a Commit.
- **Output:** `00 Inbox/Audit Reports/<date>-audit.md` with findings.

---

## 5. Vault layout

The kit's structure, extended for project-specific automation. The pipeline only writes inside `01 Projects/<Project>/` and `00 Inbox/`.

```
<vault root>/
├── 00 Inbox/
│   ├── AI Captures/                    [kit, untouched]
│   ├── Session Summaries/              [kit, untouched]
│   ├── Pipeline Failures/              [NEW] failed-commit error notes
│   └── Audit Reports/                  [NEW] periodic auditor output
├── 01 Projects/
│   └── <Project>/
│       ├── Index.md                    [NEW] project root, current state digest
│       ├── Architecture/
│       │   ├── Components/             [NEW] one note per logical component
│       │   ├── Call-Graphs/            [NEW] exported GitNexus subgraphs
│       │   └── Constraints.md          [NEW] hand-edited; pipeline reads, never writes
│       ├── Commits/                    [NEW] one note per commit
│       ├── Decisions/                  [NEW] ADR-style notes
│       ├── Risks/                      [NEW] open risks tracked over time
│       ├── Dependencies/               [NEW] third-party dep history
│       ├── Research/                   [kit] human-controlled
│       ├── Meetings/                   [kit] human-controlled
│       ├── Snippets/                   [kit] human-controlled
│       └── Scratch/                    [kit] human-controlled
├── 02 Concepts/                        [kit, human-only]
├── 03 Sources/                         [kit, human-only]
├── 04 Dashboards/
│   └── <Project>-state.md              [NEW] regenerated each commit
├── 05 Writing/                         [kit, human-only]
├── 90 Templates/
│   └── kp-templates/                   [NEW] templates for KP note types
├── 99 Archive/                         [kit]
└── .kp/
    ├── metadata.sqlite                 [NEW] vault metadata index (§9)
    └── pipeline-state/                 [NEW] Ruflo persistent memory mirror
```

Note: `.kp/` is git-ignored in the vault repo. SQLite is rebuilt on demand from the vault if missing.

### What's git-ignored in the vault

- `.kp/` (recreatable)
- `.obsidian/workspace.json` and other Obsidian per-machine state
- `00 Inbox/Pipeline Failures/` (debug-only, regenerated)

### Two layers of project knowledge: queryable state vs temporal narrative (#4A, Phase 1.5)

The vault carries project knowledge in **two coordinated layers** that answer different kinds of questions. The split is explicit; AI agents reading the vault should know which layer to use.

#### Layer 1 — current state (queryable)

Source: the metadata index at `<vault>/.kp/metadata.sqlite` plus per-note frontmatter. Captures **what is true right now**: which components exist, what the most recent commit touched, which ADRs are active, which notes link to which.

Use for: "What is X?" / "Where is Y?" / "Show me notes of type Z linked to W."

Access pattern: SQLite query against the index, or direct read of note frontmatter. Sub-millisecond response. Always reflects post-current-commit state because the Curator updates the index in the same critical section as the atomic-rename promote.

Properties:
- Structured, typed, fast.
- Regenerable from filesystem at any time via `kp rebuild-index`.
- Not a temporal record — it captures the *present*, not the past.

#### Layer 2 — temporal narrative (storied)

Source: the vault's own git history. Each pipeline-generated commit is `kp: <code-sha7> <subject>`, which gives a clear causal arrow from each code commit to one bundle of vault changes. Per-project, a `Trail.md` note (regenerated each commit by the Curator) is a derived view of the last 30 days, formatted by date with vault-side file changes per commit.

Use for: "How did we get here?" / "When did Y change?" / "What was the rationale before the latest decision?"

Access pattern: read `01 Projects/<Project>/Trail.md` for the recent window, or run `git log` directly in the vault root for older history. The Trail surface is project-folder-relative because the success criterion ("AI agent given only the project folder can resume the project") requires it to be inside that folder.

Properties:
- Sequential, episodic, story-shaped.
- Contains rollback points, decision drift, and "we tried X before settling on Y" signals.
- Human-mutable: humans `git rebase`, `git revert`, or hand-edit the vault. Not a tamper-proof audit log; that's a property of layer 1.

#### Why both layers exist

Each layer answers questions the other can't:

- The metadata index can tell you "ADR-007 is the active decision about authentication." It cannot tell you "ADR-007 supersedes a previous ADR-003 that we tried for two months and rejected because of operational pain."
- Vault git history can show you that supersession story. It cannot answer "show me every Component note linked to the auth module" without parsing all `.md` files.

Forcing one layer to do the other's job is a category error. The pipeline maintains both deliberately; AI agents and humans should query whichever fits the question.

#### Folder ownership table

Two systems write to the vault, plus humans. The "single writer" rule (#1A) means *single writer per folder*, not single writer overall:

| Folder | Owner |
|---|---|
| `01 Projects/<P>/Commits/` | Curator |
| `01 Projects/<P>/Architecture/Components/` | Curator (Phase 2) |
| `01 Projects/<P>/Architecture/Call-Graphs/` | Curator (Phase 5) |
| `01 Projects/<P>/Decisions/ADR-*.md` | Curator (Phase 3) |
| `01 Projects/<P>/Decisions/Manual/` | `kp save-note --type decision` |
| `01 Projects/<P>/Risks/` | Curator (Phase 3) |
| `01 Projects/<P>/Dependencies/` | Curator (Phase 3) |
| `01 Projects/<P>/Trail.md` | Curator (Phase 1.5) |
| `01 Projects/<P>/Research/` | `kp save-note --type research` |
| `01 Projects/<P>/Meetings/` | `kp save-note --type meeting` |
| `01 Projects/<P>/Snippets/` | `kp save-note --type snippet` |
| `01 Projects/<P>/Scratch/` | Human / `kp save-note` |
| `00 Inbox/Session Summaries/` | `kp session-summary` hook |
| `00 Inbox/AI Captures/` | Human |
| `00 Inbox/Pipeline Failures/` | Worker (gitignored) |
| `02 Concepts/` | Human (curated) |
| `03 Sources/` | Human |
| `04 Dashboards/` | Curator (Phase 5) |
| `05 Writing/` | Human / `kp save-note --type writing` |
| `90 Templates/` | Human (Obsidian Templates plugin) |
| `99 Archive/` | Human |

The boundary is enforced by code: each writer only ever writes to its own folders. Curator's atomic-rename promote operates only on staged paths it built; `kp save-note` routes by `--type` to a fixed folder; `kp session-summary` writes only to `00 Inbox/Session Summaries/`. AI agents reading the vault should respect the same boundaries when authoring notes.

---

## 6. Note schemas

All notes are produced by Pydantic models (#5A) that render to Markdown with YAML frontmatter. Schema versioning lives in frontmatter.

### Common frontmatter

Every pipeline-produced note carries:

```yaml
---
kp_version: 1
kp_type: <commit | component | decision | risk | dependency | dashboard | call-graph>
kp_schema_version: 1
project: <project-name>
created: <iso8601>
updated: <iso8601>
generated_by: knowledge-pipeline
generated_for_sha: <sha>     # the commit that triggered this write
tags: [...]
---
```

### Note types

#### 6.1 Commit note — `01 Projects/<Project>/Commits/<YYYY-MM-DD>-<sha7>.md`

One per commit. Filename keyed by SHA — overwrite-safe (#6A).

Sections:
- **Headline** — Narrator's one-line summary.
- **Commit metadata** — author, time, parent SHAs, branch, files-changed count, +/-.
- **Narrative** — Narrator's prose body.
- **Impact** — affected components (linked), blast radius score, risk level.
- **Decisions made** — link to Decision note if Archaeologist created one.
- **Risks introduced** — link to Risk notes if any.
- **Backlinks to prior related commits** — set semantics; max 10.

#### 6.2 Component note — `01 Projects/<Project>/Architecture/Components/<component-slug>.md`

One per logical component. Lifecycle: created when first touched; updated when changed; never deleted (status flips to `removed` if the component is gone, with a final commit reference).

Sections:
- **Purpose** (single paragraph; updated when scope changes, not on every commit).
- **Public surface** — exported symbols, current as-of latest commit.
- **Dependencies** — internal and external.
- **Recent changes** — last 5 commits affecting this component, linked.
- **Open risks** — links to Risk notes.
- **Status** — `active | deprecated | removed`.

#### 6.3 Decision note — `01 Projects/<Project>/Decisions/<NNNN>-<slug>.md`

ADR-style. NNNN auto-incremented. Created by Archaeologist. Confidence < 0.7 is marked `status: draft` and surfaced in the project Dashboard for human review.

Sections (standard ADR):
- **Status** — `draft | accepted | superseded`.
- **Context** — what situation prompted the decision.
- **Decision** — what was decided.
- **Consequences** — positive and negative.
- **Superseded by / Supersedes** — links if applicable.
- **Origin commit** — link to Commit note.

#### 6.4 Risk note — `01 Projects/<Project>/Risks/<slug>.md`

Created when Impact Mapper or Decision Archaeologist flags a risk (high blast radius, removed-but-still-imported symbol, deprecated dep, missing tests in changed area).

Sections:
- **Description** — what the risk is.
- **Origin** — commit that introduced it.
- **Severity** — `low | medium | high`.
- **Status** — `open | mitigated | accepted | obsolete`.
- **Affected components** — links.
- **Mitigation notes** — append-only log of subsequent commits or human notes that touched this risk.

#### 6.5 Dependency note — `01 Projects/<Project>/Dependencies/<dep-name>.md`

One per third-party dep. Created when first introduced; updated when version changes or it's removed.

Sections:
- **Current version** + introduced-at commit.
- **Version history** — append-only.
- **Why introduced** — extracted from commit message + Narrator output.
- **Used by components** — links.
- **Status** — `active | removed | deprecated`.

#### 6.6 Dashboard — `04 Dashboards/<Project>-state.md`

Regenerated by Curator on every commit. Pure derived state; safe to delete and rebuild.

Sections:
- **At a glance** — commit count, component count, open risk count, draft decisions, last commit.
- **Recent activity** — last 10 commits, linked.
- **Highest-risk areas** — top 5 components by recent change frequency × blast-radius.
- **Draft decisions awaiting review** — links.
- **Audit status** — last audit result.

#### 6.7 Call-graph note — `01 Projects/<Project>/Architecture/Call-Graphs/<flow-name>.md`

Manually triggered (not per-commit). When a Vault Auditor or human identifies a critical execution flow, a call-graph note is generated from a GitNexus Cypher query and embedded as a Mermaid diagram + textual narrative.

#### 6.8 Trail note — `01 Projects/<Project>/Trail.md` (Phase 1.5)

Per-project temporal narrative surface (#4A). Regenerated by Curator on every commit, after the Commit-note vault-commit lands. The Curator runs a separate stage-and-promote pass: build Trail.md → atomic-rename → second vault-git commit with subject `kp: <sha7> trail update for <subject>`.

Pure derived state from `git log --since=30 days ago` of the vault, parsed for `kp: <sha7> <subject>` commits. Trail-update meta-commits are filtered out by the parser to avoid self-reference noise.

Sections:
- **At a glance** — window (default 30 days), entry count.
- **Recent activity** — entries grouped by date, newest-first. Each entry shows: vault SHA (deterministic via `GIT_AUTHOR_DATE=<code-timestamp>`), code SHA, subject, wikilink to the Commit note, list of vault files touched.
- **Older history** — pointer to `git log` for everything beyond the window.

Filename is fixed; one Trail.md per project folder. Safe to delete; regenerated on next commit.

---

## 7. Configuration: `vault-pipeline.toml`

Single file at code-repo root. All system glue lives here; tool-specific configs (`.gitnexus/`, RTK profile, Ruflo settings) stay where their tools expect them (#8A).

```toml
[project]
name = "<project-name>"
slug = "<project-name-slug>"          # used in vault paths

[vault]
path = "/abs/path/to/vault"
project_folder = "01 Projects/<project-name>"
vault_repo_remote = "<optional git remote>"

[pipeline]
queue_path = "~/.knowledge-pipeline/queue.jsonl"
queue_max_depth = 20                  # bounded FIFO; oldest dropped on overflow
worker_timeout_seconds = 300
auditor_every_n_commits = 10

[pipeline.indexing]
gitnexus_index_ready_timeout_seconds = 30

[pipeline.idempotency]
memoization_backend = "ruflo"         # or "sqlite"
memoization_ttl_days = 365            # stage-keyed memos retained 1y

[pipeline.failure]
staging_dir = "~/.knowledge-pipeline/staging"
failure_notes_path = "00 Inbox/Pipeline Failures"

[budgets]
sentinel_tokens = 10000
gitnexus_reader_tokens = 8000
impact_mapper_tokens = 12000
change_narrator_tokens = 30000
decision_archaeologist_tokens = 15000
overflow_strategy = "summarize-then-hunk"   # see §12

[agents]
# Each agent: model, prompt path, optional overrides
[agents.sentinel]
model = "claude-haiku-4-5"             # cheap, deterministic
prompt = "agents/sentinel.md"

[agents.gitnexus_reader]
model = "claude-haiku-4-5"
prompt = "agents/gitnexus_reader.md"

[agents.impact_mapper]
model = "claude-sonnet-4-6"
prompt = "agents/impact_mapper.md"

[agents.change_narrator]
model = "claude-sonnet-4-6"
prompt = "agents/change_narrator.md"

[agents.decision_archaeologist]
model = "claude-sonnet-4-6"
prompt = "agents/decision_archaeologist.md"
draft_confidence_threshold = 0.7

[agents.curator]
model = "claude-haiku-4-5"             # rendering, not reasoning
prompt = "agents/curator.md"

[agents.graph_linker]
model = "claude-haiku-4-5"
prompt = "agents/graph_linker.md"

[agents.vault_auditor]
model = "claude-sonnet-4-6"
prompt = "agents/vault_auditor.md"
schedule = "every-10-commits"          # or cron expression

[testing]
fixtures_path = "tests/fixtures"
eval_cron = "0 2 * * *"                # nightly 2am for AI evals
eval_grader_model = "claude-sonnet-4-6"
```

Pydantic-validated on pipeline startup. Fail fast on schema violation.

---

## 8. Trigger and hook mechanics

### Code-repo side

```
<code-repo>/
└── .git/
    └── hooks/
        └── post-commit         (or .claude/hooks/post-commit.py per kit convention)
```

The hook does three things only:

1. Read `vault-pipeline.toml` at code-repo root.
2. Append `{commit_sha, repo_path, timestamp}` to the queue file.
3. Exit (does not block, does not start the worker — the worker is a separate long-running process).

### Worker process

A long-running daemon (systemd unit on Linux, launchd on macOS, scheduled task on Windows) tails the queue file and runs the pipeline serially.

Lifecycle:
- Reads queue entries in order.
- For each entry, checks Ruflo persistent memory for `<sha>:done`. If present, skip (#6A).
- Waits for GitNexus index-ready signal for this SHA (timeout from config).
- Runs pipeline stages 1–6.
- On success: marks `<sha>:done` in memoization; vault-side git commit; queue entry removed.
- On failure: writes failure note; queue entry retained for one retry; after second failure, moves to dead-letter.

### GitNexus index-ready signal

GitNexus's PostToolUse hook fires on its own indexing completion. We register a handler that writes a marker file at `~/.knowledge-pipeline/index-ready/<sha>` when index-ready fires for a relevant SHA. The worker polls (or inotify-watches) this path with the configured timeout.

---

## 9. Failure model (transactional stage-and-promote, #7A)

### Staging

Curator (Stage 4) writes all output notes to a tmp directory:

```
~/.knowledge-pipeline/staging/<sha>/
├── Commits/<filename>.md
├── Architecture/Components/<filename>.md
├── Decisions/<filename>.md
└── ... etc
```

### Promote

On full pipeline success (Stages 1–5 all complete without raising):
1. Curator atomic-moves staging contents into vault paths (rename within same filesystem, or copy+delete with fsync if cross-fs).
2. Graph Linker updates SQLite metadata index.
3. Worker triggers vault-repo git commit.
4. Worker marks `<sha>:done` in memoization.

### Abort

On any stage raising:
1. Worker discards staging directory.
2. Writes `00 Inbox/Pipeline Failures/<sha>-error.md` with:
   - Failed stage name
   - Exception message and traceback (truncated)
   - Pipeline state at failure (which stages completed, structured outputs from completed stages)
   - Replay command for manual retry
3. Queue entry retained for one auto-retry; second failure moves to `~/.knowledge-pipeline/dead-letter/`.

### Recovery

Manual replay command:

```
kp replay <sha>
```

Reads the failure note, retries from the failed stage forward (using memoized outputs of completed earlier stages).

---

## 10. Idempotency model (#6A)

### Memoization keys

Each stage memoized under `<sha>:<stage>:done` with output payload. Keys never expire within `pipeline.idempotency.memoization_ttl_days` (default 365). Backend is Ruflo persistent memory by default; SQLite fallback for dev.

### Curator file naming

All file paths derived deterministically from SHA + project name. Re-runs overwrite by path. No filename collisions because SHAs are unique within a repo.

### Backlink semantics

Graph Linker uses set semantics:
- Read existing backlinks from target note's frontmatter.
- Compute new set = existing ∪ {new link}.
- Write back. Never list-append.

This means re-running the pipeline N times produces identical vault state.

### Schema migration

When `kp_schema_version` increments, Curator detects mismatch on read, runs registered migrators in sequence, writes back at current version. Migrations are idempotent and pure functions of frontmatter.

---

## 11. Testing strategy (#9A, #10A, #11A, #12A)

### Test layers

| Layer | Scope | LLM handling | Frequency |
|---|---|---|---|
| Unit | Single function/class | Mocked or N/A | Every PR |
| Per-agent contract | One agent in isolation | VCR fixtures | Every PR |
| Pipeline integration | Full pipeline, real Ruflo/GitNexus/RTK | VCR fixtures | Every PR |
| Idempotency E2E | Pipeline run twice on fixed test repo | VCR fixtures | Every PR |
| Chaos / failure injection | Pipeline with stage failures injected | VCR fixtures | Every PR |
| Vault structural invariants | Property checks against real vault | N/A | Every commit (post-pipeline) |
| AI eval | Grader-LLM scores vault completeness | Live LLM | Nightly |

### Fixtures

A test repo lives under `tests/fixtures/test-repo/` with a fixed history of 10 commits covering: simple add, modify, delete, rename, refactor, merge commit, large diff, breaking signature change, new dep, removed dep.

VCR fixtures recorded per agent per commit. Re-recorded when prompts change (deliberate, version-controlled).

### Per-agent contract tests

Each agent has tests of the shape:

> Given input fixture `commit-N-input.json` and recorded LLM response `commit-N-llm.json`, agent must produce output equal to fixture `commit-N-output.json`.

Schema validation runs on every output.

### Pipeline integration tests

Full pipeline runs against test repo with VCR'd LLM responses. Asserts:
- Notes created at expected paths
- Note frontmatter validates against schema
- All wikilinks resolve
- Vault-side git commit exists for each test commit

### Idempotency E2E test

Run pipeline twice on the same fixed commit. Assert: no diff in vault (file contents and metadata index byte-identical, modulo timestamps which are mocked). Repeat for each test-repo commit.

### Chaos tests

Injection points:
- GitNexus query timeout
- GitNexus returns malformed JSON
- Ruflo coordinator killed mid-stage 3
- Disk full during Curator staging write
- Curator killed between stage and promote
- Agent returns malformed output failing Pydantic validation
- Network partition between worker and GitNexus

For each: assert vault is clean (or unchanged from pre-pipeline state), failure note exists in `00 Inbox/Pipeline Failures/`, replay command succeeds.

### Vault invariant checks

Run after every pipeline success and as part of CI on the test vault. Invariants:

1. Every Component note has ≥1 Commit backlink.
2. No orphan Risk notes (every Risk → ≥1 Component).
3. Every wikilink resolves to an existing file.
4. Every Decision note has an `origin commit` link.
5. Dashboard counts match folder file counts.
6. SQLite metadata index matches filesystem (no missing or extra rows).
7. Every note's frontmatter validates against its `kp_schema_version`.

### AI eval (the goal-aligned test)

Nightly job:
1. Spin up a fresh Claude Sonnet 4.6 session with system prompt: *"You are an AI agent inheriting this project. You have access only to the contents of `<vault>/01 Projects/<project>/`. Answer the following questions based only on the vault."*
2. Ask a fixed set of questions:
   - "What is the high-level purpose of this codebase?"
   - "What are the main components and how do they relate?"
   - "What's the most recent significant change and what does it affect?"
   - "What are the highest-risk areas right now?"
   - "What architectural decisions have been made in the last month?"
   - "If I had to continue development today, where should I start?"
3. A grader-LLM (also Sonnet 4.6) compares answers against a hand-written ground-truth and scores 0–5 per question.
4. Results logged to `00 Inbox/Audit Reports/eval-<date>.md`. Score below threshold triggers a notification.

---

## 12. Performance constraints

### GitNexus query consolidation (#13A)

Stage 2 (GitNexus Reader) issues exactly one consolidated query per commit. The query is a Cypher template that fetches everything downstream agents need. No agent in stages 3+ queries GitNexus directly.

Budget: 8k tokens for the GitNexus Reader's input. The output `CommitContext` object is the only graph-level data the rest of the pipeline sees.

### Token budget per agent (#14A)

Budgets defined in `vault-pipeline.toml`. Pre-flight check: if input exceeds budget, apply overflow strategy.

**Overflow strategy: summarize-then-hunk**

1. Apply RTK's most aggressive compression to the diff.
2. If still over budget, partition the diff by component (using `CommitContext.affected_components`).
3. Run agent N times, once per component partition.
4. Stitch outputs at the end (Curator handles stitching for multi-partition runs by appending sections).
5. If a single component's diff alone exceeds budget, fall back to file-level summary; surface this in Risk note (`risk: large-uncovered-change`).

### Vault read latency (#15A)

SQLite metadata index at `<vault>/.kp/metadata.sqlite`. Schema:

```
notes (
  path TEXT PRIMARY KEY,
  kp_type TEXT,
  kp_schema_version INT,
  project TEXT,
  created TEXT,
  updated TEXT,
  tags JSON,
  outbound_links JSON,
  inbound_links JSON,
  short_summary TEXT
);

backlinks (
  source_path TEXT,
  target_path TEXT,
  PRIMARY KEY (source_path, target_path)
);

memoization (
  sha TEXT,
  stage TEXT,
  output_payload TEXT,
  completed_at TEXT,
  PRIMARY KEY (sha, stage)
);
```

Curator updates `notes` and `backlinks` tables as part of the promote step (atomic with file moves).

If `.kp/metadata.sqlite` is missing or corrupt: rebuild from filesystem on worker start (one-time scan, ~seconds for a typical vault).

### Queue and backpressure (#16A)

Bounded FIFO at `~/.knowledge-pipeline/queue.jsonl`, capacity 20.

On overflow:
- Drop oldest entry.
- Write `00 Inbox/Pipeline Failures/<sha>-skipped-queue-overflow.md` with the dropped commit's metadata.
- Log to worker log.

Single worker, serial processing. With Curator as bottleneck (single writer), parallelism doesn't help; coordination cost would.

Worker timeout per pipeline run: 300s default. On timeout: kill worker subprocess, write timeout failure note, queue entry moves to dead-letter after second timeout.

---

## 13. Build order

Phased so each phase produces something runnable end-to-end. Test before adding the next layer.

### Phase 0 — Prerequisites

- Install GitNexus, RTK, Ruflo per their docs.
- Confirm `npx gitnexus analyze` works on your code repo.
- Confirm `rtk init -g` succeeds and a Claude Code session uses RTK output.
- Confirm Ruflo MCP is reachable.
- Set up the kit's vault structure (the existing `claude_obsidian_graphify_kit` flow): vault git repo, `vault/CLAUDE.md`, `00 Inbox/`, `01 Projects/<Project>/`, templates.

Exit criteria: you can manually run `gitnexus query` and `rtk git diff` and Ruflo agents.

### Phase 1 — Skeleton + Sentinel + Curator (no LLM yet)

Build:
- Pipeline runtime package layout (Python, typed config loader for `vault-pipeline.toml`).
- Pydantic models for all 7 note types.
- Renderers (model → Markdown).
- Sentinel as a deterministic Python class (no LLM): wraps RTK git commands, produces `CommitMeta`.
- Curator as a deterministic Python class (no LLM): takes structured inputs, renders, stages, promotes.
- post-commit hook + queue + worker daemon skeleton.
- SQLite metadata index.
- Vault-side git auto-commit.

Exit criteria: a real commit produces a deterministic Commit note in the vault using only commit metadata (no LLM, no GitNexus). Idempotent E2E test passes.

### Phase 2 — GitNexus Reader + Impact Mapper

Add:
- Stage 2 (GitNexus Reader): consolidated Cypher query, returns `CommitContext`.
- Stage 3a (Impact Mapper): first LLM agent. Use Haiku for speed, Sonnet if quality lacks.
- Component note schema and writes.
- Graph Linker (basic backlinks: Commit ↔ Component).

Exit criteria: a commit produces Commit + Component notes with valid impact data. Vault invariants pass.

### Phase 3 — Change Narrator + Decision Archaeologist

Add:
- Stage 3b (Change Narrator): with vault context loading via SQLite index.
- Stage 3c (Decision Archaeologist): with confidence threshold for draft status.
- Decision and Risk note schemas and writes.

Exit criteria: rich commit notes with prose narratives and ADR-style decisions appearing on relevant commits.

### Phase 4 — Failure handling, idempotency, observability

Add:
- Stage-and-promote transactional writes (move all writes under tmp staging).
- Stage-keyed memoization (Ruflo persistent memory backend).
- Failure notes in `00 Inbox/Pipeline Failures/`.
- Replay CLI: `kp replay <sha>`.
- Worker logging and metrics.

Exit criteria: chaos tests pass. Manual replay works. No vault corruption under any injected failure.

### Phase 5 — Auditor + Dashboard + AI evals

Add:
- Vault Auditor (every-N-commits invariant runs, audit reports).
- Dashboard regeneration on every commit.
- AI eval cron job.

Exit criteria: AI eval scores baseline established; dashboard reflects current state; auditor catches synthetic drift.

### Phase 6 — Polish

- Schema migration framework.
- Multi-repo support (deferred from v1).
- Performance tuning (real-world budgets, prompt iteration).
- Operational runbook.

---

## 14. Open questions and future work

### Open questions for v1

1. **Component identity stability.** When a class is renamed or moved across files, GitNexus tracks it via the rename relation, but how do we keep the corresponding Component note's slug stable? Proposed: slug is a hash of (semantic identity hint from Decision Archaeologist + first-seen commit SHA), human-overridable in frontmatter.
2. **Confidence threshold for Decision drafts.** Default 0.7; needs calibration after real use.
3. **Auditor schedule.** Every 10th commit vs weekly cron — which fires first. Verify this isn't redundant; consider commit-only.
4. **Prompt versioning.** When you tune Change Narrator's prompt, old commit notes drift in style. Backfill option? Or accept stylistic drift and note prompt version in frontmatter?
5. **Dead-letter UX.** What's the surface for a developer to see "these 3 commits failed and are stuck"? CLI command? Vault note?

### Deferred to v2

- Multi-repo (one vault aggregates several code repos).
- Real-time push to a Discord/Slack channel for high-risk commits.
- Web UI dashboard (Bases or external).
- Cross-project link discovery (Concept notes auto-suggested from Component notes).
- Custom agents per project (project-specific reviewers).

### Decisions deliberately avoided in v1

- **No vector store / embeddings.** SQLite metadata index is sufficient for note discovery. Revisit when structured queries hit limits.
- **No parallel pipeline workers.** Curator is the bottleneck; parallelism doesn't help.
- **No automatic Concept note promotion.** Concepts remain human-curated per kit philosophy.

---

## Appendix A — Decision log (the gt-plan review)

All 16 architectural decisions with their alternatives, for traceability:

| # | Decision area | Chosen | Alternatives rejected |
|---|---|---|---|
| 1 | Vault writer model | Single writer (Curator) | Multi-writer folder ownership; single writer + queue |
| 2 | GitNexus indexing | Async with index-ready signal | Synchronous block; batched every N min |
| 3 | Inter-agent comms | Pure message-passing | Shared mutable state; hybrid |
| 4 | Vault location | Separate git repo | Subfolder of code repo; sync-only |
| 5 | Note schema source | Pydantic models + render | JSON Schema + templates; markdown templates only |
| 6 | Idempotency | Stage-keyed memoization | Filename overwrite only; lockfile |
| 7 | Failure mode | Stage-and-promote transactional | Allow partial writes; fail-loud no writes |
| 8 | Config | `vault-pipeline.toml` for glue, tool configs native | Single megaconfig; distributed (kit default) |
| 9 | LLM testing | VCR fixtures + live evals | Hand-written mocks; live with hash cache |
| 10 | Vault tests | Invariants + nightly AI eval | Invariants only; golden snapshot |
| 11 | Idempotency test | Full E2E with VCR | Component-only; manual smoke |
| 12 | Chaos tests | Mock unit + real scenario suite | Mock-only; property-fuzzed |
| 13 | Graph queries | Consolidated commit-context query | Independent per-agent; per-agent caching |
| 14 | Token budget | Per-agent budgets + summarize-then-hunk | No budget; hard-reject oversized |
| 15 | Vault reads | SQLite metadata index | Full folder read; vector store |
| 16 | Queue management | Bounded FIFO with overflow policy | Unbounded; bounded + parallel workers |

### Appendix A2 — Phase 1.5 review decisions (added after Phase 1 shipped)

A second gt-plan session ran after Phase 1 to plan the rest of the work. 16 additional decisions, organized by review category:

| # | Area | Decision | Rationale |
|---|---|---|---|
| 1 | Architecture | **Full Phase 1.5 scope** — port all 9 kit artifacts (3 CLAUDE.md, save-note, SessionEnd hook + settings, 4 templates, .gitignore), unified to read `vault-pipeline.toml`, plus `kp init --kit` flag | Stated success criterion explicitly needs SessionEnd capture. Pipeline + kit are complementary, not competing. |
| 2 | Architecture | **Per-type builders extracted to pure functions** in `src/pipeline/builders/{commit,component,...}.ts`. Curator orchestrates only. | Each builder testable in isolation. Avoids god-class growth as new note types land in Phases 2/3. |
| 3 | Architecture | **Direct Anthropic SDK calls** for all LLM agents — no Ruflo, no MCP layer in hot path | Ruflo's swarm/federation/self-learning features address a problem we don't have. Direct SDK = simpler tests, fewer layers to debug. Reversible — Ruflo can be added later as a layer above. |
| 4 | Architecture | **Trail.md per-commit** + two-layer role split documented in `vault/CLAUDE.md` and spec §5.5 | Vault git was previously underutilized. Trail surface makes the temporal layer visible at a discoverable path inside the project folder. |
| 5 | Code Quality | **Pragmatic schema versioning** — bump `kp_schema_version` only on breaking changes (removed/renamed fields, semantic shifts). Additive optional fields don't bump. | We're not shipping as a library. Full semver is overkill; one-document policy suffices. |
| 6 | Code Quality | **HOF runner + per-agent wrappers + tool_use** for all structured output | Centralizes retry/cost/memoization. Tool_use eliminates JSON-parse-failure mode at the API level. |
| 7 | Code Quality | **Organize by concern, not by phase** — `src/agents/`, `src/pipeline/`, etc. No `src/phase2/` directories. | Phase numbers are development-time, not runtime. Git history captures phase introduction. |
| 8 | Code Quality | **Aggressive layered retry + fail-loud after exhaustion** — 3 retries on transport/429/5xx, 1 schema-validation repair, 1 tool_use refusal retry, then fail-loud + dead-letter. `kp replay` is the escape hatch. | Memoization makes retry essentially free on success. Aligns with "documented = stable" from GitNexus decision. |
| 9 | Tests | **SDK-boundary mocking + JSON fixtures**, opt-in re-record via `pnpm record:fixtures` | Right boundary: tests our code, not the SDK. Fixtures diff readably in PRs. |
| 10 | Tests | **VCR determinism in tests + non-determinism in prod + prompt-versioned memo keys** | Tests stay byte-identical via VCR. Production accepts replay drift honestly. Prompt-version hash closes the staleness footgun. |
| 11 | Tests | **Notify-only AI eval** — deterministic gates (invariants, schema, idempotency) block; LLM-graded eval informs only | LLM-graded evals are noisy by nature. Using them as hard gates produces flaky failures. |
| 12 | Tests | **Composable scenario factories** in `tests/scenarios/` | Each test owns its setup. No shared opaque fixture coupling tests to fixture commit indices. |
| 13 | Performance | **Static GitNexus timeout + `kp status` observability** — default 30s, configurable. New `kp status` subcommand surfaces queue depth, recent failures, dead-letter contents. | Visibility is more valuable than auto-tuning. Tuning is a one-time activity per project. |
| 14 | Performance | **Per-agent model selection + cost telemetry** — Sonnet for reasoning/prose, Haiku for routine. No Opus. Defer Batch API to Phase 4. | Right starting point. Cost telemetry tells us if guesses are wrong; Batch API can layer in later. |
| 15 | Performance | **Truncation in Phase 2, full summarize-then-hunk in Phase 3** — pre-flight token estimate. If over budget in P2, drop `raw_diff_compressed`, keep structured fields, log warning. P3 implements partition-by-component. | Most commits never trigger this. Stitching is the hard part; do it right in P3, not rushed in P2. |
| 16 | Performance | **`Promise.allSettled` for Phase 3 parallelism** — partial memoization on failure | Failed agent doesn't waste successful agents' work. Better diagnostics. Cancellation via Promise.all would need real plumbing for marginal cost savings. |

### Mid-session refinements (locked separately during this session)

These came up during discussion before the second gt-plan and aren't numbered as gt-plan decisions, but are part of the locked design:

- **GitNexus is a hard blocking dependency from Phase 2 onward.** Pipeline waits for index-ready up to `gitnexus_index_ready_timeout_seconds`. On timeout: failure note, dead-letter on second timeout. No degraded fallback. Documentation = stable.
- **Component identity strategy** (resolves the open question from Phase 1): `slug = <impact-mapper-purpose-label>-<first_seen_sha[:7]>`. Impact Mapper sees existing slugs and outputs `existing_match` for continuity. `human_override_slug: true` flag locks slug forever when humans need to correct.
- **Two-layer role split** (formalized in §5.5): metadata index for queryable current state; vault git history for temporal narrative; Trail.md as the discoverable surface.
- **Pipeline ↔ kit boundary** (formalized in §5.5): folder ownership table separates Curator-owned folders from save-note-owned folders. Both writers respect the boundary; "single writer" rule (#1A) means single writer *per folder*.

---

## Appendix B — Glossary

- **Blast radius** — set of code symbols transitively affected by a commit, per GitNexus's `detect_changes`.
- **Memoization key** — `<sha>:<stage>` composite key for skipping completed stages on replay.
- **Promote** — atomic move from staging directory into vault paths, signaling pipeline success.
- **Stage-and-promote** — transactional write pattern: stage all outputs in tmp, promote on full success, discard on any failure.
- **VCR fixture** — recorded LLM response replayed deterministically in tests.
- **Vault invariant** — structural property that must hold of the vault at all times (e.g. every wikilink resolves).
