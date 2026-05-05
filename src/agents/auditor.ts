/**
 * Vault Auditor (Phase 5).
 *
 * Per decision #10A, the auditor enforces structural invariants that the
 * pipeline relies on — these are NOT LLM-evaluated; they're hard rules.
 *
 * Invariants checked:
 *
 *   1. Every Component note's `recent_commit_links` resolve to actual Commit
 *      notes in the metadata index.
 *   2. Every Risk note's `affected_components` resolve to actual Component
 *      notes.
 *   3. Every Decision note's `supersedes` slugs resolve to actual Decision
 *      notes (the predecessor exists).
 *   4. Every Component has at least one Commit note in its
 *      `recent_commit_links` (no orphan components).
 *   5. The vault-root `04 Dashboards/<P>-state.md` exists when there's at
 *      least one Commit note for the project.
 *
 * Runs every `pipeline.auditor_every_n_commits` commits (default 10).
 * Output goes to `00 Inbox/Audit Reports/<YYYY-MM-DD>-<sha7>.md`.
 *
 * Notify-only (decision #11A): the auditor never modifies the vault. Humans
 * read the report and decide what to fix.
 */

import { readFileSync } from "node:fs";
import path from "node:path";

import type { Config } from "../config.js";
import type { MetadataIndex } from "../vault/metadata-index.js";

export interface AuditFinding {
  severity: "warning" | "error";
  invariant: string;
  message: string;
  /** Path of the offending note, vault-root-relative. */
  note_path: string;
}

export interface AuditReport {
  generated_for_sha: string;
  project: string;
  total_notes: number;
  findings: AuditFinding[];
  invariants_checked: string[];
}

/** Run the auditor and return the report. Doesn't write anything. */
export function runVaultAuditor(args: {
  config: Config;
  metadataIndex: MetadataIndex;
  triggeringSha: string;
}): AuditReport {
  const { config, metadataIndex, triggeringSha } = args;
  const projectName = config.project.name;
  const findings: AuditFinding[] = [];
  const invariantsChecked: string[] = [];

  // Build lookup sets keyed by vault-root-relative path
  const allNotePaths = metadataIndex.allPaths();

  // Helpers — extract slug from a wikilink target
  const slugFromCommitLink = (link: string): string | null => {
    // Targets like "Commits/2026-05-04-abc1234"
    const m = /Commits\/[^/]+$/.exec(link);
    return m ? m[0] : null;
  };
  const slugFromComponentLink = (link: string): string | null => {
    const m = /Architecture\/Components\/([^/]+)$/.exec(link);
    return m ? m[1]! : null;
  };

  // ---- Invariant 1: Component.recent_commit_links resolve ----
  invariantsChecked.push("Component.recent_commit_links resolve");
  const components = metadataIndex.listNotesByType("component", projectName);
  for (const compRow of components) {
    const compAbs = path.join(config.vault.path, compRow.path);
    let raw: string;
    try {
      raw = readFileSync(compAbs, "utf-8");
    } catch {
      continue; // index might be stale
    }
    const linkMatches = [...raw.matchAll(/\[\[([^\]]+)\]\]/g)];
    for (const m of linkMatches) {
      const target = m[1]!;
      const commitTarget = slugFromCommitLink(target);
      if (!commitTarget) continue; // not a commit link
      // Resolve to a vault-root path:
      const candidate = `${config.vault.project_folder}/${commitTarget}.md`;
      if (!allNotePaths.has(candidate)) {
        findings.push({
          severity: "warning",
          invariant: "Component.recent_commit_links resolve",
          message: `Component links to a non-existent commit note "${commitTarget}".`,
          note_path: compRow.path,
        });
      }
    }
  }

  // ---- Invariant 4: Components have at least one recent commit ----
  invariantsChecked.push("Component has at least one recent_commit_link");
  for (const compRow of components) {
    const compAbs = path.join(config.vault.path, compRow.path);
    let raw: string;
    try {
      raw = readFileSync(compAbs, "utf-8");
    } catch {
      continue;
    }
    // Check if any wikilink points to Commits/ in the body
    const hasCommitLink = /\[\[Commits\/[^\]]+\]\]/.test(raw);
    if (!hasCommitLink) {
      findings.push({
        severity: "warning",
        invariant: "Component has at least one recent_commit_link",
        message: "Component note has no commit backlinks.",
        note_path: compRow.path,
      });
    }
  }

  // ---- Invariant 2: Risk.affected_components resolve ----
  invariantsChecked.push("Risk.affected_components resolve");
  const risks = metadataIndex.listNotesByType("risk", projectName);
  for (const riskRow of risks) {
    const riskAbs = path.join(config.vault.path, riskRow.path);
    let raw: string;
    try {
      raw = readFileSync(riskAbs, "utf-8");
    } catch {
      continue;
    }
    const linkMatches = [...raw.matchAll(/\[\[([^\]]+)\]\]/g)];
    for (const m of linkMatches) {
      const compSlug = slugFromComponentLink(m[1]!);
      if (!compSlug) continue;
      const candidate = `${config.vault.project_folder}/Architecture/Components/${compSlug}.md`;
      if (!allNotePaths.has(candidate)) {
        findings.push({
          severity: "error",
          invariant: "Risk.affected_components resolve",
          message: `Risk references missing component "${compSlug}".`,
          note_path: riskRow.path,
        });
      }
    }
  }

  // ---- Invariant 3: Decision.supersedes resolve ----
  invariantsChecked.push("Decision.supersedes resolve");
  const decisions = metadataIndex.listNotesByType("decision", projectName);
  const decisionSlugs = new Set<string>();
  for (const decRow of decisions) {
    const m = /\/Decisions\/([^/]+)\.md$/.exec(decRow.path);
    if (m) decisionSlugs.add(m[1]!);
  }
  for (const decRow of decisions) {
    const decAbs = path.join(config.vault.path, decRow.path);
    let raw: string;
    try {
      raw = readFileSync(decAbs, "utf-8");
    } catch {
      continue;
    }
    // Look in the "Supersedes" section
    const supersedesMatch = /## Supersedes\s*\n\n([\s\S]*?)(?:\n## |$)/.exec(raw);
    if (!supersedesMatch) continue;
    const block = supersedesMatch[1]!;
    const linkMatches = [...block.matchAll(/\[\[([^\]]+)\]\]/g)];
    for (const m of linkMatches) {
      const target = m[1]!.replace(/^Decisions\//, "").replace(/\.md$/, "");
      if (!decisionSlugs.has(target)) {
        findings.push({
          severity: "error",
          invariant: "Decision.supersedes resolve",
          message: `Decision references missing predecessor "${target}".`,
          note_path: decRow.path,
        });
      }
    }
  }

  // ---- Invariant 5: Dashboard exists when there are commits ----
  invariantsChecked.push("Dashboard exists when commits exist");
  const commits = metadataIndex.listNotesByType("commit", projectName);
  if (commits.length > 0) {
    const dashboardPath = `04 Dashboards/${projectName}-state.md`;
    if (!allNotePaths.has(dashboardPath)) {
      findings.push({
        severity: "warning",
        invariant: "Dashboard exists when commits exist",
        message: `Project has ${commits.length} commit note(s) but no Dashboard at ${dashboardPath}.`,
        note_path: dashboardPath,
      });
    }
  }

  return {
    generated_for_sha: triggeringSha,
    project: projectName,
    total_notes: allNotePaths.size,
    findings,
    invariants_checked: invariantsChecked,
  };
}

/** Render the audit report as markdown. */
export function renderAuditReport(report: AuditReport): string {
  const lines: string[] = [];
  lines.push(`---`);
  lines.push(`kp_type: audit-report`);
  lines.push(`generated_for_sha: ${report.generated_for_sha}`);
  lines.push(`project: ${report.project}`);
  lines.push(`total_notes: ${report.total_notes}`);
  lines.push(`finding_count: ${report.findings.length}`);
  lines.push(`generated_at: ${new Date().toISOString()}`);
  lines.push(`tags: [kp, audit]`);
  lines.push(`---`);
  lines.push("");
  lines.push(`# Vault audit report`);
  lines.push("");
  lines.push(`Triggered by commit \`${report.generated_for_sha.slice(0, 7)}\` for project **${report.project}**.`);
  lines.push("");
  lines.push(`Total notes in vault: ${report.total_notes}`);
  lines.push(`Findings: ${report.findings.length}`);
  lines.push("");

  if (report.findings.length === 0) {
    lines.push(`> ✓ All ${report.invariants_checked.length} structural invariants pass.`);
  } else {
    lines.push(`## Findings`);
    lines.push("");
    const errors = report.findings.filter((f) => f.severity === "error");
    const warnings = report.findings.filter((f) => f.severity === "warning");
    if (errors.length > 0) {
      lines.push(`### Errors (${errors.length})`);
      lines.push("");
      for (const f of errors) {
        lines.push(`- **${f.invariant}** in \`${f.note_path}\`: ${f.message}`);
      }
      lines.push("");
    }
    if (warnings.length > 0) {
      lines.push(`### Warnings (${warnings.length})`);
      lines.push("");
      for (const f of warnings) {
        lines.push(`- **${f.invariant}** in \`${f.note_path}\`: ${f.message}`);
      }
      lines.push("");
    }
  }

  lines.push(`## Invariants checked`);
  lines.push("");
  for (const inv of report.invariants_checked) {
    lines.push(`- ${inv}`);
  }

  return lines.join("\n");
}
