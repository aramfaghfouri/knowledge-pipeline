/**
 * Component note schema.
 *
 * One per logical component. Lifecycle: created on first touch, updated
 * on subsequent changes, marked `removed` if the component disappears
 * (never deleted — history is preserved).
 */

import { z } from "zod";

import { CommonFrontmatterSchema } from "./base.js";

export const ComponentStatusSchema = z.enum(["active", "deprecated", "removed"]);

export const ComponentNoteSchema = z
  .object({
    frontmatter: CommonFrontmatterSchema,

    slug: z.string(),
    display_name: z.string(),
    purpose: z.string().default(""),
    public_surface: z.array(z.string()).default([]),
    internal_dependencies: z.array(z.string()).default([]),
    external_dependencies: z.array(z.string()).default([]),
    recent_commit_links: z.array(z.string()).default([]),
    open_risk_links: z.array(z.string()).default([]),
    status: ComponentStatusSchema.default("active"),
    first_seen_sha: z.string(),
    last_changed_sha: z.string(),
  })
  .strict();
export type ComponentNote = z.infer<typeof ComponentNoteSchema>;

export function componentNoteRelativePath(note: ComponentNote): string {
  return `Architecture/Components/${note.slug}.md`;
}
