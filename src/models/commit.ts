/**
 * Commit note schema.
 *
 * One per commit. Filename keyed by SHA — overwrite-safe (idempotency #6A).
 * Phase 1 fills the metadata-derived fields from `git log`. The LLM-derived
 * fields (headline, narrative, impact summary, decisions, risks) are
 * optional in Phase 1 so the same schema serves Phases 2 and 3 without
 * a migration.
 */

import { z } from "zod";

import { CommonFrontmatterSchema } from "./base.js";

export const ChangeTypeSchema = z.enum(["A", "M", "D", "R", "C", "T", "U"]);
export type ChangeType = z.infer<typeof ChangeTypeSchema>;

export const ChangedFileSchema = z
  .object({
    path: z.string(),
    change_type: ChangeTypeSchema,
    additions: z.number().int().default(0),
    deletions: z.number().int().default(0),
    rename_from: z.string().nullable().default(null),
  })
  .strict();
export type ChangedFile = z.infer<typeof ChangedFileSchema>;

export const RiskLevelSchema = z.enum(["low", "medium", "high"]);

export const CommitNoteSchema = z
  .object({
    frontmatter: CommonFrontmatterSchema,

    // --- Metadata (Phase 1 fills these from `git log`) ---
    sha: z.string(),
    sha_short: z.string(),
    parent_shas: z.array(z.string()).default([]),
    author_name: z.string(),
    author_email: z.string(),
    committer_name: z.string(),
    committer_email: z.string(),
    timestamp_iso: z.string(),
    branch: z.string().nullable().default(null),
    is_merge_commit: z.boolean().default(false),

    message_subject: z.string(),
    message_body: z.string().default(""),

    changed_files: z.array(ChangedFileSchema).default([]),
    additions_total: z.number().int().default(0),
    deletions_total: z.number().int().default(0),

    // --- LLM-derived (Phase 2+, optional in Phase 1) ---
    headline: z.string().nullable().default(null),
    narrative_body: z.string().nullable().default(null),
    affected_components: z.array(z.string()).default([]),
    blast_radius_score: z.number().min(0).max(1).nullable().default(null),
    risk_level: RiskLevelSchema.nullable().default(null),

    decision_links: z.array(z.string()).default([]),
    risk_links: z.array(z.string()).default([]),
    related_commit_links: z.array(z.string()).default([]),

    /** Phase 2 truncation flag (decision #15A). True when raw_diff_compressed
     *  was dropped or other context was elided to fit the agent's token budget.
     *  Vault Auditor (Phase 5) flags these for review. Optional — additive
     *  field per the schema versioning policy in CONTRIBUTING.md. */
    truncated: z.boolean().default(false),
    truncation_reason: z.string().nullable().default(null),
  })
  .strict();
export type CommitNote = z.infer<typeof CommitNoteSchema>;

/** Path relative to the project folder, e.g. `Commits/2026-05-03-abc1234.md`. */
export function commitNoteRelativePath(note: CommitNote): string {
  const date = note.frontmatter.created.slice(0, 10); // ISO YYYY-MM-DD prefix
  return `Commits/${date}-${note.sha_short}.md`;
}
