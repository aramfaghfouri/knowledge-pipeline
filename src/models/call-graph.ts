/**
 * Call-graph note schema.
 *
 * Manually triggered (not per-commit). Generated from a GitNexus Cypher
 * query and embedded as a Mermaid diagram + narrative for a critical
 * execution flow.
 */

import { z } from "zod";

import { CommonFrontmatterSchema } from "./base.js";

export const CallGraphNoteSchema = z
  .object({
    frontmatter: CommonFrontmatterSchema,

    flow_slug: z.string(),
    flow_name: z.string(),
    description: z.string().default(""),
    /** Raw Mermaid markdown (no fences). */
    mermaid_diagram: z.string(),
    narrative: z.string().default(""),
    referenced_components: z.array(z.string()).default([]),
    /** Cypher query that produced this graph. */
    cypher_source: z.string().default(""),
  })
  .strict();
export type CallGraphNote = z.infer<typeof CallGraphNoteSchema>;

export function callGraphNoteRelativePath(note: CallGraphNote): string {
  return `Architecture/Call-Graphs/${note.flow_slug}.md`;
}
