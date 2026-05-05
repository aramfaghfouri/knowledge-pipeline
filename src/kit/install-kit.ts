/**
 * `kp init --kit` — install the kit content files.
 *
 * Closes the kit-integration gap from the original kit
 * (claude_obsidian_graphify_kit). Copies CLAUDE.md files, templates,
 * .gitignore, and SessionEnd hook config into the right places, with
 * placeholders substituted from `vault-pipeline.toml`.
 *
 * Locations:
 *   - $HOME/.claude/CLAUDE.md                         ← global rules
 *   - <repo>/CLAUDE.md                                ← per-project rules
 *   - <repo>/.claude/settings.local.json              ← SessionEnd hook
 *   - <vault>/CLAUDE.md                               ← vault rules + role split
 *   - <vault>/.gitignore                              ← if absent
 *   - <vault>/90 Templates/{research,decision,snippet,session-summary}.md
 *
 * Idempotent: existing files are left alone unless `--force` is passed
 * (we surface the conflict and skip rather than overwriting user edits).
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { Config } from "../config.js";

export interface InstallKitOptions {
  /** Path to the code repo root. Defaults to cwd. */
  repoPath?: string;
  /** Where the home rules go. Defaults to $HOME. Override mostly for tests. */
  homeDir?: string;
  /** Replace existing files instead of skipping them. */
  force?: boolean;
  /** Skip the global $HOME write (useful for tests or CI). */
  skipHome?: boolean;
}

export interface InstallKitResult {
  installed: string[];
  skipped: { path: string; reason: string }[];
}

/** Locate the bundled kit content directory (handles tsx and dist layouts). */
function locateKitDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // tsx-from-source: src/kit/install-kit.ts → ../../kit
  // dist: dist/kit/install-kit.js → ../../kit
  const candidates = [
    path.resolve(here, "..", "..", "kit"),
    path.resolve(here, "..", "kit"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error(
    `Bundled kit/ directory not found. Looked in:\n  ${candidates.join("\n  ")}\n` +
      `Reinstall the package or run from a checkout that includes kit/.`,
  );
}

/** Substitute placeholders in template content. */
function substitute(content: string, config: Config): string {
  return content
    .replaceAll("__PROJECT_NAME__", config.project.name)
    .replaceAll("__project-name-slug__", config.project.slug)
    .replaceAll("__INSTALL_COMMAND__", "(set me)")
    .replaceAll("__DEV_COMMAND__", "(set me)")
    .replaceAll("__TEST_COMMAND__", "(set me)")
    .replaceAll("__LINT_COMMAND__", "(set me)");
}

interface CopyOp {
  src: string;
  dest: string;
  /** Run the file content through placeholder substitution. */
  template?: boolean;
}

function performCopy(
  ops: CopyOp[],
  config: Config,
  force: boolean,
): InstallKitResult {
  const installed: string[] = [];
  const skipped: { path: string; reason: string }[] = [];

  for (const op of ops) {
    if (existsSync(op.dest) && !force) {
      skipped.push({ path: op.dest, reason: "already exists (use --force to overwrite)" });
      continue;
    }
    mkdirSync(path.dirname(op.dest), { recursive: true });
    if (op.template) {
      const raw = readFileSync(op.src, "utf-8");
      writeFileSync(op.dest, substitute(raw, config), { encoding: "utf-8" });
    } else {
      copyFileSync(op.src, op.dest);
    }
    installed.push(op.dest);
  }
  return { installed, skipped };
}

export function installKit(config: Config, options: InstallKitOptions = {}): InstallKitResult {
  const kitDir = locateKitDir();
  const repo = options.repoPath ?? process.cwd();
  const home = options.homeDir ?? os.homedir();
  const vault = config.vault.path;

  const ops: CopyOp[] = [
    // Repo-side
    {
      src: path.join(kitDir, "repo", "CLAUDE.md.template"),
      dest: path.join(repo, "CLAUDE.md"),
      template: true,
    },
    {
      src: path.join(kitDir, "repo", ".claude", "settings.local.json.template"),
      dest: path.join(repo, ".claude", "settings.local.json"),
      template: false,
    },
    // Vault-side
    {
      src: path.join(kitDir, "vault", "CLAUDE.md.template"),
      dest: path.join(vault, "CLAUDE.md"),
      template: true,
    },
    {
      src: path.join(kitDir, "vault", ".gitignore"),
      dest: path.join(vault, ".gitignore"),
      template: false,
    },
    {
      src: path.join(kitDir, "vault", "90 Templates", "research-note.md"),
      dest: path.join(vault, "90 Templates", "research-note.md"),
      template: true,
    },
    {
      src: path.join(kitDir, "vault", "90 Templates", "decision-note.md"),
      dest: path.join(vault, "90 Templates", "decision-note.md"),
      template: true,
    },
    {
      src: path.join(kitDir, "vault", "90 Templates", "snippet-note.md"),
      dest: path.join(vault, "90 Templates", "snippet-note.md"),
      template: true,
    },
    {
      src: path.join(kitDir, "vault", "90 Templates", "session-summary.md"),
      dest: path.join(vault, "90 Templates", "session-summary.md"),
      template: true,
    },
  ];

  // Optional: install global Claude Code rules under $HOME/.claude.
  if (!options.skipHome) {
    ops.unshift({
      src: path.join(kitDir, "home", ".claude", "CLAUDE.md"),
      dest: path.join(home, ".claude", "CLAUDE.md"),
      template: false,
    });
  }

  return performCopy(ops, config, options.force ?? false);
}
