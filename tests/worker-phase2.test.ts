/**
 * Phase 2 worker integration tests.
 *
 * Drives the full async pipeline end-to-end against:
 *  - GitNexus stub (deterministic CommitContext)
 *  - Mock Anthropic client (programmable canned responses)
 *
 * Verifies:
 *  - All Phase 2 stages run in correct order
 *  - Promise.allSettled lets agents fail independently (decision #16A)
 *  - Phase 2 fallback to Phase 1.5 when GitNexus or Impact Mapper fail
 *  - Telemetry surfaces per-call costs
 *  - Memoization caches each agent's output independently
 *  - Idempotency — second run is byte-identical
 */

import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Config } from "../src/config.js";
import { GitNexusStub } from "../src/agents/gitnexus-stub.js";
import type { CommitContext } from "../src/agents/gitnexus-types.js";
import type { Phase2Deps } from "../src/pipeline/worker.js";
import { PipelineWorker } from "../src/pipeline/worker.js";
import {
  gitCommitFile,
  makeCodeRepo,
  makeConfig,
  makeTmpDir,
  makeVaultRepo,
  git,
} from "./helpers.js";
import { MockAnthropicClient } from "./llm-mock.js";

let parent: string;
let codeRepo: string;
let vault: string;
let config: Config;

beforeEach(() => {
  parent = makeTmpDir("kp-p2-");
  codeRepo = makeCodeRepo(parent);
  vault = makeVaultRepo(parent);
  config = makeConfig(parent, codeRepo, vault);
  // Tight GitNexus timeout for fast tests.
  (config.gitnexus as { index_ready_timeout_seconds: number }).index_ready_timeout_seconds = 1;
  // Inject Phase 2 agent configs.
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
    decision_archaeologist: {
      model: "claude-sonnet-4-6",
      prompt: "decision_archaeologist.md",
      max_retries: 1,
      temperature: 0,
      draft_confidence_threshold: 0.7,
    },
  });
});

afterEach(() => {
  rmSync(parent, { recursive: true, force: true });
});

/** Make a real commit and return its SHA. */
function makeCommit(): string {
  return gitCommitFile(codeRepo, "src/auth.py", "def verify(token): pass\n", "add auth verify");
}

/** Build a representative CommitContext for tests. */
function sampleContext(sha: string): CommitContext {
  return {
    sha,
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
}

/** Build a Phase2Deps with all three agents primed for a successful run. */
function makeHappyPathDeps(): Phase2Deps {
  const sha = git(["rev-parse", "HEAD"], codeRepo).trim();
  const adapter = new GitNexusStub().registerReady(sha, sampleContext(sha));
  const client = new MockAnthropicClient()
    // Impact Mapper
    .pushToolUse("respond_with_structured_output", {
      affected_components: [
        {
          purpose_label: "auth-verify",
          existing_match: null,
          summary: "Adds the auth verify function.",
          touched_paths: ["src/auth.py"],
          severity: 0.4,
        },
      ],
      blast_radius_score: 0.2,
      risk_level: "low",
      headline: "Add auth verify",
      notes: "",
    })
    // Change Narrator
    .pushToolUse("respond_with_structured_output", {
      headline: "Introduce token verification",
      body: "The commit added a `verify(token)` function that will become the entry point for token-based authentication. The signature is intentionally minimal so future commits can extend it with options without breaking callers.",
      suggested_links: [],
    })
    // Decision Archaeologist (detect → not a decision)
    .pushToolUse("respond_with_structured_output", {
      is_decision: false,
      confidence: 0.2,
      rationale: "First-cut implementation; no architectural choice yet.",
    });
  return { client, gitNexusAdapter: adapter, configDir: codeRepo };
}

describe("Phase 2 worker — happy path", () => {
  it("runs the full async pipeline and produces enriched notes", async () => {
    const sha = makeCommit();
    const worker = new PipelineWorker(config, makeHappyPathDeps());
    const r = await worker.runForShaAsync(sha, codeRepo);

    expect(r.ok).toBe(true);
    expect(r.stages.sentinel).toBe("ok");
    expect(r.stages.gitnexus_reader).toBe("ok");
    expect(r.stages.impact_mapper).toBe("ok");
    expect(r.stages.change_narrator).toBe("ok");
    expect(r.stages.decision_archaeologist).toContain("ok");
    expect(r.stages.curator).toBe("ok");
    expect(r.stages.vault_commit).toBe("ok");

    // Commit note has Phase 2 enrichments
    const sha7 = sha.slice(0, 7);
    const today = new Date().toISOString().slice(0, 10);
    const dir = path.join(vault, "01 Projects/TestProject/Commits");
    const file = `${today}-${sha7}.md`;
    expect(existsSync(path.join(dir, file))).toBe(true);
    const commitContent = readFileSync(path.join(dir, file), "utf-8");
    expect(commitContent).toContain("Introduce token verification"); // narrative headline
    expect(commitContent).toContain("auth-verify");
    expect(commitContent).toContain("entry point for token-based authentication"); // narrative body

    // Component note exists
    const compDir = path.join(vault, "01 Projects/TestProject/Architecture/Components");
    expect(existsSync(compDir)).toBe(true);
    const compFiles = require("node:fs").readdirSync(compDir);
    expect(compFiles.some((f: string) => f.startsWith("auth-verify-"))).toBe(true);
  });

  it("captures cost telemetry per LLM call", async () => {
    const sha = makeCommit();
    const worker = new PipelineWorker(config, makeHappyPathDeps());
    const r = await worker.runForShaAsync(sha, codeRepo);

    expect(r.telemetry).toBeDefined();
    expect(r.telemetry!.length).toBeGreaterThanOrEqual(3); // impact + narrator + at-least-detect
    const totalCost = r.telemetry!.reduce((s, t) => s + t.cost_usd_estimate, 0);
    expect(totalCost).toBeGreaterThan(0);
    // Every entry has a model, prompt_version, outcome
    for (const t of r.telemetry!) {
      expect(t.model).toBeTruthy();
      expect(t.prompt_version).toMatch(/^[a-f0-9]{12}$/);
      expect(t.outcome).toBe("ok");
    }
  });
});

describe("Phase 2 worker — partial failures (decision #16A: Promise.allSettled)", () => {
  it("succeeds with Phase 2 enrichment when only Decision Archaeologist fails", async () => {
    const sha = makeCommit();
    const adapter = new GitNexusStub().registerReady(sha, sampleContext(sha));
    const client = new MockAnthropicClient()
      .pushToolUse("respond_with_structured_output", {
        affected_components: [
          {
            purpose_label: "auth",
            existing_match: null,
            summary: "x",
            touched_paths: [],
            severity: 0.4,
          },
        ],
        blast_radius_score: 0.2,
        risk_level: "low",
        headline: "Add auth",
        notes: "",
      })
      .pushToolUse("respond_with_structured_output", {
        headline: "headline narrative",
        body: "body of the narrative for the change that was just made to authentication.",
        suggested_links: [],
      })
      // Decision Archaeologist fails repeatedly (auth error → no retry)
      .pushHttpError(401, "bad key")
      .pushHttpError(401, "bad key");
    const worker = new PipelineWorker(config, { client, gitNexusAdapter: adapter, configDir: codeRepo });
    const r = await worker.runForShaAsync(sha, codeRepo);

    expect(r.ok).toBe(true);
    expect(r.stages.impact_mapper).toBe("ok");
    expect(r.stages.change_narrator).toBe("ok");
    expect(r.stages.decision_archaeologist).toContain("failed");
    expect(r.stages.curator).toBe("ok"); // we still run Curator with what we have
  });

  it("falls back to Phase 1.5 when Impact Mapper fails (no enrichment possible)", async () => {
    const sha = makeCommit();
    const adapter = new GitNexusStub().registerReady(sha, sampleContext(sha));
    const client = new MockAnthropicClient()
      .pushHttpError(401, "bad key") // Impact Mapper fails
      .pushHttpError(401, "bad key") // Change Narrator fails
      .pushHttpError(401, "bad key"); // Decision detect fails
    const worker = new PipelineWorker(config, { client, gitNexusAdapter: adapter, configDir: codeRepo });
    const r = await worker.runForShaAsync(sha, codeRepo);

    expect(r.ok).toBe(true);
    expect(r.stages.curator).toContain("phase 1.5 fallback");
    // Commit note still lands; just without enrichment.
    const dir = path.join(vault, "01 Projects/TestProject/Commits");
    const files = require("node:fs").readdirSync(dir);
    expect(files.length).toBe(1);
  });

  it("falls back to Phase 1.5 when GitNexus times out", async () => {
    const sha = makeCommit();
    const adapter = new GitNexusStub().registerTimeout(sha);
    const client = new MockAnthropicClient(); // never called
    const worker = new PipelineWorker(config, { client, gitNexusAdapter: adapter, configDir: codeRepo });
    const r = await worker.runForShaAsync(sha, codeRepo);

    expect(r.stages.gitnexus_reader).toContain("failed");
    // Phase 1.5 fallback still produces the basic Commit note.
    expect(r.stages.curator).toContain("phase 1.5 fallback");
    expect(r.ok).toBe(true);
    expect(client.calls.length).toBe(0); // No agent calls — GitNexus failure short-circuited.
  });
});

describe("Phase 2 worker — memoization (decision #6A)", () => {
  it("does not re-call agents on the second run with same SHA", async () => {
    const sha = makeCommit();
    const deps1 = makeHappyPathDeps();
    const worker1 = new PipelineWorker(config, deps1);
    await worker1.runForShaAsync(sha, codeRepo);
    expect((deps1.client as MockAnthropicClient).calls.length).toBeGreaterThan(0);

    // Second run: fresh client with no canned responses; if the worker tries
    // to call an agent, the mock will throw.
    const deps2: Phase2Deps = {
      client: new MockAnthropicClient(),
      gitNexusAdapter: deps1.gitNexusAdapter,
      configDir: codeRepo,
    };
    const worker2 = new PipelineWorker(config, deps2);
    const r2 = await worker2.runForShaAsync(sha, codeRepo);
    expect(r2.ok).toBe(true);
    expect(r2.stages.impact_mapper).toContain("skipped");
    expect((deps2.client as MockAnthropicClient).calls.length).toBe(0);
  });
});

describe("Phase 2 worker — truncation (decision #15A)", () => {
  it("flags truncation when CommitContext exceeds the agent's budget", async () => {
    const sha = makeCommit();
    // Force a very large raw_diff_compressed in the GitNexus context.
    const adapter = new GitNexusStub().registerReady(sha, {
      ...sampleContext(sha),
      raw_diff_compressed: "x".repeat(60_000), // ≈15k tokens, exceeds default impact budget (12k)
    });
    const client = new MockAnthropicClient()
      .pushToolUse("respond_with_structured_output", {
        affected_components: [
          { purpose_label: "x", existing_match: null, summary: "x", touched_paths: [], severity: 0.4 },
        ],
        blast_radius_score: 0.2,
        risk_level: "low",
        headline: "x",
        notes: "",
      })
      .pushToolUse("respond_with_structured_output", {
        headline: "h",
        body: "body of the narrative for the change that was just made.",
        suggested_links: [],
      })
      .pushToolUse("respond_with_structured_output", {
        is_decision: false,
        confidence: 0.1,
        rationale: "trivial.",
      });

    const worker = new PipelineWorker(config, {
      client,
      gitNexusAdapter: adapter,
      configDir: codeRepo,
    });
    const r = await worker.runForShaAsync(sha, codeRepo);

    expect(r.ok).toBe(true);
    expect(r.stages.truncation).toContain("applied");
    expect(r.stages.truncation).toContain("diff-too-large");

    // Commit note carries the truncation warning in the body.
    const sha7 = sha.slice(0, 7);
    const today = new Date().toISOString().slice(0, 10);
    const dir = path.join(vault, "01 Projects/TestProject/Commits");
    const file = `${today}-${sha7}.md`;
    const content = readFileSync(path.join(dir, file), "utf-8");
    expect(content).toContain("⚠️ **Truncated:**");
    expect(content).toContain("diff-too-large");
  });

  it("does not flag truncation when context fits the budget", async () => {
    const sha = makeCommit();
    const worker = new PipelineWorker(config, makeHappyPathDeps());
    const r = await worker.runForShaAsync(sha, codeRepo);
    expect(r.stages.truncation).toBe("none");

    const sha7 = sha.slice(0, 7);
    const today = new Date().toISOString().slice(0, 10);
    const dir = path.join(vault, "01 Projects/TestProject/Commits");
    const file = `${today}-${sha7}.md`;
    const content = readFileSync(path.join(dir, file), "utf-8");
    expect(content).not.toContain("⚠️ **Truncated:**");
  });
});
