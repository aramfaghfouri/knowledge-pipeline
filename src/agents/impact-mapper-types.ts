/**
 * Impact Mapper messages.
 *
 * Stage 3a: takes a CommitContext + the list of existing Component slugs
 * from the metadata index, and produces an `ImpactReport` describing
 * the affected components, blast radius, and risk level.
 *
 * Component identity: the locked strategy is
 *   slug = <impact-mapper-purpose-label>-<first_seen_sha[:7]>
 * The Mapper sees existing slugs and outputs `existing_match` for
 * continuity (so a refactor doesn't create a new component).
 */

import { z } from "zod";

/** A component the Mapper identified in this commit. */
export const ImpactedComponentSchema = z
  .object({
    /** Short purpose label (e.g. "payment-processing", "auth-token-refresh"). */
    purpose_label: z.string().min(1).max(80),
    /** If non-null: the slug of an existing Component note that this is a continuation of. */
    existing_match: z.string().nullable().default(null),
    /** Brief one-sentence description of what changed in this component. */
    summary: z.string().min(1).max(500),
    /** Files in this commit that touch this component. */
    touched_paths: z.array(z.string()),
    /** Local impact severity (0..1). 0 = pure rename / formatting, 1 = breaking change. */
    severity: z.number().min(0).max(1),
  })
  .strict();
export type ImpactedComponent = z.infer<typeof ImpactedComponentSchema>;

/** Top-level Impact Mapper output. */
export const ImpactReportSchema = z
  .object({
    /** All components affected by the commit. May be empty for trivial commits. */
    affected_components: z.array(ImpactedComponentSchema).default([]),
    /** Blast radius: 0..1. Computed from inbound caller count + severity. */
    blast_radius_score: z.number().min(0).max(1).default(0),
    /** Categorical risk. */
    risk_level: z.enum(["low", "medium", "high", "critical"]).default("low"),
    /** Brief overall summary (used in the Commit note's headline if Change Narrator is unavailable). */
    headline: z.string().min(1).max(200),
    /** Optional notes the Mapper wants to surface to a human reviewer. */
    notes: z.string().default(""),
  })
  .strict();
export type ImpactReport = z.infer<typeof ImpactReportSchema>;

/** Input the Mapper receives. */
export interface ImpactMapperInput {
  /** From GitNexus Reader. */
  context: import("../agents/gitnexus-types.js").CommitContext;
  /** Slugs of components already in the vault — for continuity decisions. */
  existing_component_slugs: string[];
  /** Original CommitMeta (subject, branch, files). */
  meta: import("../pipeline/messages.js").CommitMeta;
}
