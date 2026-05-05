/**
 * Markdown rendering for note types.
 *
 * Each note type has a dedicated render function. Public `render(note)`
 * dispatches by `kp_type`. Output is deterministic — identical input
 * yields byte-identical output (modulo timestamps that the caller controls).
 */

import type {
  AnyNote,
  CallGraphNote,
  CommitNote,
  ComponentNote,
  DashboardNote,
  DecisionNote,
  DependencyNote,
  RiskNote,
  TrailNote,
} from "../models/index.js";
import { renderFrontmatter } from "./frontmatter.js";

/** Format an Obsidian wikilink. Strips `.md` extension if present. */
export function wikilink(target: string): string {
  const stripped = target.endsWith(".md") ? target.slice(0, -3) : target;
  return `[[${stripped}]]`;
}

function bulletList(items: string[], placeholder = "_(none)_"): string {
  if (items.length === 0) return placeholder;
  return items.map((item) => `- ${item}`).join("\n");
}

function frontmatterDict(note: AnyNote): Record<string, unknown> {
  // The note's frontmatter is already a plain object thanks to Zod.
  return { ...note.frontmatter };
}

// ---------- Per-type renderers ----------

function renderCommit(note: CommitNote): string {
  const fm = renderFrontmatter(frontmatterDict(note));
  const headline = note.headline ?? note.message_subject;

  const filesLines: string[] = [];
  for (const cf of note.changed_files) {
    const change = `\`${cf.change_type}\``;
    if (cf.rename_from !== null) {
      filesLines.push(
        `- ${change} \`${cf.rename_from}\` → \`${cf.path}\` (+${cf.additions}/-${cf.deletions})`,
      );
    } else {
      filesLines.push(`- ${change} \`${cf.path}\` (+${cf.additions}/-${cf.deletions})`);
    }
  }
  const filesBlock = filesLines.length > 0 ? filesLines.join("\n") : "_(no files)_";

  const affected =
    note.affected_components.length > 0
      ? note.affected_components.map((c) => `- ${wikilink(c)}`).join("\n")
      : "_(unknown — Phase 2 will populate)_";

  const decisions =
    note.decision_links.length > 0
      ? note.decision_links.map((d) => `- ${wikilink(d)}`).join("\n")
      : "_(none)_";
  const risks =
    note.risk_links.length > 0
      ? note.risk_links.map((r) => `- ${wikilink(r)}`).join("\n")
      : "_(none)_";
  const related =
    note.related_commit_links.length > 0
      ? note.related_commit_links.map((c) => `- ${wikilink(c)}`).join("\n")
      : "_(none)_";

  const riskLine =
    note.blast_radius_score !== null && note.risk_level !== null
      ? `**Blast radius:** ${note.blast_radius_score.toFixed(2)}  **Risk level:** ${note.risk_level}`
      : "_(blast radius and risk not computed — pipeline ran in Phase 1.5 mode without LLM enrichment)_";

  const parents =
    note.parent_shas.length === 0
      ? "_(none — initial commit)_"
      : note.parent_shas.map((p) => `\`${p.slice(0, 7)}\``).join(", ");

  const body = `# ${headline}

> \`${note.sha_short}\` by **${note.author_name}** on ${note.timestamp_iso}

## Commit metadata

- **Full SHA:** \`${note.sha}\`
- **Parent SHAs:** ${parents}
- **Author:** ${note.author_name} <${note.author_email}>
- **Committer:** ${note.committer_name} <${note.committer_email}>
- **Branch:** ${note.branch ?? "_(unknown)_"}
- **Merge commit:** ${note.is_merge_commit ? "yes" : "no"}
- **Files changed:** ${note.changed_files.length} (+${note.additions_total} / -${note.deletions_total})

## Subject

${note.message_subject}

## Message body

${note.message_body || "_(no body)_"}

## Narrative

${note.narrative_body ?? "_(narrative pending — Phase 2 will populate via Change Narrator)_"}

## Impact

${riskLine}

### Affected components

${affected}${
  note.truncated
    ? `\n\n> ⚠️ **Truncated:** ${note.truncation_reason ?? "agent context exceeded budget"}. The narrative may be less complete than usual; Vault Auditor will flag this for review.`
    : ""
}

## Decisions made

${decisions}

## Risks introduced

${risks}

## Related prior commits

${related}

## Files changed

${filesBlock}
`;
  return fm + body;
}

function renderComponent(note: ComponentNote): string {
  const fm = renderFrontmatter(frontmatterDict(note));
  const body = `# ${note.display_name}

> Component slug: \`${note.slug}\` · Status: **${note.status}**

## Purpose

${note.purpose || "_(purpose not yet established)_"}

## Public surface

${bulletList(note.public_surface.map((s) => `\`${s}\``))}

## Internal dependencies

${bulletList(note.internal_dependencies.map(wikilink))}

## External dependencies

${bulletList(note.external_dependencies.map(wikilink))}

## Recent changes

${bulletList(note.recent_commit_links.map(wikilink))}

## Open risks

${bulletList(note.open_risk_links.map(wikilink))}

## Provenance

- **First seen at:** \`${note.first_seen_sha.slice(0, 7)}\`
- **Last changed at:** \`${note.last_changed_sha.slice(0, 7)}\`
`;
  return fm + body;
}

function renderDecision(note: DecisionNote): string {
  const fm = renderFrontmatter(frontmatterDict(note));
  const supersededBy = note.superseded_by !== null ? wikilink(note.superseded_by) : "_(none)_";
  const supersedes =
    note.supersedes.length > 0 ? note.supersedes.map((d) => `- ${wikilink(d)}`).join("\n") : "_(none)_";

  const padded = String(note.number).padStart(4, "0");
  const body = `# ${padded}. ${note.title}

> Status: **${note.status}** · Confidence: ${note.confidence.toFixed(2)} · Origin: ${wikilink(note.origin_commit)}

## Context

${note.context}

## Decision

${note.decision}

## Consequences

${note.consequences}

## Superseded by

${supersededBy}

## Supersedes

${supersedes}
`;
  return fm + body;
}

function renderRisk(note: RiskNote): string {
  const fm = renderFrontmatter(frontmatterDict(note));
  const affected = bulletList(note.affected_components.map(wikilink));
  const logLines = note.mitigation_log.map((entry) => {
    const commitRef = entry.commit_sha !== null ? ` · \`${entry.commit_sha.slice(0, 7)}\`` : "";
    return `- **${entry.timestamp_iso}**${commitRef}: ${entry.note}`;
  });
  const mitLog = logLines.length > 0 ? logLines.join("\n") : "_(none)_";

  const body = `# ${note.title}

> Severity: **${note.severity}** · Status: **${note.status}** · Origin: ${wikilink(note.origin_commit)}

## Description

${note.description}

## Affected components

${affected}

## Mitigation log

${mitLog}
`;
  return fm + body;
}

function renderDependency(note: DependencyNote): string {
  const fm = renderFrontmatter(frontmatterDict(note));
  const historyLines = note.version_history.map((v) => {
    const noteSuffix = v.note ? ` · ${v.note}` : "";
    return `- **${v.version}** introduced at \`${v.introduced_at_sha.slice(0, 7)}\` (${v.introduced_at_iso})${noteSuffix}`;
  });
  const history = historyLines.length > 0 ? historyLines.join("\n") : "_(no history recorded)_";
  const usedBy = bulletList(note.used_by_components.map(wikilink));

  const body = `# ${note.name}

> Current version: **${note.current_version}** · Status: **${note.status}**

## Why introduced

${note.why_introduced || "_(unknown)_"}

## Version history

${history}

## Used by components

${usedBy}
`;
  return fm + body;
}

function renderDashboard(note: DashboardNote): string {
  const fm = renderFrontmatter(frontmatterDict(note));

  const last =
    note.last_commit !== null
      ? `\`${note.last_commit.sha_short}\` — ${note.last_commit.headline} (${note.last_commit.timestamp_iso})`
      : "_(no commits yet)_";

  const recentLines = note.recent_commits.map(
    (c) => `- \`${c.sha_short}\` — [${c.headline}](${c.link}) · ${c.timestamp_iso}`,
  );
  const recent = recentLines.length > 0 ? recentLines.join("\n") : "_(no recent commits)_";

  const riskLines = note.highest_risk_components.map(
    (r) =>
      `- ${wikilink(r.component_link)} — ${r.recent_change_count} recent changes, avg blast ${r.avg_blast_radius.toFixed(2)}`,
  );
  const risk = riskLines.length > 0 ? riskLines.join("\n") : "_(no high-risk components)_";

  const drafts = bulletList(note.draft_decision_links.map(wikilink));

  const body = `# ${note.project_name} — current state

## At a glance

- Commits indexed: **${note.commit_count}**
- Components tracked: **${note.component_count}**
- Open risks: **${note.open_risk_count}**
- Draft decisions: **${note.draft_decision_count}**
- Last commit: ${last}

## Recent activity

${recent}

## Highest-risk areas

${risk}

## Draft decisions awaiting review

${drafts}

## Audit status

${note.last_audit_summary}
`;
  return fm + body;
}

function renderCallGraph(note: CallGraphNote): string {
  const fm = renderFrontmatter(frontmatterDict(note));
  const components = bulletList(note.referenced_components.map(wikilink));
  const cypherBlock = note.cypher_source
    ? `\n\`\`\`cypher\n${note.cypher_source}\n\`\`\`\n`
    : "_(none)_";

  const body = `# ${note.flow_name}

> Flow slug: \`${note.flow_slug}\`

## Description

${note.description}

## Diagram

\`\`\`mermaid
${note.mermaid_diagram}
\`\`\`

## Narrative

${note.narrative}

## Referenced components

${components}

## Cypher source

${cypherBlock}
`;
  return fm + body;
}

// ---------- Dispatcher ----------

function renderTrail(note: TrailNote): string {
  const fm = renderFrontmatter(frontmatterDict(note));

  // Group entries by date for readable rendering. Iteration order
  // preserves insertion order (newest first because entries arrive that way).
  const byDate = new Map<string, typeof note.entries>();
  for (const entry of note.entries) {
    const list = byDate.get(entry.date_iso) ?? [];
    list.push(entry);
    byDate.set(entry.date_iso, list);
  }

  const sections: string[] = [];
  for (const [date, entries] of byDate) {
    const lines: string[] = [`### ${date}`, ""];
    for (const e of entries) {
      const filesSummary =
        e.vault_files_changed.length > 0
          ? `\n  - vault changes: ${e.vault_files_changed.map((f) => `\`${f}\``).join(", ")}`
          : "";
      lines.push(
        `- \`${e.vault_sha_short}\` → ${wikilink(e.commit_note_link)} · code \`${e.code_sha_short}\` — ${e.subject}${filesSummary}`,
      );
    }
    sections.push(lines.join("\n"));
  }

  const sectionsRendered = sections.length > 0 ? sections.join("\n\n") : "_(no recent activity)_";

  const body = `# ${note.project_name} — recent activity

> Vault git history, regenerated each commit. Window: last **${note.window}** (${note.entry_count} commits).
>
> For *current state*, query \`.kp/metadata.sqlite\` or read the \`Architecture/Components/\` folder.
> For *how we got here*, see this trail or run \`git log\` directly in the vault root.
> For details on any commit, follow the linked Commit note.

## Recent activity

${sectionsRendered}

## Older history

For commits older than ${note.window}, run \`git log\` in the vault root.
`;
  return fm + body;
}

export function render(note: AnyNote): string {
  switch (note.frontmatter.kp_type) {
    case "commit":
      return renderCommit(note as CommitNote);
    case "component":
      return renderComponent(note as ComponentNote);
    case "decision":
      return renderDecision(note as DecisionNote);
    case "risk":
      return renderRisk(note as RiskNote);
    case "dependency":
      return renderDependency(note as DependencyNote);
    case "dashboard":
      return renderDashboard(note as DashboardNote);
    case "call-graph":
      return renderCallGraph(note as CallGraphNote);
    case "trail":
      return renderTrail(note as TrailNote);
  }
}
