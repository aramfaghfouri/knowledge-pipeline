# Publishing checklist — for the AI agent doing the GitHub publish

This document tells you (the agent receiving this zip) exactly what to do to publish this repo on GitHub. The package is functionally complete (183/183 tests, type-check clean, install verified end-to-end on macOS Intel) — what remains is the publishing mechanics.

## Context you need

- **Package**: `knowledge-pipeline`, version `0.1.0`, MIT licensed
- **Author**: Aram Faghfouri
- **Target repo**: `https://github.com/aramfaghfouri/knowledge-pipeline` (already referenced throughout `package.json`, README, SETUP.md)
- **What ships**: TypeScript source (`src/`), bin entry (`bin/kp.mjs`), kit content (`kit/`), git hook (`hooks/post-commit`), prompt templates (`src/agents/prompts/*.md`), example config, full test suite (`tests/`)
- **What does NOT ship**: `node_modules/` (gitignored), `dist/` (gitignored — there's no build step, source runs directly via `tsx`), `.env` files, telemetry

## Pre-publish verification (run these first)

```bash
unzip knowledge-pipeline-publish.zip
cd knowledge-pipeline
pnpm install                    # should build better-sqlite3 cleanly via onlyBuiltDependencies
pnpm typecheck                  # must be clean
pnpm test                       # must report 183/183 (or higher) passing
./bin/kp.mjs --version          # must print 0.1.0
./bin/kp.mjs --help             # must list subcommands
```

If any of these fail, **stop and report the failure** — don't push broken code to a public repo.

## Step 1 — initialize the git repo

```bash
cd knowledge-pipeline
git init -b main
git add -A
git status                      # sanity-check what's staged
git commit -m "Initial public release (v0.1.0)"
```

Verify these are NOT tracked:
- `node_modules/`
- `dist/`
- `.env`, `.env.local`
- `*.log`
- `.kp/`

If any of those show up, the gitignore is wrong — investigate before pushing.

## Step 2 — verify the GitHub username matches

The current `package.json` and README reference `aramfaghfouri` as the GitHub username. If that's wrong, search-and-replace **before pushing**:

```bash
grep -rn "aramfaghfouri" --include="*.json" --include="*.md" --include="*.yml"
```

Replace if needed:

```bash
# macOS sed:
find . -type f \( -name "*.json" -o -name "*.md" -o -name "*.yml" \) \
  -exec sed -i '' 's/aramfaghfouri/<correct-username>/g' {} +
# Linux sed: use sed -i without the empty argument
```

## Step 3 — create the GitHub repo

Use `gh` CLI (preferred) or the GitHub web UI.

**With `gh`:**

```bash
gh repo create knowledge-pipeline \
  --public \
  --description "Commit-driven multi-agent pipeline that maintains an Obsidian vault as a project knowledge base." \
  --homepage "https://github.com/aramfaghfouri/knowledge-pipeline" \
  --source=. \
  --remote=origin \
  --push
```

This creates the repo, sets the remote, and pushes `main` in one shot.

**Without `gh`:** create the repo via the web UI, then:

```bash
git remote add origin https://github.com/aramfaghfouri/knowledge-pipeline.git
git push -u origin main
```

## Step 4 — verify CI runs

Visit `https://github.com/aramfaghfouri/knowledge-pipeline/actions`. The CI workflow should be running on the initial push. Wait for it. If it fails, **read the failure** — most likely cause is a platform-specific test (the test suite was developed on Linux but should pass on macOS-latest too).

If CI fails, post the failure logs in a follow-up message rather than fixing speculatively.

## Step 5 — tag and release v0.1.0

Once CI is green:

```bash
git tag -a v0.1.0 -m "Initial public release"
git push origin v0.1.0
```

Then create a GitHub Release:

```bash
gh release create v0.1.0 \
  --title "v0.1.0 — Initial release" \
  --notes-from-tag
```

Or via web UI: Releases → Draft new release → Tag `v0.1.0` → "Generate release notes."

Optional: attach a tarball for users who want to download without cloning:

```bash
git archive --format=tar.gz --prefix=knowledge-pipeline-0.1.0/ v0.1.0 > knowledge-pipeline-0.1.0.tar.gz
gh release upload v0.1.0 knowledge-pipeline-0.1.0.tar.gz
```

## Step 6 — set up repo metadata via GitHub web UI

Things `gh` can't easily do:

1. **Topics** — go to repo home page → ⚙️ next to "About" → add: `obsidian`, `knowledge-management`, `git`, `ai`, `claude`, `documentation`, `typescript`, `cli`. These help the repo show up in GitHub's discovery feeds.
2. **Description** — should already be set from `gh repo create`, but verify it matches `package.json#description`.
3. **Homepage URL** — point at the README anchor: `https://github.com/aramfaghfouri/knowledge-pipeline#readme`
4. **Branch protection on `main`** — Settings → Branches → Add rule for `main`:
   - Require pull request reviews (1 reviewer)
   - Require status checks to pass: select the CI job
   - This is optional for a solo project but recommended.

## Step 7 — update README's CI badge URL

The README has:
```markdown
[![CI](https://github.com/aramfaghfouri/knowledge-pipeline/actions/workflows/ci.yml/badge.svg)](...)
```

Once CI has run at least once, this badge becomes live. Verify it renders on the GitHub repo page.

## Things to NOT do

- **Do not run `npm publish`** unless explicitly asked. The package isn't on npm yet, and publishing is a one-way action — the package name gets reserved permanently. The `package.json` is publish-ready, but actually publishing to npm is a separate decision.
- **Do not delete `HANDOFF.md`**. It's internal project notes; useful for future contributors and AI agents picking up the project. Stays in the repo.
- **Do not add `dist/` to git**. The package runs TypeScript directly via `tsx`. There's deliberately no compiled output.
- **Do not commit `.env*` files** — even if they're in gitignore, double-check `git status` before each push.
- **Do not run `pnpm record:fixtures`** — it requires `ANTHROPIC_API_KEY` and the recording machinery isn't part of the public release.

## After publishing — followup tasks (optional, ask the user)

These can wait, but you might mention them:

1. **Set up Renovate or Dependabot** for dependency updates. Add `.github/dependabot.yml`:
   ```yaml
   version: 2
   updates:
     - package-ecosystem: "npm"
       directory: "/"
       schedule:
         interval: "weekly"
   ```

2. **Add screenshots/casts** to README. The current README references "example output" but a real screenshot of an Obsidian vault populated by the pipeline would convert more skeptics. Suggest the user record an `asciinema` cast of the install + first commit.

3. **Decide on npm publish**. If the user wants `npm install -g knowledge-pipeline` to work, that's a separate decision. Recommend: wait until v0.2.0 with a few external users' feedback before claiming the npm name.

4. **Document GitNexus/MCP integration** when it ships. Currently the repo references "Real GitNexus MCP adapter — needs the actual GitNexus service" as a known stub. When that's ready, update README's Status section.

## What success looks like

After Step 5, the user should be able to run:

```bash
git clone https://github.com/aramfaghfouri/knowledge-pipeline ~/.local/lib/knowledge-pipeline
cd ~/.local/lib/knowledge-pipeline
pnpm install
pnpm link --global
kp --version              # 0.1.0
```

…and follow `SETUP.md` from there to a working pipeline. That's the bootstrap principle — an agent or human reading the docs can install everything without rewriting any code.

---

**If anything in this doc is unclear or contradicts what you find in the repo, ask the user before improvising.** The four bugs that surfaced during the dogfooding session were all "claude assumed something was working" issues; better to ask than to ship another one.
