/**
 * Dashboard-note builder (Phase 5).
 *
 * Pure derived state regenerated on every successful pipeline run.
 * Aggregates from the metadata index — no LLM calls, no filesystem reads
 * outside the index lookup.
 *
 * Layout:
 *   04 Dashboards/<ProjectName>-state.md
 *
 * Safe to delete; running the pipeline regenerates it.
 */

import type { DashboardNote } from "../../models/dashboard.js";
import type { CommitMeta } from "../messages.js";

export interface DashboardCommitInfo {
  sha_short: string;
  headline: string;
  timestamp_iso: string;
  link: string;
}

export interface DashboardComponentRisk {
  component_slug: string;
  component_link: string;
  recent_change_count: number;
  avg_blast_radius: number;
}

export interface DashboardBuilderInputs {
  meta: CommitMeta;
  projectName: string;
  /** Counts derived from metadata-index queries. */
  commit_count: number;
  component_count: number;
  open_risk_count: number;
  draft_decision_count: number;
  /** Recent activity (most recent first), capped at 10. */
  recent_commits: DashboardCommitInfo[];
  /** Top-5 components by recent change count. */
  highest_risk_components: DashboardComponentRisk[];
  /** Wikilinks to draft decisions awaiting human review. */
  draft_decision_links: string[];
  /** Optional summary of the most recent audit run. */
  last_audit_summary?: string;
}

export function buildDashboardNote(inputs: DashboardBuilderInputs): DashboardNote {
  const ts = (() => {
    const parsed = new Date(inputs.meta.timestamp_iso);
    return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
  })();

  const lastCommit =
    inputs.recent_commits.length > 0 ? inputs.recent_commits[0]! : null;

  return {
    frontmatter: {
      kp_version: 1,
      kp_type: "dashboard",
      kp_schema_version: 1,
      project: inputs.projectName,
      created: ts,
      updated: ts,
      generated_by: "knowledge-pipeline",
      generated_for_sha: inputs.meta.sha,
      tags: ["kp", "dashboard"],
    },
    project_name: inputs.projectName,
    commit_count: inputs.commit_count,
    component_count: inputs.component_count,
    open_risk_count: inputs.open_risk_count,
    draft_decision_count: inputs.draft_decision_count,
    last_commit: lastCommit,
    recent_commits: inputs.recent_commits.slice(0, 10),
    highest_risk_components: inputs.highest_risk_components.slice(0, 5),
    draft_decision_links: inputs.draft_decision_links,
    last_audit_summary: inputs.last_audit_summary ?? "No audit run yet.",
  };
}
