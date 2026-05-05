/**
 * Dependency note schema.
 *
 * One per third-party dependency. Created when first introduced;
 * updated when version changes or it's removed.
 */

import { z } from "zod";

import { CommonFrontmatterSchema } from "./base.js";

export const DependencyStatusSchema = z.enum(["active", "removed", "deprecated"]);

export const VersionEntrySchema = z
  .object({
    version: z.string(),
    introduced_at_sha: z.string(),
    introduced_at_iso: z.string(),
    note: z.string().default(""),
  })
  .strict();
export type VersionEntry = z.infer<typeof VersionEntrySchema>;

export const DependencyNoteSchema = z
  .object({
    frontmatter: CommonFrontmatterSchema,

    name: z.string(),
    current_version: z.string(),
    why_introduced: z.string().default(""),
    version_history: z.array(VersionEntrySchema).default([]),
    used_by_components: z.array(z.string()).default([]),
    status: DependencyStatusSchema.default("active"),
  })
  .strict();
export type DependencyNote = z.infer<typeof DependencyNoteSchema>;

export function dependencyNoteRelativePath(note: DependencyNote): string {
  // Slugify the dep name to avoid filesystem-unfriendly chars.
  const safe = note.name.replace(/\//g, "__").replace(/\s+/g, "-");
  return `Dependencies/${safe}.md`;
}
