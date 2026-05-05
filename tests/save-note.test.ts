/**
 * save-note tests.
 *
 * Verify routing per type, frontmatter shape, slug generation, and that
 * save-note never writes into Curator-owned folders (ownership boundary
 * is the load-bearing safety property).
 */

import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Config } from "../src/config.js";
import { saveNote } from "../src/kit/save-note.js";
import { makeCodeRepo, makeConfig, makeTmpDir, makeVaultRepo } from "./helpers.js";

let parent: string;
let codeRepo: string;
let vaultRepo: string;
let config: Config;

beforeEach(() => {
  parent = makeTmpDir();
  codeRepo = makeCodeRepo(parent);
  vaultRepo = makeVaultRepo(parent);
  config = makeConfig(parent, codeRepo, vaultRepo);
});

afterEach(() => {
  rmSync(parent, { recursive: true, force: true });
});

describe("kp save-note", () => {
  it("research notes go to Research/ within the project folder", () => {
    const result = saveNote(
      {
        type: "research",
        title: "JWT refresh edge cases",
        body: "Some findings.",
        timestampIso: "2026-05-04T10:00:00Z",
      },
      config,
    );
    expect(result.vaultRel).toBe(
      "01 Projects/TestProject/Research/2026-05-04-jwt-refresh-edge-cases.md",
    );
    expect(existsSync(result.path)).toBe(true);
  });

  it("decision notes go to Decisions/Manual/ — distinct from auto-generated ADR folder", () => {
    const result = saveNote(
      { type: "decision", title: "Use rotating refresh tokens", body: "Rationale.", timestampIso: "2026-05-04T10:00:00Z" },
      config,
    );
    expect(result.vaultRel).toBe(
      "01 Projects/TestProject/Decisions/Manual/2026-05-04-use-rotating-refresh-tokens.md",
    );
    // Critically: NOT in Decisions/ root, where Curator generates ADRs.
    expect(result.vaultRel).not.toMatch(/Decisions\/2026/);
  });

  it("snippet notes go to Snippets/", () => {
    const result = saveNote(
      { type: "snippet", title: "Bearer curl", body: "$ curl ...", timestampIso: "2026-05-04T10:00:00Z" },
      config,
    );
    expect(result.vaultRel).toBe("01 Projects/TestProject/Snippets/2026-05-04-bearer-curl.md");
  });

  it("meeting notes go to Meetings/", () => {
    const result = saveNote(
      { type: "meeting", title: "Q3 planning", body: "Topics.", timestampIso: "2026-05-04T10:00:00Z" },
      config,
    );
    expect(result.vaultRel).toBe("01 Projects/TestProject/Meetings/2026-05-04-q3-planning.md");
  });

  it("writing drafts go to 05 Writing/Drafts at the vault root, not the project folder", () => {
    const result = saveNote(
      {
        type: "writing",
        title: "Why I separate vault from repo",
        body: "Article body.",
        timestampIso: "2026-05-04T10:00:00Z",
      },
      config,
    );
    expect(result.vaultRel).toBe(
      "05 Writing/Drafts/2026-05-04-why-i-separate-vault-from-repo.md",
    );
    expect(result.vaultRel).not.toMatch(/01 Projects/);
  });

  it("frontmatter carries type, project, source, and tags", () => {
    const result = saveNote(
      { type: "research", title: "X", body: "Y", timestampIso: "2026-05-04T10:00:00Z" },
      config,
    );
    const content = readFileSync(result.path, "utf-8");
    expect(content).toContain("type: research");
    expect(content).toContain("project: TestProject");
    expect(content).toContain("source: claude-code-session");
    expect(content).toContain("tags: [kp-manual, research]");
    expect(content).toContain("# X");
    expect(content).toContain("Y");
  });

  it("slugifies titles aggressively (lowercase, alphanum + dash, max 60)", () => {
    const long = "A".repeat(80) + " final words";
    const result = saveNote(
      { type: "research", title: long, body: "x", timestampIso: "2026-05-04T10:00:00Z" },
      config,
    );
    // slug part is the long-a-thon truncated to 60 chars total slug length.
    const filename = path.basename(result.vaultRel);
    expect(filename.startsWith("2026-05-04-")).toBe(true);
    // Check the slug portion is at most 60 chars
    const slug = filename.replace(/^2026-05-04-/, "").replace(/\.md$/, "");
    expect(slug.length).toBeLessThanOrEqual(60);
  });

  it("falls back to 'untitled' when title produces an empty slug", () => {
    const result = saveNote(
      { type: "research", title: "!!!@@@$$$", body: "x", timestampIso: "2026-05-04T10:00:00Z" },
      config,
    );
    expect(result.vaultRel).toContain("untitled");
  });
});
