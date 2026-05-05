/**
 * Phase 3 builder tests — Decision, Risk, Dependency.
 *
 * The builders are pure functions; tests cover slug generation, status
 * mapping, supersession detection, and update vs create paths.
 */

import { describe, expect, it } from "vitest";

import { buildDecisionNote, makeDecisionSlug } from "../src/pipeline/builders/decision.js";
import {
  buildDependencyNotes,
  type ExistingDependency,
} from "../src/pipeline/builders/dependency.js";
import { buildRiskNotes } from "../src/pipeline/builders/risk.js";
import type { CommitContext } from "../src/agents/gitnexus-types.js";
import type { CommitMeta } from "../src/pipeline/messages.js";

const meta: CommitMeta = {
  sha: "01abcdef0123456789abcdef0123456789abcdef",
  sha_short: "01abcde",
  parent_shas: [],
  author_name: "T",
  author_email: "t@t",
  committer_name: "T",
  committer_email: "t@t",
  timestamp_iso: "2026-05-04T10:00:00Z",
  branch: "main",
  is_merge_commit: false,
  message_subject: "switch to event sourcing",
  message_body: "After weeks of debate we replaced CRUD with event sourcing.",
  changed_files: [],
  additions_total: 0,
  deletions_total: 0,
  raw_diff_compressed: "",
};

describe("makeDecisionSlug", () => {
  it("lowercases, dasherizes, trims to 60 chars", () => {
    expect(makeDecisionSlug("Adopt rotating refresh tokens")).toBe(
      "adopt-rotating-refresh-tokens",
    );
    expect(makeDecisionSlug("WAY too long " + "x".repeat(100)).length).toBeLessThanOrEqual(60);
  });

  it("falls back to 'decision' on empty input", () => {
    expect(makeDecisionSlug("!!!")).toBe("decision");
  });
});

describe("buildDecisionNote", () => {
  it("creates a Decision note from a draft", () => {
    const result = buildDecisionNote({
      meta,
      projectName: "TestProject",
      draft: {
        title: "Adopt event sourcing",
        status: "proposed",
        context: "We had a CRUD-based system and outgrew it.",
        decision: "Replace CRUD with an event-sourced architecture.",
        rationale: "Event sourcing gives us audit logs for free and matches our audit-heavy domain.",
        consequences: "Higher initial complexity but better long-term auditability.",
        related_links: [],
      },
      next_number: 1,
      confidence: 0.85,
      existing_decision_slugs: [],
    });
    expect(result.note.number).toBe(1);
    expect(result.note.slug).toBe("adopt-event-sourcing");
    expect(result.note.status).toBe("draft"); // proposed → draft
    expect(result.note.confidence).toBe(0.85);
    expect(result.note.context).toContain("CRUD-based system");
    expect(result.note.context).toContain("Rationale"); // rationale folded in
    expect(result.note.context).toContain("audit logs");
    expect(result.note.origin_commit).toBe(meta.sha);
    expect(result.supersedes_existing).toEqual([]);
  });

  it("maps status correctly", () => {
    const draft = {
      title: "x",
      context: "x".repeat(60),
      decision: "x".repeat(20),
      rationale: "x".repeat(60),
      consequences: "x".repeat(20),
      related_links: [],
    };
    expect(
      buildDecisionNote({
        meta,
        projectName: "P",
        draft: { ...draft, status: "deprecated" },
        next_number: 1,
        confidence: 1,
        existing_decision_slugs: [],
      }).note.status,
    ).toBe("superseded");
    expect(
      buildDecisionNote({
        meta,
        projectName: "P",
        draft: { ...draft, status: "accepted" },
        next_number: 1,
        confidence: 1,
        existing_decision_slugs: [],
      }).note.status,
    ).toBe("accepted");
  });

  it("detects supersession when related_links includes an existing slug", () => {
    const result = buildDecisionNote({
      meta,
      projectName: "P",
      draft: {
        title: "Adopt event sourcing",
        status: "proposed",
        context: "Reverses our prior decision to use CRUD.",
        decision: "Replace CRUD with event sourcing.",
        rationale: "Audit logs.",
        consequences: "Higher complexity.",
        related_links: ["Decisions/0001-use-crud-storage"],
      },
      next_number: 2,
      confidence: 0.9,
      existing_decision_slugs: ["0001-use-crud-storage"],
    });
    expect(result.supersedes_existing).toEqual(["0001-use-crud-storage"]);
    expect(result.note.supersedes).toEqual(["0001-use-crud-storage"]);
  });

  it("uses commit timestamp for created/updated (idempotency)", () => {
    const r = buildDecisionNote({
      meta,
      projectName: "P",
      draft: {
        title: "x",
        status: "proposed",
        context: "x".repeat(60),
        decision: "x".repeat(20),
        rationale: "x".repeat(60),
        consequences: "x".repeat(20),
        related_links: [],
      },
      next_number: 1,
      confidence: 1,
      existing_decision_slugs: [],
    });
    expect(r.note.frontmatter.created).toBe("2026-05-04T10:00:00.000Z");
    expect(r.note.frontmatter.updated).toBe(r.note.frontmatter.created);
  });
});

describe("buildRiskNotes", () => {
  it("emits a Risk for each component with severity >= 0.8", () => {
    const risks = buildRiskNotes({
      meta,
      projectName: "P",
      impact: {
        affected_components: [
          { purpose_label: "auth", existing_match: null, summary: "broke auth", touched_paths: [], severity: 0.9 },
          { purpose_label: "logging", existing_match: null, summary: "tweak", touched_paths: [], severity: 0.2 },
        ],
        blast_radius_score: 0.4,
        risk_level: "medium",
        headline: "h",
        notes: "",
      },
      built_component_slugs: ["auth-01abcde", "logging-01abcde"],
    });
    expect(risks.length).toBe(1);
    expect(risks[0]!.note.severity).toBe("high");
    expect(risks[0]!.note.slug).toBe("auth-01abcde");
    expect(risks[0]!.note.title).toContain("auth");
  });

  it("emits a project-level Risk for very high blast-radius commits", () => {
    const risks = buildRiskNotes({
      meta,
      projectName: "P",
      impact: {
        affected_components: [],
        blast_radius_score: 0.85,
        risk_level: "critical",
        headline: "big change",
        notes: "Many callers affected.",
      },
      built_component_slugs: [],
    });
    expect(risks.length).toBe(1);
    expect(risks[0]!.note.slug).toBe("commit-01abcde");
    expect(risks[0]!.note.severity).toBe("high"); // critical → high
  });

  it("emits no Risk when severity is low and blast radius is moderate", () => {
    const risks = buildRiskNotes({
      meta,
      projectName: "P",
      impact: {
        affected_components: [
          { purpose_label: "x", existing_match: null, summary: "x", touched_paths: [], severity: 0.3 },
        ],
        blast_radius_score: 0.4,
        risk_level: "low",
        headline: "x",
        notes: "",
      },
      built_component_slugs: ["x-01abcde"],
    });
    expect(risks.length).toBe(0);
  });

  it("does not double-emit when component-level and project-level rules both fire on same slug", () => {
    // Component severity high AND blast radius high — should still produce
    // distinct slugs (component is "auth-01abcde", project is "commit-01abcde")
    const risks = buildRiskNotes({
      meta,
      projectName: "P",
      impact: {
        affected_components: [
          { purpose_label: "auth", existing_match: null, summary: "x", touched_paths: [], severity: 0.95 },
        ],
        blast_radius_score: 0.9,
        risk_level: "critical",
        headline: "x",
        notes: "",
      },
      built_component_slugs: ["auth-01abcde"],
    });
    // One component-level, one project-level; both kept.
    expect(risks.length).toBe(2);
    const slugs = risks.map((r) => r.note.slug);
    expect(slugs).toContain("auth-01abcde");
    expect(slugs).toContain("commit-01abcde");
  });
});

describe("buildDependencyNotes", () => {
  const baseContext: CommitContext = {
    sha: meta.sha,
    added_symbols: [],
    modified_symbols: [],
    removed_symbols: [],
    renames: [],
    signature_changes: [],
    inbound_callers: [],
    outbound_callees: [],
    new_imports: [],
    removed_imports: [],
    raw_diff_compressed: null,
  };

  it("creates a Dependency for each new_import", () => {
    const builds = buildDependencyNotes({
      meta,
      projectName: "P",
      context: { ...baseContext, new_imports: ["redis", "boto3"] },
      existing: new Map(),
      built_component_slugs: ["x-01abcde"],
    });
    expect(builds.length).toBe(2);
    expect(builds.map((b) => b.action)).toEqual(["create", "create"]);
    expect(builds[0]!.note.name).toBe("redis");
    expect(builds[0]!.note.status).toBe("active");
    expect(builds[0]!.note.version_history.length).toBe(1);
    expect(builds[0]!.note.version_history[0]!.introduced_at_sha).toBe(meta.sha);
  });

  it("updates an existing Dependency on re-introduction", () => {
    const existing = new Map<string, ExistingDependency>([
      [
        "redis",
        {
          name: "redis",
          current_version: "5.0.0",
          status: "removed",
          version_history: [
            { version: "5.0.0", introduced_at_sha: "old", introduced_at_iso: "2025-01-01", note: "" },
          ],
          used_by_components: [],
        },
      ],
    ]);
    const builds = buildDependencyNotes({
      meta,
      projectName: "P",
      context: { ...baseContext, new_imports: ["redis"] },
      existing,
      built_component_slugs: ["cache-01abcde"],
    });
    expect(builds.length).toBe(1);
    expect(builds[0]!.action).toBe("update");
    expect(builds[0]!.note.status).toBe("active"); // resurrected
    expect(builds[0]!.note.version_history.length).toBe(2); // newer first
    expect(builds[0]!.note.version_history[0]!.introduced_at_sha).toBe(meta.sha);
  });

  it("marks an existing Dependency as removed when in removed_imports", () => {
    const existing = new Map<string, ExistingDependency>([
      [
        "boto3",
        {
          name: "boto3",
          current_version: "1.30.0",
          status: "active",
          version_history: [],
          used_by_components: [],
        },
      ],
    ]);
    const builds = buildDependencyNotes({
      meta,
      projectName: "P",
      context: { ...baseContext, removed_imports: ["boto3"] },
      existing,
      built_component_slugs: [],
    });
    expect(builds.length).toBe(1);
    expect(builds[0]!.action).toBe("update");
    expect(builds[0]!.note.status).toBe("removed");
  });

  it("ignores removed_imports for unknown deps (no double-bookkeeping)", () => {
    const builds = buildDependencyNotes({
      meta,
      projectName: "P",
      context: { ...baseContext, removed_imports: ["never-seen"] },
      existing: new Map(),
      built_component_slugs: [],
    });
    expect(builds.length).toBe(0);
  });
});
