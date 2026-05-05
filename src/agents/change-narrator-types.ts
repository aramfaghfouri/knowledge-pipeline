/**
 * Change Narrator types.
 *
 * Stage 3b: produces a human-readable narrative for the Commit note.
 * Takes the same CommitContext + commit metadata, plus optional prior
 * commit context for continuity.
 */

import { z } from "zod";

export const NarrativeSchema = z
  .object({
    /** ≤200 chars headline. May be redundant with Impact Mapper's headline; the Curator picks one. */
    headline: z.string().min(1).max(200),
    /** 100-400 word narrative explaining what changed and why. */
    body: z.string().min(50).max(4000),
    /** Optional: link wikilink targets back to other notes. e.g. ["[[Architecture/Components/auth]]"]. */
    suggested_links: z.array(z.string()).default([]),
  })
  .strict();
export type Narrative = z.infer<typeof NarrativeSchema>;

export interface ChangeNarratorInput {
  context: import("./gitnexus-types.js").CommitContext;
  meta: import("../pipeline/messages.js").CommitMeta;
  /** Optional: subjects of recent prior commits (for narrative continuity). */
  recent_prior_subjects: string[];
}
