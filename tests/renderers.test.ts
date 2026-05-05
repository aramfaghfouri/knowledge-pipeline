import { describe, expect, it } from "vitest";

import {
  CallGraphNoteSchema,
  CommitNoteSchema,
  ComponentNoteSchema,
  DashboardNoteSchema,
  DecisionNoteSchema,
  DependencyNoteSchema,
  RiskNoteSchema,
} from "../src/models/index.js";
import { parseFrontmatter, render, renderFrontmatter } from "../src/renderers/index.js";

const TS = "2026-05-03T12:00:00.000Z";
const fm = (kp_type: string) => ({
  kp_type,
  project: "P",
  created: TS,
  updated: TS,
  generated_for_sha: "abc",
});

describe("frontmatter round-trip", () => {
  it("render then parse returns the original dict", () => {
    const data = { kp_type: "commit", tags: ["a", "b"], n: 1 };
    const rendered = renderFrontmatter(data);
    const [parsed, body] = parseFrontmatter(rendered + "body text\n");
    expect(parsed).toEqual(data);
    expect(body).toBe("body text\n");
  });

  it("passes through content without frontmatter", () => {
    const [parsed, body] = parseFrontmatter("# just a header\n");
    expect(parsed).toEqual({});
    expect(body).toBe("# just a header\n");
  });
});

describe("commit rendering", () => {
  function buildCommit(overrides: Record<string, unknown> = {}) {
    return CommitNoteSchema.parse({
      frontmatter: fm("commit"),
      sha: "abc1234567890",
      sha_short: "abc1234",
      parent_shas: ["fed5678"],
      author_name: "A",
      author_email: "a@b",
      committer_name: "A",
      committer_email: "a@b",
      timestamp_iso: "2026-05-03T12:00:00+00:00",
      message_subject: "hello",
      changed_files: [
        { path: "src/a.py", change_type: "M", additions: 10, deletions: 2 },
      ],
      additions_total: 10,
      deletions_total: 2,
      ...overrides,
    });
  }

  it("renders Phase-1 minimal note with placeholders", () => {
    const out = render(buildCommit());
    expect(out).toContain("# hello");
    expect(out).toContain("`abc1234`");
    expect(out).toContain("narrative pending"); // Phase 2 placeholder
    expect(out).toContain("blast radius and risk not computed");
    expect(out).toContain("- `M` `src/a.py` (+10/-2)");
  });

  it("renders rename arrow when rename_from is set", () => {
    const out = render(
      buildCommit({
        changed_files: [
          {
            path: "src/new.py",
            change_type: "R",
            additions: 0,
            deletions: 0,
            rename_from: "src/old.py",
          },
        ],
      }),
    );
    expect(out).toContain("`src/old.py` → `src/new.py`");
  });

  it("renders Phase-2 fields when populated", () => {
    const out = render(
      buildCommit({
        headline: "Custom headline",
        narrative_body: "A multi-paragraph story.",
        affected_components: ["Architecture/Components/auth"],
        blast_radius_score: 0.42,
        risk_level: "medium",
      }),
    );
    expect(out).toContain("# Custom headline");
    expect(out).toContain("A multi-paragraph story.");
    expect(out).toContain("[[Architecture/Components/auth]]");
    expect(out).toContain("0.42");
    expect(out).toContain("medium");
  });

  it("is deterministic for identical input", () => {
    expect(render(buildCommit())).toBe(render(buildCommit()));
  });
});

describe("component rendering", () => {
  it("renders minimal component note", () => {
    const note = ComponentNoteSchema.parse({
      frontmatter: fm("component"),
      slug: "auth",
      display_name: "Authentication",
      first_seen_sha: "abc1234",
      last_changed_sha: "def5678",
      public_surface: ["login", "logout"],
      recent_commit_links: ["Commits/2026-05-03-abc1234"],
    });
    const out = render(note);
    expect(out).toContain("# Authentication");
    expect(out).toContain("`auth`");
    expect(out).toContain("- `login`");
    expect(out).toContain("- [[Commits/2026-05-03-abc1234]]");
  });
});

describe("decision rendering", () => {
  it("renders zero-padded number and confidence", () => {
    const note = DecisionNoteSchema.parse({
      frontmatter: fm("decision"),
      number: 3,
      slug: "rotating-refresh-tokens",
      title: "Use rotating refresh tokens",
      context: "JWT refresh has edge cases.",
      decision: "Rotate refresh tokens.",
      consequences: "Less replay risk.",
      origin_commit: "Commits/2026-05-03-abc1234",
      confidence: 0.85,
    });
    const out = render(note);
    expect(out).toContain("# 0003. Use rotating refresh tokens");
    expect(out).toContain("Confidence: 0.85");
    expect(out).toContain("[[Commits/2026-05-03-abc1234]]");
  });
});

describe("risk rendering", () => {
  it("renders severity, status, and components", () => {
    const note = RiskNoteSchema.parse({
      frontmatter: fm("risk"),
      slug: "dangling-import",
      title: "Dangling import",
      description: "Removed symbol still imported.",
      origin_commit: "Commits/abc",
      severity: "high",
      affected_components: ["Architecture/Components/auth"],
    });
    const out = render(note);
    expect(out).toContain("# Dangling import");
    expect(out).toContain("**high**");
    expect(out).toContain("[[Architecture/Components/auth]]");
  });
});

describe("dependency rendering", () => {
  it("renders version history", () => {
    const note = DependencyNoteSchema.parse({
      frontmatter: fm("dependency"),
      name: "pydantic",
      current_version: "2.0",
      why_introduced: "Schema validation.",
      version_history: [
        {
          version: "2.0",
          introduced_at_sha: "abc1234",
          introduced_at_iso: "2026-05-03",
        },
      ],
    });
    const out = render(note);
    expect(out).toContain("# pydantic");
    expect(out).toContain("**2.0**");
    expect(out).toContain("Schema validation.");
  });
});

describe("dashboard rendering", () => {
  it("renders at-a-glance counts", () => {
    const note = DashboardNoteSchema.parse({
      frontmatter: fm("dashboard"),
      project_name: "P",
      commit_count: 5,
      component_count: 3,
      last_commit: {
        sha_short: "abc1234",
        headline: "hello",
        timestamp_iso: "2026-05-03T12:00:00+00:00",
        link: "01 Projects/P/Commits/abc1234",
      },
    });
    const out = render(note);
    expect(out).toContain("# P — current state");
    expect(out).toContain("Commits indexed: **5**");
    expect(out).toContain("abc1234");
  });
});

describe("call-graph rendering", () => {
  it("renders Mermaid block", () => {
    const note = CallGraphNoteSchema.parse({
      frontmatter: fm("call-graph"),
      flow_slug: "auth",
      flow_name: "Auth flow",
      description: "Login lifecycle.",
      mermaid_diagram: "graph TD\n  A --> B",
      narrative: "Step by step.",
    });
    const out = render(note);
    expect(out).toContain("```mermaid");
    expect(out).toContain("graph TD");
    expect(out).toContain("Step by step.");
  });
});
