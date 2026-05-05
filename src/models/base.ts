/**
 * Base schemas shared by all note types.
 *
 * Every pipeline-produced note carries a CommonFrontmatter (system fields)
 * plus a body. Concrete note types extend the body schema with their own
 * fields. Zod is the source of truth (decision #5A); rendering to Markdown
 * is a one-way derivation in src/renderers/markdown.ts.
 */

import { z } from "zod";

/** Bump when any note schema changes in a non-backwards-compatible way. */
export const KP_SCHEMA_VERSION = 1;

export const NoteTypeSchema = z.enum([
  "commit",
  "component",
  "decision",
  "risk",
  "dependency",
  "dashboard",
  "call-graph",
  "trail",
]);
export type NoteType = z.infer<typeof NoteTypeSchema>;

/** ISO-8601 datetime string. We model timestamps as strings end-to-end so
 * they round-trip through YAML/JSON without locale or precision drift. */
export const IsoDatetimeSchema = z
  .string()
  .refine((v) => !Number.isNaN(Date.parse(v)), {
    message: "must be an ISO-8601 datetime string",
  });

export const CommonFrontmatterSchema = z
  .object({
    kp_version: z.literal(1).default(1),
    kp_type: NoteTypeSchema,
    kp_schema_version: z.number().int().default(KP_SCHEMA_VERSION),
    project: z.string(),
    created: IsoDatetimeSchema,
    updated: IsoDatetimeSchema,
    generated_by: z.literal("knowledge-pipeline").default("knowledge-pipeline"),
    generated_for_sha: z.string(),
    tags: z.array(z.string()).default([]),
  })
  .strict();
export type CommonFrontmatter = z.infer<typeof CommonFrontmatterSchema>;

/** UTC timestamp helper. Tests can override `now` parameters for
 * deterministic frontmatter. */
export const utcnow = (): string => new Date().toISOString();
