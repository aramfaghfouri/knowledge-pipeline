import { describe, expect, it } from "vitest";

import {
  ChangedFileSchema,
  CommitNoteSchema,
  CommonFrontmatterSchema,
  ComponentNoteSchema,
  DecisionNoteSchema,
  KP_SCHEMA_VERSION,
  RiskNoteSchema,
  commitNoteRelativePath,
  componentNoteRelativePath,
  decisionNoteRelativePath,
} from "../src/models/index.js";

const TS = "2026-05-03T12:00:00.000Z";

function fm(kp_type: "commit" | "component" | "decision" | "risk" | "dependency" | "dashboard" | "call-graph", sha = "abc1234") {
  return {
    kp_type,
    project: "Demo",
    created: TS,
    updated: TS,
    generated_for_sha: sha,
  };
}

describe("CommonFrontmatter", () => {
  it("applies default schema and version", () => {
    const parsed = CommonFrontmatterSchema.parse(fm("commit"));
    expect(parsed.kp_schema_version).toBe(KP_SCHEMA_VERSION);
    expect(parsed.kp_version).toBe(1);
    expect(parsed.generated_by).toBe("knowledge-pipeline");
  });

  it("rejects extra fields (strict)", () => {
    expect(() =>
      CommonFrontmatterSchema.parse({ ...fm("commit"), bogus: "extra" }),
    ).toThrow();
  });
});

describe("CommitNote", () => {
  it("accepts a minimal Phase-1 note", () => {
    const note = CommitNoteSchema.parse({
      frontmatter: fm("commit"),
      sha: "abc1234567890",
      sha_short: "abc1234",
      author_name: "A",
      author_email: "a@b",
      committer_name: "A",
      committer_email: "a@b",
      timestamp_iso: "2026-05-03T12:00:00+00:00",
      message_subject: "hello",
    });
    expect(note.headline).toBeNull();
    expect(note.narrative_body).toBeNull();
    expect(note.affected_components).toEqual([]);
    expect(commitNoteRelativePath(note)).toBe("Commits/2026-05-03-abc1234.md");
  });

  it("clamps blast_radius_score to [0, 1]", () => {
    expect(() =>
      CommitNoteSchema.parse({
        frontmatter: fm("commit"),
        sha: "x",
        sha_short: "x",
        author_name: "A",
        author_email: "a@b",
        committer_name: "A",
        committer_email: "a@b",
        timestamp_iso: "t",
        message_subject: "s",
        blast_radius_score: 1.5,
      }),
    ).toThrow();
  });
});

describe("ChangedFile", () => {
  it("rejects unknown change_type", () => {
    expect(() =>
      ChangedFileSchema.parse({ path: "a", change_type: "X" }),
    ).toThrow();
  });
});

describe("ComponentNote", () => {
  it("defaults status=active and produces correct path", () => {
    const note = ComponentNoteSchema.parse({
      frontmatter: fm("component"),
      slug: "auth",
      display_name: "Auth",
      first_seen_sha: "abc",
      last_changed_sha: "abc",
    });
    expect(note.status).toBe("active");
    expect(componentNoteRelativePath(note)).toBe("Architecture/Components/auth.md");
  });
});

describe("DecisionNote", () => {
  it("zero-pads the ADR number in the path", () => {
    const note = DecisionNoteSchema.parse({
      frontmatter: fm("decision"),
      number: 7,
      slug: "use-jwt",
      title: "Use JWT",
      context: "c",
      decision: "d",
      consequences: "cons",
      origin_commit: "Commits/2026-05-03-abc1234",
    });
    expect(decisionNoteRelativePath(note)).toBe("Decisions/0007-use-jwt.md");
    expect(note.confidence).toBe(1.0);
    expect(note.status).toBe("draft");
  });

  it("clamps confidence to [0, 1]", () => {
    expect(() =>
      DecisionNoteSchema.parse({
        frontmatter: fm("decision"),
        number: 1,
        slug: "x",
        title: "t",
        context: "c",
        decision: "d",
        consequences: "c",
        origin_commit: "x",
        confidence: 2.0,
      }),
    ).toThrow();
  });
});

describe("RiskNote", () => {
  it("applies sensible defaults", () => {
    const note = RiskNoteSchema.parse({
      frontmatter: fm("risk"),
      slug: "r",
      title: "t",
      description: "d",
      origin_commit: "Commits/abc",
    });
    expect(note.severity).toBe("medium");
    expect(note.status).toBe("open");
    expect(note.mitigation_log).toEqual([]);
  });
});
