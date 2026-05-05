/**
 * Component-note builder.
 *
 * Per architecture decision #2A, this is a pure function from typed
 * inputs to a ComponentNote. The Curator handles staging + atomic promote
 * + index update.
 *
 * Component identity strategy (locked mid-session):
 *
 *   slug = <impact-mapper-purpose-label>-<first_seen_sha[:7]>
 *
 *   - Impact Mapper sees existing slugs and outputs `existing_match`.
 *   - When `existing_match` is set, we UPDATE that component (preserve
 *     first_seen_sha, append the new commit to recent_commit_links).
 *   - When `existing_match` is null, we CREATE a new component with
 *     a new first_seen_sha-suffixed slug.
 *   - `human_override_slug: true` flag locks the slug forever; once a
 *     human edits the slug and sets that flag in the existing note's
 *     frontmatter, the builder must respect it.
 *
 * The builder does not read the vault directly. The caller (Curator)
 * passes in the existing-components map so the builder stays pure.
 */

import type { ImpactedComponent, ImpactReport } from "../../agents/impact-mapper-types.js";
import type { ComponentNote } from "../../models/component.js";
import type { CommitMeta } from "../messages.js";

export interface ExistingComponent {
  slug: string;
  display_name: string;
  purpose: string;
  first_seen_sha: string;
  recent_commit_links: string[];
  /** True if a human edited frontmatter to lock this slug. */
  human_override_slug: boolean;
}

export interface ComponentBuilderInputs {
  meta: CommitMeta;
  projectName: string;
  /** All affected components from the Impact Mapper for this commit. */
  affected: ImpactedComponent[];
  /** Existing components in the vault, keyed by slug, used for continuity. */
  existing: Map<string, ExistingComponent>;
}

/** Pure helper: produce a slug from a purpose label and a SHA. */
export function makeComponentSlug(purposeLabel: string, firstSeenSha: string): string {
  // Sanitize: lowercase, alphanum + dash, max 60 chars before suffix.
  const cleaned = purposeLabel
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "")
    .slice(0, 60);
  const base = cleaned || "component";
  return `${base}-${firstSeenSha.slice(0, 7)}`;
}

/** Build the wikilink target for the Commit note that triggered this update. */
function commitWikilinkFor(meta: CommitMeta): string {
  const date = meta.timestamp_iso.slice(0, 10);
  return `Commits/${date}-${meta.sha_short}`;
}

interface BuiltComponent {
  /** The full note ready to render. */
  note: ComponentNote;
  /** What we did with this component. */
  action: "create" | "update";
}

/**
 * Build the list of ComponentNotes (create + update) for one commit's
 * impact report. Returns one entry per affected component.
 *
 * For idempotency (decision #6A), `created`/`updated` derive from the
 * commit's authored timestamp.
 */
export function buildComponentNotes(inputs: ComponentBuilderInputs): BuiltComponent[] {
  const ts = (() => {
    const parsed = new Date(inputs.meta.timestamp_iso);
    return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
  })();

  const commitLink = commitWikilinkFor(inputs.meta);
  const built: BuiltComponent[] = [];

  for (const ac of inputs.affected) {
    if (ac.existing_match !== null && inputs.existing.has(ac.existing_match)) {
      // Update existing component.
      const existing = inputs.existing.get(ac.existing_match)!;
      // If the human locked the slug, we keep the existing slug; we never
      // generate a new one in update mode.
      const updatedRecentLinks = appendUnique(existing.recent_commit_links, commitLink, 10);
      const note: ComponentNote = {
        frontmatter: {
          kp_version: 1,
          kp_type: "component",
          kp_schema_version: 1,
          project: inputs.projectName,
          // `created` mirrors first_seen_sha's commit, but we don't have
          // that timestamp here — preserve what existed by re-using the
          // existing component's stored creation timestamp via the index
          // (the Curator will apply that). For now, set both to the
          // commit timestamp; Curator overwrites `created` if it has the
          // existing record.
          created: ts,
          updated: ts,
          generated_by: "knowledge-pipeline",
          generated_for_sha: inputs.meta.sha,
          tags: ["kp", "component"],
        },
        slug: existing.slug,
        display_name: existing.display_name,
        // Update purpose if the new summary is materially different;
        // Phase 2 keeps it simple: prefer the new summary.
        purpose: ac.summary || existing.purpose,
        public_surface: [],
        internal_dependencies: [],
        external_dependencies: [],
        recent_commit_links: updatedRecentLinks,
        open_risk_links: [],
        status: "active",
        first_seen_sha: existing.first_seen_sha,
        last_changed_sha: inputs.meta.sha,
      };
      built.push({ note, action: "update" });
    } else {
      // Create a new component.
      const slug = makeComponentSlug(ac.purpose_label, inputs.meta.sha);
      const displayName = humanizeLabel(ac.purpose_label);
      const note: ComponentNote = {
        frontmatter: {
          kp_version: 1,
          kp_type: "component",
          kp_schema_version: 1,
          project: inputs.projectName,
          created: ts,
          updated: ts,
          generated_by: "knowledge-pipeline",
          generated_for_sha: inputs.meta.sha,
          tags: ["kp", "component"],
        },
        slug,
        display_name: displayName,
        purpose: ac.summary,
        public_surface: [],
        internal_dependencies: [],
        external_dependencies: [],
        recent_commit_links: [commitLink],
        open_risk_links: [],
        status: "active",
        first_seen_sha: inputs.meta.sha,
        last_changed_sha: inputs.meta.sha,
      };
      built.push({ note, action: "create" });
    }
  }

  return built;
}

/** Append `value` to `list` unless already present, capped at `max` (newest-first). */
function appendUnique(list: string[], value: string, max: number): string[] {
  const dedup = list.filter((v) => v !== value);
  return [value, ...dedup].slice(0, max);
}

/** "auth-token-refresh" → "Auth Token Refresh" (display name). */
function humanizeLabel(label: string): string {
  return label
    .split("-")
    .filter((w) => w.length > 0)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

/**
 * Build a single CommitNote enriched with Phase 2 fields from the
 * Impact Mapper, Change Narrator, and component decisions.
 *
 * This is a separate concern from the Phase 1 `buildCommitNote` — it
 * takes the same inputs PLUS the Phase 2 outputs and produces an
 * enriched CommitNote. The Curator decides which one to call based on
 * which inputs are available.
 */
export interface EnrichedCommitInputs {
  meta: CommitMeta;
  projectName: string;
  impact: ImpactReport;
  /** Change Narrator output, or null if narrator failed. */
  narrative: import("../../agents/change-narrator-types.js").Narrative | null;
  /** Built components (their slugs become wikilinks). */
  components: BuiltComponent[];
  /** Decision draft if any (its slug becomes a wikilink). */
  decisionSlug: string | null;
  /** Truncation flags from the budget pre-flight (decision #15A). */
  truncated?: boolean;
  truncation_reason?: string | null;
}

export function buildEnrichedCommitNote(inputs: EnrichedCommitInputs): import("../../models/commit.js").CommitNote {
  const ts = (() => {
    const parsed = new Date(inputs.meta.timestamp_iso);
    return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
  })();

  // Headline: prefer Change Narrator, fall back to Impact Mapper.
  const headline = inputs.narrative?.headline ?? inputs.impact.headline;
  const body = inputs.narrative?.body ?? null;

  const componentLinks = inputs.components.map(
    (c) => `Architecture/Components/${c.note.slug}`,
  );
  const decisionLinks = inputs.decisionSlug !== null ? [`Decisions/${inputs.decisionSlug}`] : [];

  return {
    frontmatter: {
      kp_version: 1,
      kp_type: "commit",
      kp_schema_version: 1,
      project: inputs.projectName,
      created: ts,
      updated: ts,
      generated_by: "knowledge-pipeline",
      generated_for_sha: inputs.meta.sha,
      tags: ["kp", "commit"],
    },
    sha: inputs.meta.sha,
    sha_short: inputs.meta.sha_short,
    parent_shas: inputs.meta.parent_shas,
    author_name: inputs.meta.author_name,
    author_email: inputs.meta.author_email,
    committer_name: inputs.meta.committer_name,
    committer_email: inputs.meta.committer_email,
    timestamp_iso: inputs.meta.timestamp_iso,
    branch: inputs.meta.branch,
    is_merge_commit: inputs.meta.is_merge_commit,
    message_subject: inputs.meta.message_subject,
    message_body: inputs.meta.message_body,
    changed_files: inputs.meta.changed_files,
    additions_total: inputs.meta.additions_total,
    deletions_total: inputs.meta.deletions_total,

    // Phase 2 enrichments now populated:
    headline,
    narrative_body: body,
    affected_components: componentLinks,
    blast_radius_score: inputs.impact.blast_radius_score,
    risk_level: mapRiskLevel(inputs.impact.risk_level),
    decision_links: decisionLinks,
    risk_links: [],
    related_commit_links: [],
    truncated: inputs.truncated ?? false,
    truncation_reason: inputs.truncation_reason ?? null,
  };
}

/** Map Impact Mapper's 4-level risk to Commit note's 3-level. */
function mapRiskLevel(rl: ImpactReport["risk_level"]): "low" | "medium" | "high" {
  if (rl === "critical") return "high";
  return rl;
}
