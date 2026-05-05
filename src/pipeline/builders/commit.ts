/**
 * Commit-note builder.
 *
 * Pure function: (CommitMeta, project) → CommitNote. No side effects, no I/O.
 * Curator calls this, then handles staging + atomic promote + index update.
 *
 * Per architecture decision #2A (Phase 1.5 review), per-type builders are
 * extracted from Curator so each builder is independently testable and
 * Curator stays focused on the staging/promote concerns.
 *
 * For idempotency (decision #6A), `created`/`updated` derive from the
 * commit's authored timestamp, not wall-clock. Force-replay produces
 * byte-identical output.
 */

import type { CommitNote } from "../../models/commit.js";
import type { CommitMeta } from "../messages.js";

/** Parse the commit's ISO timestamp into a normalized ISO string for frontmatter. */
function commitTimestamp(meta: CommitMeta): string {
  const parsed = new Date(meta.timestamp_iso);
  if (Number.isNaN(parsed.getTime())) {
    // Should never happen for git output; fall back to "now".
    return new Date().toISOString();
  }
  return parsed.toISOString();
}

export interface CommitBuilderInputs {
  meta: CommitMeta;
  projectName: string;
}

export function buildCommitNote(inputs: CommitBuilderInputs): CommitNote {
  const { meta, projectName } = inputs;
  const ts = commitTimestamp(meta);
  return {
    frontmatter: {
      kp_version: 1,
      kp_type: "commit",
      kp_schema_version: 1,
      project: projectName,
      created: ts,
      updated: ts,
      generated_by: "knowledge-pipeline",
      generated_for_sha: meta.sha,
      tags: ["kp", "commit"],
    },
    sha: meta.sha,
    sha_short: meta.sha_short,
    parent_shas: meta.parent_shas,
    author_name: meta.author_name,
    author_email: meta.author_email,
    committer_name: meta.committer_name,
    committer_email: meta.committer_email,
    timestamp_iso: meta.timestamp_iso,
    branch: meta.branch,
    is_merge_commit: meta.is_merge_commit,
    message_subject: meta.message_subject,
    message_body: meta.message_body,
    changed_files: meta.changed_files,
    additions_total: meta.additions_total,
    deletions_total: meta.deletions_total,

    // Phase 2+ fields stay at their defaults.
    headline: null,
    narrative_body: null,
    affected_components: [],
    blast_radius_score: null,
    risk_level: null,
    decision_links: [],
    risk_links: [],
    related_commit_links: [],
    truncated: false,
    truncation_reason: null,
  };
}
