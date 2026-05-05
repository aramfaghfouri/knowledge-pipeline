/**
 * Decision-note builder.
 *
 * Pure function from `DecisionDraft` (Decision Archaeologist's output) to a
 * `DecisionNote` ready for the Curator to write.
 *
 * Numbering: Decisions are project-scoped and zero-padded to 4 digits.
 * The next number is `max(existing) + 1`. The caller (Curator) supplies
 * the next number after consulting the metadata index.
 *
 * Status mapping: the agent emits "proposed" | "accepted" | "deprecated" |
 * "superseded"; the file schema accepts only "draft" | "accepted" |
 * "superseded". We map proposed→draft and deprecated→superseded.
 *
 * Supersession: if the draft references an existing decision in
 * `existing_decision_slugs`, we record it in `supersedes` (and the worker
 * will rewrite the predecessor's `superseded_by` in a follow-up step).
 */

import type { DecisionDraft } from "../../agents/decision-archaeologist-types.js";
import type { DecisionNote } from "../../models/decision.js";
import type { CommitMeta } from "../messages.js";

export interface DecisionBuilderInputs {
  meta: CommitMeta;
  projectName: string;
  draft: DecisionDraft;
  /** 1-indexed, zero-padded by the renderer. Caller computes from index. */
  next_number: number;
  /** Confidence from the detect pass (0..1). Persisted on the note. */
  confidence: number;
  /** Existing decisions in the vault — used to detect supersession references. */
  existing_decision_slugs: string[];
}

export interface BuiltDecision {
  note: DecisionNote;
  /** True when the draft referenced an existing decision; the worker should
   *  patch that decision's `superseded_by` field to point at this new one. */
  supersedes_existing: string[];
}

/** Sanitize a decision title for use in a slug. */
export function makeDecisionSlug(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/(^-|-$)/g, "")
      .slice(0, 60) || "decision"
  );
}

/** Map agent status → file-schema status. */
function mapStatus(s: DecisionDraft["status"]): "draft" | "accepted" | "superseded" {
  if (s === "proposed") return "draft";
  if (s === "deprecated") return "superseded";
  return s;
}

/** Detect supersession: any related_link that points at an existing slug. */
function detectSupersession(
  draft: DecisionDraft,
  existing: string[],
): string[] {
  const out: string[] = [];
  for (const link of draft.related_links) {
    // Wikilink targets look like "Decisions/0001-some-slug" or just "0001-some-slug"
    const stripped = link.replace(/^Decisions\//, "");
    // Match against existing slugs (which include the number prefix in the file)
    for (const slug of existing) {
      if (stripped.includes(slug) || slug.includes(stripped)) {
        out.push(slug);
        break;
      }
    }
  }
  return out;
}

export function buildDecisionNote(inputs: DecisionBuilderInputs): BuiltDecision {
  const ts = (() => {
    const parsed = new Date(inputs.meta.timestamp_iso);
    return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
  })();

  const slug = makeDecisionSlug(inputs.draft.title);
  const status = mapStatus(inputs.draft.status);
  const supersedes = detectSupersession(inputs.draft, inputs.existing_decision_slugs);

  // Fold rationale into context — the file schema doesn't have a rationale
  // field, but the agent emits one. Concat with a section break.
  const fullContext = `${inputs.draft.context}\n\n## Rationale\n\n${inputs.draft.rationale}`;

  const note: DecisionNote = {
    frontmatter: {
      kp_version: 1,
      kp_type: "decision",
      kp_schema_version: 1,
      project: inputs.projectName,
      created: ts,
      updated: ts,
      generated_by: "knowledge-pipeline",
      generated_for_sha: inputs.meta.sha,
      tags: ["kp", "decision", `status-${status}`],
    },
    number: inputs.next_number,
    slug,
    title: inputs.draft.title,
    status,
    context: fullContext,
    decision: inputs.draft.decision,
    consequences: inputs.draft.consequences,
    superseded_by: null,
    supersedes,
    origin_commit: inputs.meta.sha,
    confidence: inputs.confidence,
  };

  return { note, supersedes_existing: supersedes };
}
