/**
 * Pipeline message schemas.
 *
 * Per architecture decision #3A (pure message-passing), each stage takes
 * a structured input and produces a structured output. Outputs are
 * JSON-serializable so they can be VCR'd in tests and persisted in
 * memoization.
 *
 * Phase 1 fully wires CommitMeta. Other types are defined now so Phase 2+
 * agents drop in without schema work.
 */

import { z } from "zod";

import { ChangedFileSchema } from "../models/commit.js";

export const CommitMetaSchema = z
  .object({
    sha: z.string(),
    sha_short: z.string(),
    parent_shas: z.array(z.string()),
    author_name: z.string(),
    author_email: z.string(),
    committer_name: z.string(),
    committer_email: z.string(),
    timestamp_iso: z.string(),
    message_subject: z.string(),
    message_body: z.string(),
    branch: z.string().nullable(),
    is_merge_commit: z.boolean(),
    changed_files: z.array(ChangedFileSchema),
    additions_total: z.number().int(),
    deletions_total: z.number().int(),
    /** RTK-aggressive compressed diff. Empty if RTK unavailable. */
    raw_diff_compressed: z.string().default(""),
  })
  .strict();
export type CommitMeta = z.infer<typeof CommitMetaSchema>;

// ---------- Phase 2+ message types (defined here for forward compatibility) ----------

export const SymbolRefSchema = z
  .object({
    name: z.string(),
    kind: z.string(),
    file: z.string(),
    change_type: z.enum(["A", "M", "D", "R"]).nullable().default(null),
  })
  .strict();
export type SymbolRef = z.infer<typeof SymbolRefSchema>;

export const DependentRefSchema = z
  .object({
    symbol: z.string(),
    file: z.string(),
    distance: z.number().int(),
  })
  .strict();

export const ImpactSectionSchema = z
  .object({
    changed_symbols: z.array(SymbolRefSchema).default([]),
    direct_dependents: z.array(DependentRefSchema).default([]),
    transitive_dependents: z.array(DependentRefSchema).default([]),
    blast_radius_score: z.number().default(0),
    affected_processes: z.array(z.string()).default([]),
    risk_level: z.enum(["low", "medium", "high"]).default("low"),
  })
  .strict();

export const SignatureChangeSchema = z
  .object({ symbol: z.string(), before: z.string(), after: z.string() })
  .strict();

export const CommitContextSchema = z
  .object({
    commit: CommitMetaSchema,
    impact: ImpactSectionSchema.default({}),
    signature_changes: z.array(SignatureChangeSchema).default([]),
    new_symbols: z.array(SymbolRefSchema).default([]),
    removed_symbols: z.array(SymbolRefSchema).default([]),
    new_imports: z.array(z.string()).default([]),
  })
  .strict();
export type CommitContext = z.infer<typeof CommitContextSchema>;

export const AffectedComponentSchema = z
  .object({
    component_id: z.string(),
    component_name: z.string(),
    change_summary: z.string(),
    symbols_touched: z.array(z.string()).default([]),
    backlinks_to_other_components: z.array(z.string()).default([]),
  })
  .strict();

export const ImpactReportSchema = z
  .object({
    affected_components: z.array(AffectedComponentSchema).default([]),
    new_components: z.array(z.string()).default([]),
    removed_components: z.array(z.string()).default([]),
  })
  .strict();
export type ImpactReport = z.infer<typeof ImpactReportSchema>;

export const NarrativeSchema = z
  .object({
    headline: z.string(),
    body: z.string(),
    references_prior_commits: z.array(z.record(z.string())).default([]),
  })
  .strict();
export type Narrative = z.infer<typeof NarrativeSchema>;

export const DecisionDraftSchema = z
  .object({
    title: z.string(),
    context: z.string(),
    decision: z.string(),
    consequences: z.string(),
    superseded_decisions: z.array(z.string()).default([]),
    confidence: z.number().min(0).max(1),
  })
  .strict();
export type DecisionDraft = z.infer<typeof DecisionDraftSchema>;

export const NoteWriteEntrySchema = z
  .object({
    path: z.string(),
    note_type: z.string(),
    action: z.enum(["created", "updated"]),
  })
  .strict();
export type NoteWriteEntry = z.infer<typeof NoteWriteEntrySchema>;

export const CurationResultSchema = z
  .object({
    notes_written: z.array(NoteWriteEntrySchema).default([]),
    failures: z.array(z.string()).default([]),
  })
  .strict();
export type CurationResult = z.infer<typeof CurationResultSchema>;

export const LinkResultSchema = z
  .object({
    links_added: z.number().int().default(0),
    links_repaired: z.number().int().default(0),
    orphans_detected: z.array(z.string()).default([]),
  })
  .strict();
export type LinkResult = z.infer<typeof LinkResultSchema>;
