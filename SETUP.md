# Setup — for both humans and AI agents

This document is written so that a Claude agent reading it can install and connect everything together. If you're a human, you can also follow it — the steps are the same. If you're an AI agent operating in a developer's project, this is your end-to-end runbook.

## Prerequisites

The agent should verify these before starting:

```bash
node --version    # >= 20.x
pnpm --version    # any 8.x or later
git --version     # any 2.x or later
```

If `pnpm` isn't installed: `npm install -g pnpm`.

## Step 1 — Install the knowledge-pipeline package

Install from the public GitHub repo. **The install path matters** — Steps 4 and 7 reference files inside it.

**Option A: clone from GitHub (recommended)**
```bash
git clone https://github.com/aramfaghfouri/knowledge-pipeline ~/.local/lib/knowledge-pipeline
cd ~/.local/lib/knowledge-pipeline
pnpm install
pnpm link --global              # exposes the `kp` command on $PATH
```

**Option B: from a release tarball**
```bash
mkdir -p ~/.local/lib/knowledge-pipeline
tar -xzf knowledge-pipeline-<version>.tar.gz -C ~/.local/lib/knowledge-pipeline --strip-components=1
cd ~/.local/lib/knowledge-pipeline
pnpm install
pnpm link --global
```

Either way, **remember the install path** — `~/.local/lib/knowledge-pipeline/` is referenced by name in Steps 4 and 7. If you install elsewhere, substitute that path.

The `kp` command is a thin Node.js wrapper that delegates to `tsx` against the TypeScript source. **No `pnpm build` step is required** — the source you read in `src/` is the source that runs.

Verify:
```bash
kp --version       # should print 0.1.0
kp --help          # should list subcommands
```

If `kp` is "command not found":
- Check `pnpm bin --global` is on your `$PATH` (e.g. `~/Library/pnpm` on macOS, `~/.local/share/pnpm` on Linux). Add it to your shell rc if not.
- Check `~/.local/lib/knowledge-pipeline/node_modules/.bin/tsx` exists. If not, re-run `pnpm install`.

If `pnpm install` succeeds but `kp doctor` later reports `✗ better-sqlite3: native binding failed to load`:
- pnpm 9+ skips postinstall scripts by default. The `package.json` in this repo uses `pnpm.onlyBuiltDependencies` to allowlist `better-sqlite3` so this should Just Work, but if it doesn't:
- Run `pnpm rebuild better-sqlite3` from the install dir
- If that fails with "no packages awaiting approval", run `rm -rf node_modules pnpm-lock.yaml && pnpm install`
- If you don't have a C++ toolchain, install Xcode CLI tools (`xcode-select --install`) on macOS or `build-essential` on Linux

## Step 2 — Initialize a code repo for documentation

In the agent's target code repository:

```bash
cd /path/to/your/code-repo
kp init                       # writes vault-pipeline.toml
kp init --kit                 # installs CLAUDE.md (repo + vault), .claude/settings.local.json, vault templates
```

After this, the repo has:
- `vault-pipeline.toml` — the single source of truth for pipeline config
- `CLAUDE.md` — per-project rules for AI agents working in this repo
- `.claude/settings.local.json` — SessionEnd hook config (this is the Claude Code hook, NOT the git post-commit hook — that comes in Step 7)

The vault (separate repo) gets:
- `CLAUDE.md` — vault-side rules with two-layer role-split documented inline
- `.gitignore` — ignores `.kp/` (SQLite + telemetry)
- `90 Templates/{research,decision,snippet,session-summary}.md`

## Step 3 — Edit `vault-pipeline.toml`

The agent must verify these fields are correct:

```toml
[project]
name = "MyProject"           # human-readable name
slug = "myproject"           # used in filenames

[vault]
path = "/abs/path/to/vault"  # MUST be an absolute path
project_folder = "01 Projects/MyProject"
```

Anything else can stay at defaults until later.

## Step 3.5 — Make the vault a git repo

The pipeline auto-commits to the vault after every note write — that's how the **Trail.md** narrative is derived (it reads the vault's `git log`) and how `kp replay` produces a byte-identical history. If the vault directory isn't a git repo, the pipeline silently skips its commit step and you lose the trail.

```bash
cd /abs/path/to/vault
git init -q
git config user.email "kp@local"
git config user.name "knowledge-pipeline"

# Commit the kit scaffolding from Step 2 so the first kp run starts from a clean baseline.
git add .
git commit -q -m "vault: initial kit scaffolding"
```

If the vault is already a git repo (e.g., you sync it via Obsidian Git or a GitHub remote), you don't need to do anything — the pipeline will just add commits to the existing history.

## Step 4 — Decide on Phase 2 configuration

There are two modes:

**Mode A: Phase 1.5 only (no LLM enrichment).** Fastest to get running. The pipeline produces basic Commit notes with full git metadata + Trail.md. No Anthropic API needed. Skip to Step 6.

**Mode B: Phase 2 (LLM enrichment).** Adds narrative bodies, blast radius, components, and decision detection. Requires an Anthropic API key.

For Mode B, copy `.env.example` from the install location into the **code repo** (not the install dir — `loadEnv` walks up from the code repo's cwd at runtime):

```bash
cd /path/to/your/code-repo
cp ~/.local/lib/knowledge-pipeline/.env.example .env
# Edit .env to add your real ANTHROPIC_API_KEY
```

The `.env` and `.env.local` patterns are already in `.gitignore` for the install dir, but the code repo's `.gitignore` is the user's responsibility — verify `.env` is ignored before committing.

## Step 5 — Verify GitNexus configuration (Phase 2 only)

GitNexus is the code-knowledge graph that produces `CommitContext` for the LLM agents.

**`kp init` already wrote `endpoint = "stub"` as the default — you don't need to change anything.** Verify it's there:

```bash
grep -A 3 '\[gitnexus\]' vault-pipeline.toml
# Expected:
# [gitnexus]
# endpoint = "stub"
# index_ready_timeout_seconds = 30
```

In stub mode, GitNexus integration is exercised end-to-end without a real graph backend. This is the supported production path until the real GitNexus MCP adapter ships (a post-MVP item — see HANDOFF.md). When that lands, change `endpoint` to the MCP server URL.

## Step 6 — Verify with `kp doctor`

```bash
cd /path/to/your/code-repo
kp doctor
```

The doctor checks every blocking precondition and **exits non-zero with a "Doctor found N blocking problems" summary** if anything's wrong. Only when you see this line at the end is the pipeline safe to use:

```
✓ Doctor reports clean. Pipeline is ready.
```

Expected output for a Phase 2 setup with `.env` in place AND `vault-pipeline.toml` fully edited:

```
Config:
  ✓ vault-pipeline.toml found
  Project: MyProject (myproject)
  Vault root: /abs/path/to/vault
  Project folder: /abs/path/to/vault/01 Projects/MyProject
  ✓ vault root exists

Dependencies:
  ⚠ rtk: not on PATH (fallback to plain git)

Queue:
  Depth: 0 / 20

Phase 2 (LLM enrichment):
  ✓ Phase 2 enabled (gitnexus.endpoint = "stub").
  GitNexus endpoint: stub
  GitNexus timeout: 30s
  ✓ [agents.impact_mapper] configured
  ✓ [agents.change_narrator] configured
  ✓ [agents.decision_archaeologist] configured

✓ Doctor reports clean. Pipeline is ready.
```

If doctor reports problems, **fix them before continuing.** Common issues:
- `still hold the placeholder values from \`kp init\` (they contain "CHANGEME")` — you ran `kp init` but didn't edit `vault-pipeline.toml`. Open the file and replace every `CHANGEME` value.
- `vault root does not exist` — the path in `[vault].path` doesn't exist on disk. `mkdir -p` it, or fix the path.
- `Phase 2 disabled: ANTHROPIC_API_KEY env var not set` — `.env` isn't being loaded. Check it's in the code repo root or any parent of cwd.

`kp run-once`, `kp drain`, and `kp daemon` all run the same preconditions and refuse to start if doctor would have failed. They print the same kind of diagnostic and exit cleanly — no stack traces, no `ENOENT` crashes.

## Step 7 — Install the post-commit hook

```bash
cd /path/to/your/code-repo
cp ~/.local/lib/knowledge-pipeline/hooks/post-commit .git/hooks/post-commit
chmod +x .git/hooks/post-commit
```

The hook runs `kp enqueue <sha>` after every commit. To process the queue, the agent picks ONE of these:

**Option A: `kp drain` from cron / manually.** Simplest. Run periodically:

```bash
* * * * * cd /path/to/your/code-repo && kp drain
```

**Option B: `kp daemon` running continuously.** Set-and-forget. Runs in the foreground or under a process manager:

```bash
kp daemon                    # default: poll every 5s
kp daemon --interval 30      # poll every 30s
kp daemon --no-phase2        # force Phase 1.5 path even if API key is set
```

The daemon handles SIGINT/SIGTERM cleanly: it finishes any in-flight work and exits. Run it under `systemd`, `tmux`, or a process manager of your choice. For dev, `kp daemon` in a separate terminal is often the easiest path.

## Step 8 — First commit + first run

```bash
# In the code repo:
git commit --allow-empty -m "test pipeline"

# Process the queued SHA:
kp drain
```

Expected: the agent sees a Commit note land in `<vault>/01 Projects/MyProject/Commits/`. If Phase 2 is enabled, the note has a narrative body, blast-radius score, and possibly a Component note in `Architecture/Components/`.

## Step 9 — Verify cost telemetry (Phase 2 only)

```bash
kp status
```

Expected output:

```
Knowledge Pipeline status
=========================
Queue depth: 0
Last successful Commit note: 01 Projects/MyProject/Commits/2026-05-04-abc1234.md
Recent call success rate (last 30): 100.0%

Recent failures:
  (none)

Cost (last 7 days):
  total: $0.0034 over 3 calls (0 failures)
  by agent:
    impact_mapper                         $0.0019  (1 calls, 850+180 tok)
    change_narrator                       $0.0011  (1 calls, 720+220 tok)
    decision_archaeologist_detect         $0.0004  (1 calls, 320+60 tok)
  by model:
    claude-sonnet-4-6             $0.0030  (2 calls)
    claude-haiku-4-5              $0.0004  (1 calls)
```

If `kp status` shows zero calls but `kp drain` reported `impact_mapper: ok`, telemetry isn't writing to disk — that's a bug. Check `<vault>/.kp/telemetry.jsonl` exists and is appendable.

## Step 10 — Verify idempotency

```bash
# Re-run an already-processed commit. Output should be byte-identical.
kp replay <sha>
```

If the vault changes between runs, idempotency is broken — that's a regression. File a bug report including the SHA and the diff.

## Step 11 — (Optional) Set up vault evals

Decision #11A locked an **AI eval cron** that's notify-only: a fresh Sonnet session reads only the project folder and answers fixed questions about it. The grader-LLM scores answers; failures land in `00 Inbox/Eval Reports/<date>.md` for human review.

This is the most direct test of the success criterion ("a fresh AI agent given only the project folder can resume work without access to the code"). It's optional — set it up when you want continuous validation that your vault is self-sufficient.

Create the questions file at `<vault>/.kp/<project-slug>-eval-questions.json`:

```json
{
  "project": "MyProject",
  "questions": [
    {
      "id": "q1",
      "question": "What's the authentication mechanism the project uses?",
      "expected_answer": "PASETO tokens with the cryptography library.",
      "tags": ["auth"]
    },
    {
      "id": "q2",
      "question": "What was the last major architectural decision and why?",
      "expected_answer": "Replaced JWT with PASETO due to JWT's spec footguns. See decision 0002.",
      "tags": ["decisions"]
    }
  ]
}
```

Verify questions load + run the eval:

```bash
kp eval                          # runs answerer + grader against vault snapshot
kp eval --snapshot-only          # prints the project-folder snapshot the eval would receive
                                 # (useful for confirming the fresh-context boundary)
kp eval --json                   # also emit JSON to stdout
```

The eval runs every question through two passes: a **fresh-context answerer** that sees only the project folder snapshot (NOT the expected answer, NOT `.kp/`, NOT the code repo), and a **grader** that compares the answerer's output to `expected_answer` and assigns a 0..1 score. Failures (score < 0.7) appear in `00 Inbox/Eval Reports/<date>-<project-slug>.md`.

Exit code is non-zero when any question fails the threshold, so cron jobs can detect regressions:

```bash
0 2 * * * cd /path/to/code-repo && kp eval || mail -s "Vault eval failures" you@example.com
```

## Common failure modes and what to do

**`vault-pipeline.toml not found in current dir or any parent`**
You're running `kp` from a directory that doesn't have a `vault-pipeline.toml` yet. Two cases:
- You haven't run Step 2 (`kp init`) in this repo — do that first.
- You ran `kp init` in a different directory. Each code repo gets its own `vault-pipeline.toml`. The pipeline walks UP from cwd looking for one, so a config in a parent dir would also work — but if you have multiple repos, give each its own config rather than relying on inheritance.

**`Phase 2 disabled: ANTHROPIC_API_KEY env var not set`**
`.env` isn't being loaded. Either: (a) the file isn't in the repo root, (b) it's named `.env.local` instead of `.env`, or (c) the var name has a typo.

**`Phase 2 disabled: gitnexus.endpoint = "<X>" is not yet supported`**
Real GitNexus integration isn't shipped yet. Set `endpoint = "stub"` in `vault-pipeline.toml`.

**`auth (401)` errors in `kp drain`**
The `ANTHROPIC_API_KEY` is invalid or revoked. Check by hitting the API directly: `curl https://api.anthropic.com/v1/messages -H "x-api-key: $ANTHROPIC_API_KEY" ...`.

**`tool_refusal` errors**
The model declined to call the structured-output tool twice in a row. This is rare and usually means a prompt regression. Check `~/.local/lib/knowledge-pipeline/src/agents/prompts/<agent>.md` (or the equivalent path in your install) for recent edits. The chaos suite (`tests/runner.test.ts`) covers this case.

**Stage `truncation: applied: diff-too-large`**
The commit's `raw_diff_compressed` exceeded the agent's token budget. The pipeline dropped the diff and continued; the Commit note will have a `⚠️ Truncated` warning. This is the bridge behavior — for very large commits where the structured payload alone exceeds `budgets.impact_mapper_partition_target` symbols (default 50), the worker uses summarize-then-hunk instead, partitioning the symbols across N Mapper calls and merging the outputs. Both paths preserve all symbols; only the raw diff is dropped under truncation.

## Where to read next

| Question | Document |
|---|---|
| What's the architecture? | `docs/knowledge-pipeline-design.md` |
| What's the project status? | `HANDOFF.md` |
| How do I extend the pipeline? | `CONTRIBUTING.md` |
| What changed in this version? | `CHANGELOG.md` |
| How does the CLI work? | `kp --help`, `kp <subcommand> --help` |

## Bootstrap principle

This document is structured so an AI agent can mechanically follow it. Every step has:
- Explicit commands (no "configure as appropriate")
- Expected output (so the agent can verify)
- Failure-mode mapping (so the agent can diagnose)

When extending this document, preserve that structure. When adding a new feature to the pipeline, add a corresponding section here that lets a fresh agent activate the feature without reading source code.
