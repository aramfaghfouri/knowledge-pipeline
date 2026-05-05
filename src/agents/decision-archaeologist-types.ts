/**
 * Decision Archaeologist types.
 *
 * Stage 3c, two-pass design (decision #14A — Haiku detect / Sonnet draft):
 *
 *   Pass 1 (Haiku): "Is this commit ADR-worthy?" Cheap binary classification
 *   over EVERY commit. Most commits are not.
 *
 *   Pass 2 (Sonnet): For commits that pass detect, produce a full ADR draft
 *   with context/decision/rationale/consequences. Runs on ~20% of commits
 *   in practice.
 */

import { z } from "zod";

// ---------- Pass 1: detect ----------

export const DecisionDetectSchema = z
  .object({
    /** True if this commit warrants an ADR. */
    is_decision: z.boolean(),
    /** 0..1 confidence. The Curator drops drafts below `draft_confidence_threshold`. */
    confidence: z.number().min(0).max(1),
    /** One-sentence rationale for the classification — surfaces in failure-note diagnostics. */
    rationale: z.string().min(1).max(500),
  })
  .strict();
export type DecisionDetect = z.infer<typeof DecisionDetectSchema>;

// ---------- Pass 2: draft ----------

export const DecisionDraftSchema = z
  .object({
    /** Title of the decision (e.g. "Adopt rotating refresh tokens"). */
    title: z.string().min(1).max(200),
    /** Status — newly-detected decisions land in "proposed". */
    status: z.enum(["proposed", "accepted", "deprecated", "superseded"]).default("proposed"),
    /** Context: the situation that required a decision. ~100-300 words. */
    context: z.string().min(50).max(3000),
    /** The decision itself. ~50-150 words. */
    decision: z.string().min(20).max(2000),
    /** Rationale: why this option over the alternatives. ~100-300 words. */
    rationale: z.string().min(50).max(3000),
    /** Consequences: what becomes easier, what becomes harder. ~50-300 words. */
    consequences: z.string().min(20).max(3000),
    /** Wikilinks to related Components, Risks, prior Decisions. */
    related_links: z.array(z.string()).default([]),
  })
  .strict();
export type DecisionDraft = z.infer<typeof DecisionDraftSchema>;

// ---------- Inputs ----------

export interface DecisionDetectInput {
  context: import("./gitnexus-types.js").CommitContext;
  meta: import("../pipeline/messages.js").CommitMeta;
}

export interface DecisionDraftInput extends DecisionDetectInput {
  detect_rationale: string;
  /** Slugs of existing Decisions for continuity. */
  existing_decision_slugs: string[];
}
