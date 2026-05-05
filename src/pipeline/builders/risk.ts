/**
 * Risk-note builder.
 *
 * Pure function from `ImpactReport` to a list of `RiskNote`s.
 *
 * Risk derivation rules (Phase 3):
 *
 *   1. Per-component severity: any `affected_component` with severity >= 0.8
 *      becomes a Risk with severity="high".
 *   2. Overall blast radius: if `blast_radius_score >= 0.7` AND `risk_level`
 *      is "high" or "critical", emit a project-level Risk.
 *
 * Slug: `<purpose-label>-<sha7>` for component-tied risks; `commit-<sha7>`
 * for project-level risks. Stable across replays.
 */

import type { ImpactReport } from "../../agents/impact-mapper-types.js";
import type { RiskNote } from "../../models/risk.js";
import type { CommitMeta } from "../messages.js";

export interface RiskBuilderInputs {
  meta: CommitMeta;
  projectName: string;
  impact: ImpactReport;
  /** Component slugs the worker built/updated this commit, used for affected_components links. */
  built_component_slugs: string[];
}

export interface BuiltRisk {
  note: RiskNote;
}

/** Sanitize a label for use in a risk slug. */
function makeRiskSlug(label: string, sha: string): string {
  const cleaned =
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/(^-|-$)/g, "")
      .slice(0, 50) || "risk";
  return `${cleaned}-${sha.slice(0, 7)}`;
}

/** Map ImpactReport.risk_level (4-level) to RiskNote severity (3-level). */
function mapSeverity(rl: ImpactReport["risk_level"]): "low" | "medium" | "high" {
  if (rl === "critical") return "high";
  return rl;
}

export function buildRiskNotes(inputs: RiskBuilderInputs): BuiltRisk[] {
  const ts = (() => {
    const parsed = new Date(inputs.meta.timestamp_iso);
    return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
  })();

  const out: BuiltRisk[] = [];

  // Rule 1: per-component severity >= 0.8 → Risk
  for (const ac of inputs.impact.affected_components) {
    if (ac.severity < 0.8) continue;
    const slug = makeRiskSlug(ac.purpose_label, inputs.meta.sha);
    const note: RiskNote = {
      frontmatter: {
        kp_version: 1,
        kp_type: "risk",
        kp_schema_version: 1,
        project: inputs.projectName,
        created: ts,
        updated: ts,
        generated_by: "knowledge-pipeline",
        generated_for_sha: inputs.meta.sha,
        tags: ["kp", "risk", "severity-high"],
      },
      slug,
      title: `Breaking change: ${ac.purpose_label}`,
      description: ac.summary,
      origin_commit: inputs.meta.sha,
      severity: "high",
      status: "open",
      affected_components: inputs.built_component_slugs.map((s) => `Architecture/Components/${s}`),
      mitigation_log: [],
    };
    out.push({ note });
  }

  // Rule 2: project-level Risk for very high blast-radius commits
  if (
    inputs.impact.blast_radius_score >= 0.7 &&
    (inputs.impact.risk_level === "high" || inputs.impact.risk_level === "critical")
  ) {
    const slug = `commit-${inputs.meta.sha.slice(0, 7)}`;
    // Avoid double-counting if a per-component Risk with this slug already exists
    if (!out.some((r) => r.note.slug === slug)) {
      const note: RiskNote = {
        frontmatter: {
          kp_version: 1,
          kp_type: "risk",
          kp_schema_version: 1,
          project: inputs.projectName,
          created: ts,
          updated: ts,
          generated_by: "knowledge-pipeline",
          generated_for_sha: inputs.meta.sha,
          tags: ["kp", "risk", `severity-${mapSeverity(inputs.impact.risk_level)}`],
        },
        slug,
        title: `High-blast-radius commit: ${inputs.meta.message_subject}`,
        description: `Blast radius ${inputs.impact.blast_radius_score.toFixed(2)} with risk level ${inputs.impact.risk_level}. ${inputs.impact.notes || ""}`.trim(),
        origin_commit: inputs.meta.sha,
        severity: mapSeverity(inputs.impact.risk_level),
        status: "open",
        affected_components: inputs.built_component_slugs.map((s) => `Architecture/Components/${s}`),
        mitigation_log: [],
      };
      out.push({ note });
    }
  }

  return out;
}
