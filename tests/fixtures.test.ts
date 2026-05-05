/**
 * Fixture-loading smoke test.
 *
 * Verifies the hand-crafted JSON fixtures in `tests/fixtures/llm/` parse
 * and feed through the agents end-to-end. This is the proof that the
 * fixture format is right and that future recorded fixtures will work.
 */

import { rmSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Config } from "../src/config.js";
import { runChangeNarrator } from "../src/agents/change-narrator.js";
import { runDecisionDetect } from "../src/agents/decision-archaeologist.js";
import type { CommitContext } from "../src/agents/gitnexus-types.js";
import { runImpactMapper } from "../src/agents/impact-mapper.js";
import type { CommitMeta } from "../src/pipeline/messages.js";
import { makeCodeRepo, makeConfig, makeTmpDir, makeVaultRepo } from "./helpers.js";
import { loadFixture } from "./llm-mock.js";

const FIXTURES_DIR = path.resolve(__dirname, "fixtures", "llm");

let parent: string;
let config: Config;

beforeEach(() => {
  parent = makeTmpDir("kp-fix-");
  const code = makeCodeRepo(parent);
  const vault = makeVaultRepo(parent);
  config = makeConfig(parent, code, vault);
  Object.assign(config.agents as Record<string, unknown>, {
    impact_mapper: {
      model: "claude-sonnet-4-6",
      prompt: "impact_mapper.md",
      max_retries: 1,
      temperature: 0,
    },
    change_narrator: {
      model: "claude-sonnet-4-6",
      prompt: "change_narrator.md",
      max_retries: 1,
      temperature: 0,
    },
  });
});

afterEach(() => {
  rmSync(parent, { recursive: true, force: true });
});

const sampleContext: CommitContext = {
  sha: "abcd123",
  added_symbols: [
    {
      canonical_id: "sym:auth.verify",
      name: "verify",
      kind: "function",
      path: "src/auth.py",
      language: "python",
    },
  ],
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

const sampleMeta: CommitMeta = {
  sha: "abcd1234567890abcdef1234567890abcdef0123",
  sha_short: "abcd123",
  parent_shas: [],
  author_name: "T",
  author_email: "t@t",
  committer_name: "T",
  committer_email: "t@t",
  timestamp_iso: "2026-05-04T10:00:00Z",
  message_subject: "add auth verify",
  message_body: "",
  branch: "main",
  is_merge_commit: false,
  changed_files: [],
  additions_total: 1,
  deletions_total: 0,
  raw_diff_compressed: "",
};

describe("hand-crafted fixtures", () => {
  it("Impact Mapper add_new_module fixture loads and produces valid output", async () => {
    const client = loadFixture("impact_mapper", "add_new_module", FIXTURES_DIR);
    const result = await runImpactMapper(
      { context: sampleContext, existing_component_slugs: [], meta: sampleMeta },
      { config, client, configDir: process.cwd() },
    );
    expect(result.output.affected_components.length).toBe(1);
    expect(result.output.affected_components[0]!.purpose_label).toBe("auth-token-verification");
    expect(result.output.headline).toBe("Add token verification entry point");
    expect(result.output.risk_level).toBe("low");
  });

  it("Change Narrator add_new_module fixture produces valid output", async () => {
    const client = loadFixture("change_narrator", "add_new_module", FIXTURES_DIR);
    const result = await runChangeNarrator(
      { context: sampleContext, meta: sampleMeta, recent_prior_subjects: [] },
      { config, client, configDir: process.cwd() },
    );
    expect(result.output.headline).toBe("Introduce token verification");
    expect(result.output.body.length).toBeGreaterThan(100);
  });

  it("Decision Archaeologist detect fixture returns is_decision=false for trivial commit", async () => {
    // Inject the detect agent config so the runner finds it
    Object.assign(config.agents as Record<string, unknown>, {
      decision_archaeologist_detect: {
        model: "claude-haiku-4-5",
        prompt: "decision_archaeologist_detect.md",
        max_retries: 1,
        temperature: 0,
      },
    });
    const client = loadFixture(
      "decision_archaeologist_detect",
      "add_new_module",
      FIXTURES_DIR,
    );
    const result = await runDecisionDetect(
      { context: sampleContext, meta: sampleMeta },
      { config, client, configDir: process.cwd() },
    );
    expect(result.output.is_decision).toBe(false);
    expect(result.output.confidence).toBeLessThan(0.5);
    expect(result.output.rationale).toContain("Foundational");
  });

  it("loadFixture throws a helpful error when the fixture doesn't exist", () => {
    expect(() => loadFixture("nonexistent_agent", "nope", FIXTURES_DIR)).toThrow(
      /Fixture not found/,
    );
  });
});
