/**
 * Trail note schema.
 *
 * Per architecture decision #4A, the vault-git history is a parallel
 * narrative layer to the metadata index. The Trail note is a per-project
 * derived view of recent vault-git activity, regenerated on every commit.
 *
 * Lives at `01 Projects/<P>/Trail.md` so it's inside the project folder
 * — the success criterion is "AI agent given only the project folder
 * can resume the project," and the trail has to be inside that folder
 * to be discoverable.
 *
 * Pure derived state. Safe to delete; Curator regenerates on next commit.
 */

import { z } from "zod";

import { CommonFrontmatterSchema } from "./base.js";

/** A single vault-git commit summarized for the trail. */
export const TrailEntrySchema = z
  .object({
    /** Vault-side commit SHA (the `kp:` commit). */
    vault_sha_short: z.string(),
    /** Code-side commit SHA referenced by this vault commit (parsed from `kp: <sha7> ...`). */
    code_sha_short: z.string(),
    /** Code commit subject (parsed from the vault commit message). */
    subject: z.string(),
    /** ISO date for grouping in the rendered trail. */
    date_iso: z.string(),
    /** Wikilink target to the Commit note (project-folder-relative). */
    commit_note_link: z.string(),
    /** Files changed inside the vault by this commit. */
    vault_files_changed: z.array(z.string()).default([]),
  })
  .strict();
export type TrailEntry = z.infer<typeof TrailEntrySchema>;

export const TrailNoteSchema = z
  .object({
    frontmatter: CommonFrontmatterSchema,
    project_name: z.string(),
    /** How far back the trail looks (e.g. "30d"). Echoed into the rendered note. */
    window: z.string().default("30d"),
    /** Number of vault commits in the window. */
    entry_count: z.number().int().default(0),
    /** Vault commits in the window, newest first. */
    entries: z.array(TrailEntrySchema).default([]),
  })
  .strict();
export type TrailNote = z.infer<typeof TrailNoteSchema>;

/** Project-folder-relative path. */
export function trailNoteRelativePath(_note: TrailNote): string {
  return "Trail.md";
}
