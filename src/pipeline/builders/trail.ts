/**
 * Trail-note builder.
 *
 * Reads the vault's own git history to construct a per-project Trail note.
 * Per architecture decision #4A, this is the surface that exposes vault-git
 * as a queryable narrative layer.
 *
 * The Trail looks back over a window (default 30 days) and lists every
 * pipeline-generated vault commit (those with `kp:` prefix), paired with
 * the code SHA they document and the vault files they touched.
 *
 * Output is deterministic: same inputs → byte-identical output. The
 * builder is a pure function; it only reads from `git log` and produces
 * a `TrailNote`. Curator handles staging + promote.
 */

import { spawnSync } from "node:child_process";

import type { TrailEntry, TrailNote } from "../../models/trail.js";

interface RawCommit {
  vault_sha: string;
  iso_date: string;
  subject: string;
}

/**
 * Run `git log` in the vault root with our format string.
 * Returns the raw output. Empty string on any error.
 */
function gitLogVault(vaultRoot: string, since: string): string {
  // %H<TAB>%aI<TAB>%s — full SHA, author date ISO, subject line
  const result = spawnSync(
    "git",
    ["log", `--since=${since}`, "--pretty=format:%H\t%aI\t%s"],
    { cwd: vaultRoot, encoding: "utf-8", timeout: 15_000 },
  );
  if (result.status !== 0) return "";
  return result.stdout ?? "";
}

/** Files changed by a single vault commit. */
function gitFilesForCommit(vaultRoot: string, sha: string): string[] {
  const result = spawnSync(
    "git",
    ["show", "--name-only", "--pretty=format:", sha],
    { cwd: vaultRoot, encoding: "utf-8", timeout: 15_000 },
  );
  if (result.status !== 0) return [];
  return (result.stdout ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** Parse `kp: <sha7> <subject>` commit messages into structured form.
 *  Skips trail-update meta-commits to keep the temporal narrative clean. */
function parseKpSubject(subject: string): { codeShortSha: string; subject: string } | null {
  // The vault auto-commit message is `kp: <sha7> <subject>` (see git-auto-commit.ts).
  const match = /^kp:\s+([0-9a-f]{4,40})\s+(.*)$/.exec(subject);
  if (!match) return null;
  const subj = match[2] ?? "";
  // Trail-update meta-commits document the trail itself; including them in
  // the trail would create self-referential noise.
  if (subj.startsWith("trail update for ")) return null;
  return { codeShortSha: match[1] ?? "", subject: subj };
}

export interface TrailBuilderInputs {
  vaultRoot: string;
  /** Project folder relative to vault root, e.g. "01 Projects/MyProject". */
  projectFolder: string;
  projectName: string;
  /** Triggering code commit's full SHA (drives `created`/`updated` for idempotency). */
  triggeringCodeSha: string;
  /** Triggering code commit's authored timestamp (ISO). */
  triggeringTimestampIso: string;
  /** Look-back window for `git log --since=<window>`. Default "30 days ago". */
  window?: string;
  /** Window label rendered into the note (e.g. "30d"). */
  windowLabel?: string;
}

/**
 * Build a TrailNote from the vault's recent git history.
 *
 * Returns the note. Pure of side effects beyond the read-only `git log` calls.
 */
export function buildTrailNote(inputs: TrailBuilderInputs): TrailNote {
  const window = inputs.window ?? "30 days ago";
  const windowLabel = inputs.windowLabel ?? "30d";

  // Use the triggering commit's authored timestamp for created/updated so
  // the rendered Trail.md is byte-identical on idempotent re-runs.
  const ts = (() => {
    const parsed = new Date(inputs.triggeringTimestampIso);
    return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
  })();

  const rawLog = gitLogVault(inputs.vaultRoot, window);
  const rawCommits: RawCommit[] = rawLog
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      const [vault_sha, iso_date, ...subjectParts] = line.split("\t");
      return {
        vault_sha: vault_sha ?? "",
        iso_date: iso_date ?? "",
        subject: subjectParts.join("\t"),
      };
    });

  const entries: TrailEntry[] = [];
  for (const c of rawCommits) {
    const parsed = parseKpSubject(c.subject);
    if (!parsed) continue; // Skip non-pipeline commits (manual edits, initial commits, etc.).
    const filesChanged = gitFilesForCommit(inputs.vaultRoot, c.vault_sha);
    // Filter to only project-folder-relevant changes for cleaner display.
    const projectFiles = filesChanged.filter((f) => f.startsWith(inputs.projectFolder + "/"));
    // Strip the project prefix for compactness in the rendered output.
    const compactFiles = projectFiles.map((f) =>
      f.startsWith(inputs.projectFolder + "/")
        ? f.slice(inputs.projectFolder.length + 1)
        : f,
    );

    // Find the corresponding Commit note's wikilink target.
    // Filename pattern in builders/commit.ts: `Commits/<YYYY-MM-DD>-<sha7>.md`
    const datePrefix = c.iso_date.slice(0, 10);
    const commitNoteLink = `Commits/${datePrefix}-${parsed.codeShortSha.slice(0, 7)}`;

    entries.push({
      vault_sha_short: c.vault_sha.slice(0, 7),
      code_sha_short: parsed.codeShortSha.slice(0, 7),
      subject: parsed.subject,
      date_iso: datePrefix,
      commit_note_link: commitNoteLink,
      vault_files_changed: compactFiles,
    });
  }

  return {
    frontmatter: {
      kp_version: 1,
      kp_type: "trail",
      kp_schema_version: 1,
      project: inputs.projectName,
      created: ts,
      updated: ts,
      generated_by: "knowledge-pipeline",
      generated_for_sha: inputs.triggeringCodeSha,
      tags: ["kp", "trail"],
    },
    project_name: inputs.projectName,
    window: windowLabel,
    entry_count: entries.length,
    entries,
  };
}
