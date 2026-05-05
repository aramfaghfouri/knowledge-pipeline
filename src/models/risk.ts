/**
 * Risk note schema.
 *
 * Created when Impact Mapper or Decision Archaeologist flags a risk:
 * high blast radius, removed-but-still-imported symbol, deprecated dep,
 * missing tests in a changed area.
 */

import { z } from "zod";

import { CommonFrontmatterSchema } from "./base.js";

export const RiskSeveritySchema = z.enum(["low", "medium", "high"]);
export const RiskStatusSchema = z.enum(["open", "mitigated", "accepted", "obsolete"]);

export const MitigationEntrySchema = z
  .object({
    timestamp_iso: z.string(),
    commit_sha: z.string().nullable().default(null),
    note: z.string(),
  })
  .strict();
export type MitigationEntry = z.infer<typeof MitigationEntrySchema>;

export const RiskNoteSchema = z
  .object({
    frontmatter: CommonFrontmatterSchema,

    slug: z.string(),
    title: z.string(),
    description: z.string(),
    origin_commit: z.string(),
    severity: RiskSeveritySchema.default("medium"),
    status: RiskStatusSchema.default("open"),
    affected_components: z.array(z.string()).default([]),
    mitigation_log: z.array(MitigationEntrySchema).default([]),
  })
  .strict();
export type RiskNote = z.infer<typeof RiskNoteSchema>;

export function riskNoteRelativePath(note: RiskNote): string {
  return `Risks/${note.slug}.md`;
}
