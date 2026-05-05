/**
 * Component builder tests.
 *
 * The slug-resolution logic is the locked component-identity strategy
 * mid-session. Tests cover: new component creation, update via
 * existing_match, slug stability across refactors.
 */

import { describe, expect, it } from "vitest";

import {
  buildComponentNotes,
  buildEnrichedCommitNote,
  type ExistingComponent,
  makeComponentSlug,
} from "../src/pipeline/builders/component.js";
import type { CommitMeta } from "../src/pipeline/messages.js";

const baseMeta: CommitMeta = {
  sha: "01abcdef0123456789abcdef0123456789abcdef",
  sha_short: "01abcde",
  parent_shas: ["00000000000000000000000000000000000abcdef"],
  author_name: "Tester",
  author_email: "t@t",
  committer_name: "Tester",
  committer_email: "t@t",
  timestamp_iso: "2026-05-04T10:00:00Z",
  branch: "main",
  is_merge_commit: false,
  message_subject: "add auth-token-refresh logic",
  message_body: "",
  changed_files: [],
  additions_total: 0,
  deletions_total: 0,
  raw_diff_compressed: "",
};

describe("makeComponentSlug", () => {
  it("produces lowercase, dash-separated, sha-suffixed slugs", () => {
    expect(makeComponentSlug("Auth Token Refresh", "01abcdef0123")).toBe("auth-token-refresh-01abcde");
  });

  it("collapses non-alphanum runs to single dashes and trims edges", () => {
    expect(makeComponentSlug("  payment_processing!! ", "f1f1f1f1f1f1")).toBe(
      "payment-processing-f1f1f1f",
    );
  });

  it("produces a fallback slug when label is empty after sanitization", () => {
    expect(makeComponentSlug("!!!", "abc1234567")).toBe("component-abc1234");
  });

  it("caps the base label at 60 chars before the sha suffix", () => {
    const long = "x".repeat(80);
    const slug = makeComponentSlug(long, "deadbeefcafe");
    expect(slug.length).toBeLessThanOrEqual(60 + 1 + 7);
  });
});

describe("buildComponentNotes", () => {
  const noExisting = new Map<string, ExistingComponent>();

  it("creates a new component when existing_match is null", () => {
    const built = buildComponentNotes({
      meta: baseMeta,
      projectName: "TestProject",
      affected: [
        {
          purpose_label: "auth-token-refresh",
          existing_match: null,
          summary: "Adds token refresh logic.",
          touched_paths: ["src/auth.py"],
          severity: 0.6,
        },
      ],
      existing: noExisting,
    });

    expect(built.length).toBe(1);
    expect(built[0]!.action).toBe("create");
    expect(built[0]!.note.slug).toBe("auth-token-refresh-01abcde");
    expect(built[0]!.note.first_seen_sha).toBe(baseMeta.sha);
    expect(built[0]!.note.last_changed_sha).toBe(baseMeta.sha);
    expect(built[0]!.note.recent_commit_links).toEqual(["Commits/2026-05-04-01abcde"]);
    expect(built[0]!.note.display_name).toBe("Auth Token Refresh");
  });

  it("updates an existing component when existing_match points to one in the map", () => {
    const existing = new Map<string, ExistingComponent>([
      [
        "auth-token-refresh-aaaaaaa",
        {
          slug: "auth-token-refresh-aaaaaaa",
          display_name: "Auth Token Refresh",
          purpose: "Old purpose text.",
          first_seen_sha: "aaaaaaa1234567890abcdef",
          recent_commit_links: ["Commits/2026-04-01-old1234"],
          human_override_slug: false,
        },
      ],
    ]);

    const built = buildComponentNotes({
      meta: baseMeta,
      projectName: "TestProject",
      affected: [
        {
          purpose_label: "auth-token-refresh",
          existing_match: "auth-token-refresh-aaaaaaa",
          summary: "Adds support for audience claims.",
          touched_paths: ["src/auth.py"],
          severity: 0.5,
        },
      ],
      existing,
    });

    expect(built[0]!.action).toBe("update");
    expect(built[0]!.note.slug).toBe("auth-token-refresh-aaaaaaa"); // preserved
    expect(built[0]!.note.first_seen_sha).toBe("aaaaaaa1234567890abcdef"); // preserved
    expect(built[0]!.note.last_changed_sha).toBe(baseMeta.sha); // updated
    expect(built[0]!.note.purpose).toBe("Adds support for audience claims."); // updated
    expect(built[0]!.note.recent_commit_links[0]).toBe("Commits/2026-05-04-01abcde");
    expect(built[0]!.note.recent_commit_links[1]).toBe("Commits/2026-04-01-old1234");
  });

  it("handles multiple affected components in one commit", () => {
    const built = buildComponentNotes({
      meta: baseMeta,
      projectName: "P",
      affected: [
        { purpose_label: "auth", existing_match: null, summary: "A", touched_paths: [], severity: 0.5 },
        { purpose_label: "billing", existing_match: null, summary: "B", touched_paths: [], severity: 0.5 },
      ],
      existing: noExisting,
    });
    expect(built.length).toBe(2);
    expect(built.map((b) => b.note.slug)).toEqual(["auth-01abcde", "billing-01abcde"]);
  });

  it("falls back to creating a new component when existing_match is set but not found in map", () => {
    // This protects against stale Impact Mapper output (the cached existing
    // slug list may be stale by the time Curator runs).
    const built = buildComponentNotes({
      meta: baseMeta,
      projectName: "P",
      affected: [
        {
          purpose_label: "ghost",
          existing_match: "ghost-zzzzzzz", // doesn't exist
          summary: "x",
          touched_paths: [],
          severity: 0.5,
        },
      ],
      existing: noExisting,
    });
    expect(built[0]!.action).toBe("create");
    expect(built[0]!.note.slug).toBe("ghost-01abcde");
  });

  it("dedupes the recent_commit_links and caps at 10 entries", () => {
    const old = Array.from({ length: 12 }, (_, i) => `Commits/2026-04-${String(i + 1).padStart(2, "0")}-old${i}`);
    const existing = new Map<string, ExistingComponent>([
      [
        "x-aaaaaaa",
        {
          slug: "x-aaaaaaa",
          display_name: "X",
          purpose: "p",
          first_seen_sha: "aaaaaaa",
          recent_commit_links: old,
          human_override_slug: false,
        },
      ],
    ]);
    const built = buildComponentNotes({
      meta: baseMeta,
      projectName: "P",
      affected: [
        {
          purpose_label: "x",
          existing_match: "x-aaaaaaa",
          summary: "y",
          touched_paths: [],
          severity: 0.5,
        },
      ],
      existing,
    });
    expect(built[0]!.note.recent_commit_links.length).toBe(10);
    expect(built[0]!.note.recent_commit_links[0]).toBe("Commits/2026-05-04-01abcde");
  });
});

describe("buildEnrichedCommitNote", () => {
  it("populates Phase 2 fields from impact + narrative", () => {
    const note = buildEnrichedCommitNote({
      meta: baseMeta,
      projectName: "TestProject",
      impact: {
        affected_components: [],
        blast_radius_score: 0.4,
        risk_level: "medium",
        headline: "fallback headline",
        notes: "",
      },
      narrative: {
        headline: "Refactor authentication for audience claims",
        body: "The commit introduced support for audience claims in the verifier.",
        suggested_links: [],
      },
      components: [],
      decisionSlug: null,
    });

    expect(note.headline).toBe("Refactor authentication for audience claims"); // narrator wins
    expect(note.narrative_body).toBe(
      "The commit introduced support for audience claims in the verifier.",
    );
    expect(note.blast_radius_score).toBe(0.4);
    expect(note.risk_level).toBe("medium");
  });

  it("falls back to Impact Mapper headline when narrator is null", () => {
    const note = buildEnrichedCommitNote({
      meta: baseMeta,
      projectName: "TP",
      impact: {
        affected_components: [],
        blast_radius_score: 0,
        risk_level: "low",
        headline: "impact headline",
        notes: "",
      },
      narrative: null,
      components: [],
      decisionSlug: null,
    });
    expect(note.headline).toBe("impact headline");
    expect(note.narrative_body).toBe(null);
  });

  it("maps critical risk to high (Commit note schema is 3-level)", () => {
    const note = buildEnrichedCommitNote({
      meta: baseMeta,
      projectName: "TP",
      impact: {
        affected_components: [],
        blast_radius_score: 1,
        risk_level: "critical",
        headline: "crit",
        notes: "",
      },
      narrative: null,
      components: [],
      decisionSlug: null,
    });
    expect(note.risk_level).toBe("high");
  });

  it("links to component notes via wikilink targets", () => {
    const note = buildEnrichedCommitNote({
      meta: baseMeta,
      projectName: "TP",
      impact: {
        affected_components: [],
        blast_radius_score: 0,
        risk_level: "low",
        headline: "x",
        notes: "",
      },
      narrative: null,
      components: [
        {
          note: {
            frontmatter: {
              kp_version: 1,
              kp_type: "component",
              kp_schema_version: 1,
              project: "TP",
              created: "2026-05-04T10:00:00Z",
              updated: "2026-05-04T10:00:00Z",
              generated_by: "kp",
              generated_for_sha: baseMeta.sha,
              tags: [],
            },
            slug: "auth-01abcde",
            display_name: "Auth",
            purpose: "",
            public_surface: [],
            internal_dependencies: [],
            external_dependencies: [],
            recent_commit_links: [],
            open_risk_links: [],
            status: "active",
            first_seen_sha: baseMeta.sha,
            last_changed_sha: baseMeta.sha,
          },
          action: "create",
        },
      ],
      decisionSlug: null,
    });
    expect(note.affected_components).toEqual(["Architecture/Components/auth-01abcde"]);
  });
});
