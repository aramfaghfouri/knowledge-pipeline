/**
 * session-summary hook tests.
 *
 * Verify the SessionEnd JSON is parsed correctly, the file lands in
 * 00 Inbox/Session Summaries, and the body includes the key fields.
 */

import { existsSync, readFileSync, rmSync } from "node:fs";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Config } from "../src/config.js";
import { writeSessionSummary } from "../src/kit/session-summary.js";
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

describe("kp session-summary", () => {
  it("writes a note to 00 Inbox/Session Summaries", () => {
    const result = writeSessionSummary(
      {
        session_id: "abc123de-uuid",
        cwd: "/tmp/repo",
        hook_event_name: "SessionEnd",
        reason: "user_quit",
        transcript_path: "/tmp/transcript.jsonl",
      },
      config,
      "2026-05-04T10:00:00.000Z",
    );
    expect(result.vaultRel.startsWith("00 Inbox/Session Summaries/")).toBe(true);
    expect(existsSync(result.path)).toBe(true);
  });

  it("includes session_id prefix in the filename", () => {
    const result = writeSessionSummary(
      { session_id: "abc12345-rest", cwd: "/x", hook_event_name: "SessionEnd", reason: "other", transcript_path: "" },
      config,
      "2026-05-04T10:00:00.000Z",
    );
    // Filename: 2026-05-04T10-00-00-000-abc12345.md (colons/dots replaced)
    expect(result.vaultRel).toContain("abc12345.md");
  });

  it("frontmatter carries session_id, reason, cwd", () => {
    const result = writeSessionSummary(
      { session_id: "sess-1", cwd: "/work/proj", hook_event_name: "SessionEnd", reason: "context_limit", transcript_path: "/tmp/t.jsonl" },
      config,
      "2026-05-04T10:00:00.000Z",
    );
    const content = readFileSync(result.path, "utf-8");
    expect(content).toContain("session_id: sess-1");
    expect(content).toContain("reason: context_limit");
    expect(content).toContain("cwd: '/work/proj'");
    expect(content).toContain("source: claude-code-hook");
  });

  it("body references the transcript path so an AI can read it later", () => {
    const result = writeSessionSummary(
      { session_id: "s", cwd: "/x", hook_event_name: "SessionEnd", reason: "other", transcript_path: "/tmp/special-transcript.jsonl" },
      config,
      "2026-05-04T10:00:00.000Z",
    );
    expect(readFileSync(result.path, "utf-8")).toContain("/tmp/special-transcript.jsonl");
  });

  it("tolerates missing fields by applying defaults", () => {
    // Hook protocol may shift; the parser uses .passthrough() and defaults.
    const result = writeSessionSummary({}, config, "2026-05-04T10:00:00.000Z");
    expect(existsSync(result.path)).toBe(true);
    const content = readFileSync(result.path, "utf-8");
    expect(content).toContain("session_id: unknown");
    expect(content).toContain("(unspecified)");
  });
});
