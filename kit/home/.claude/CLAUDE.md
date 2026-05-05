# Global Claude Code rules

These are personal preferences that apply to every project Claude Code touches on this machine.

## Always

- Prefer explicit over clever.
- Push back honestly when an approach feels wrong.
- Think before writing code; show the plan when stakes are non-trivial.
- Keep responses focused. Don't over-explain known concepts.

## Knowledge pipeline integration

If the project you're working in has a `vault-pipeline.toml` at its root, the **knowledge pipeline** is active:

- The pipeline auto-documents every code commit into a separate Obsidian vault. It owns these vault folders: `Commits/`, `Architecture/`, `Decisions/` (auto-generated ADRs), `Risks/`, `Dependencies/`, plus the project's `Trail.md`.
- During a session, when you produce durable knowledge that doesn't belong in code, save it to the vault using `kp save-note`:
  - Research → `kp save-note --type research --title "..." --stdin-body`
  - Manually-authored decisions → `kp save-note --type decision --title "..." --stdin-body` (goes to `Decisions/Manual/`, not collide with auto-generated ADRs)
  - Code snippets → `kp save-note --type snippet --title "..." --stdin-body`
  - Meeting notes → `kp save-note --type meeting --title "..." --stdin-body`
  - Writing drafts → `kp save-note --type writing --title "..." --stdin-body` (goes to `05 Writing/Drafts/`)
- Don't manually create files inside Curator-owned folders. Edits there get overwritten.
- When in doubt about vault structure, read the project's `vault/CLAUDE.md`.
