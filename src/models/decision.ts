/**
 * Decision note schema — ADR-style.
 *
 * Created by the Decision Archaeologist agent (Phase 3). Confidence below
 * the configured threshold (default 0.7) sets status='draft' for human
 * review before promotion.
 */

import { z } from "zod";

import { CommonFrontmatterSchema } from "./base.js";

export const DecisionStatusSchema = z.enum(["draft", "accepted", "superseded"]);

export const DecisionNoteSchema = z
  .object({
    frontmatter: CommonFrontmatterSchema,

    number: z.number().int(),
    slug: z.string(),
    title: z.string(),

    status: DecisionStatusSchema.default("draft"),
    context: z.string(),
    decision: z.string(),
    consequences: z.string(),

    superseded_by: z.string().nullable().default(null),
    supersedes: z.array(z.string()).default([]),

    origin_commit: z.string(),
    confidence: z.number().min(0).max(1).default(1.0),
  })
  .strict();
export type DecisionNote = z.infer<typeof DecisionNoteSchema>;

export function decisionNoteRelativePath(note: DecisionNote): string {
  const padded = String(note.number).padStart(4, "0");
  return `Decisions/${padded}-${note.slug}.md`;
}
