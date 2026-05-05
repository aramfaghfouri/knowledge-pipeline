/**
 * Worker E2E: summarize-then-hunk overflow strategy.
 *
 * Verifies that when a CommitContext has more symbols than the partition
 * target, the worker runs the Impact Mapper N times (once per partition)
 * and merges the outputs into a single ImpactReport.
 *
 * Critical assertions:
 *   - The mock Anthropic client receives N+2 calls (N for Mapper, 1 for
 *     Narrator, 1 for Decision detect — Narrator + Decision don't partition).
 *   - The resulting Commit note contains components from all partitions.
 *   - blast_radius_score is the max across partitions (not the average).
 */

import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Config } from "../src/config.js";
import { GitNexusStub } from "../src/agents/gitnexus-stub.js";
import type { CommitContext, GitNexusSymbol } from "../src/agents/gitnexus-types.js";
import type { Phase2Deps } from "../src/pipeline/worker.js";
import { PipelineWorker } from "../src/pipeline/worker.js";
import {
  gitCommitFile,
  makeCodeRepo,
  makeConfig,
  makeTmpDir,
  makeVaultRepo,
} from "./helpers.js";
import { MockAnthropicClient } from "./llm-mock.js";

let parent: string;
let codeRepo: string;
let vault: string;
let config: Config;

beforeEach(() => {
  parent = makeTmpDir("kp-sth-");
  codeRepo = makeCodeRepo(parent);
  vault = makeVaultRepo(parent);
  config = makeConfig(parent, codeRepo, vault);
  (config.gitnexus as { index_ready_timeout_seconds: number }).index_ready_timeout_seconds = 1;
  // Tiny partition target so a few symbols force splitting.
  config.budgets.impact_mapper_partition_target = 2;
  Object.assign(config.agents as Record<string, unknown>, {
    impact_mapper: { model: "claude-sonnet-4-6", prompt: "impact_mapper.md", max_retries: 1, temperature: 0 },
    change_narrator: { model: "claude-sonnet-4-6", prompt: "change_narrator.md", max_retries: 1, temperature: 0 },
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

function sym(id: string, p: string): GitNexusSymbol {
  return {
    canonical_id: id,
    name: id.split(":")[1] ?? id,
    kind: "function",
    path: p,
    language: "python",
  };
}

function bigContext(sha: string): CommitContext {
  // 6 symbols across 3 paths → 3 partitions of 2 symbols each (target = 2)
  return {
    sha,
    added_symbols: [
      sym("sym:auth.verify", "src/auth.py"),
      sym("sym:auth.refresh", "src/auth.py"),
      sym("sym:store.save", "src/store.py"),
      sym("sym:store.load", "src/store.py"),
      sym("sym:api.handler", "src/api.py"),
      sym("sym:api.middleware", "src/api.py"),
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

describe("Worker — summarize-then-hunk", () => {
  it("partitions oversized contexts and merges Impact Mapper outputs", async () => {
    const sha = gitCommitFile(codeRepo, "src/auth.py", "x = 1\n", "big change");
    const adapter = new GitNexusStub().registerReady(sha, bigContext(sha));

    // Use agent routing so parallel calls get the right responses.
    const client = new MockAnthropicClient().enableAgentRouting((req) => {
      const sys = req.system ?? "";
      if (sys.includes("# Impact Mapper")) return "impact_mapper";
      if (sys.includes("# Change Narrator")) return "change_narrator";
      if (sys.includes("Decision Archaeologist")) return "decision_archaeologist";
      return null;
    });

    // Mapper gets 3 responses (one per partition)
    client
      .pushForAgent("impact_mapper", "respond_with_structured_output", {
        affected_components: [
          {
            purpose_label: "auth",
            existing_match: null,
            summary: "Auth changes.",
            touched_paths: ["src/auth.py"],
            severity: 0.6,
          },
        ],
        blast_radius_score: 0.4,
        risk_level: "medium",
        headline: "Auth touched",
        notes: "",
      })
      .pushForAgent("impact_mapper", "respond_with_structured_output", {
        affected_components: [
          {
            purpose_label: "storage",
            existing_match: null,
            summary: "Storage changes.",
            touched_paths: ["src/store.py"],
            severity: 0.85,
          },
        ],
        blast_radius_score: 0.7,
        risk_level: "high",
        headline: "Storage rewritten",
        notes: "Large rewrite of storage layer.",
      })
      .pushForAgent("impact_mapper", "respond_with_structured_output", {
        affected_components: [
          {
            purpose_label: "api",
            existing_match: null,
            summary: "API surface modified.",
            touched_paths: ["src/api.py"],
            severity: 0.5,
          },
        ],
        blast_radius_score: 0.3,
        risk_level: "low",
        headline: "API tweaks",
        notes: "",
      })
      // Narrator: 1 call
      .pushForAgent("change_narrator", "respond_with_structured_output", {
        headline: "Cross-cutting refactor",
        body: "This commit reworked authentication, storage, and API layers in a coordinated change. The storage rewrite is the most significant piece, with downstream implications for auth and API surface area.",
        suggested_links: [],
      })
      // Decision detect: 1 call
      .pushForAgent("decision_archaeologist", "respond_with_structured_output", {
        is_decision: false,
        confidence: 0.2,
        rationale: "Implementation detail.",
      });

    const deps: Phase2Deps = { client, gitNexusAdapter: adapter, configDir: codeRepo };
    const worker = new PipelineWorker(config, deps);
    const r = await worker.runForShaAsync(sha, codeRepo);

    expect(r.ok).toBe(true);
    if (client.calls.length !== 5) {
      console.error("DEBUG call count:", client.calls.length);
      console.error("DEBUG telemetry:", JSON.stringify(r.telemetry?.map((t) => ({ agent: t.agent, outcome: t.outcome })), null, 2));
    }
    // 3 Mapper + 1 Narrator + 1 Decision = 5 calls
    expect(client.calls.length).toBe(5);

    // Verify the merged ImpactReport has all 3 components
    const commitDir = path.join(vault, "01 Projects/TestProject/Commits");
    const commitFile = readdirSync(commitDir)[0]!;
    const commitContent = readFileSync(path.join(commitDir, commitFile), "utf-8");
    expect(commitContent).toContain("auth");
    expect(commitContent).toContain("storage");
    expect(commitContent).toContain("api");
    // Max blast radius = 0.7 (from storage partition)
    expect(commitContent).toContain("0.70");
    // Highest risk level wins → "high" (from storage)
    expect(commitContent).toContain("high");

    // Component notes for all 3 should exist
    const compDir = path.join(vault, "01 Projects/TestProject/Architecture/Components");
    const compFiles = readdirSync(compDir);
    expect(compFiles.some((f) => f.startsWith("auth-"))).toBe(true);
    expect(compFiles.some((f) => f.startsWith("storage-"))).toBe(true);
    expect(compFiles.some((f) => f.startsWith("api-"))).toBe(true);
  });

  it("uses single Mapper call when context fits under partition target", async () => {
    config.budgets.impact_mapper_partition_target = 100; // never partitions
    const sha = gitCommitFile(codeRepo, "src/auth.py", "x = 1\n", "small change");
    const adapter = new GitNexusStub().registerReady(sha, bigContext(sha));

    const client = new MockAnthropicClient().enableAgentRouting((req) => {
      const sys = req.system ?? "";
      if (sys.includes("# Impact Mapper")) return "impact_mapper";
      if (sys.includes("# Change Narrator")) return "change_narrator";
      if (sys.includes("Decision Archaeologist")) return "decision_archaeologist";
      return null;
    });

    client
      .pushForAgent("impact_mapper", "respond_with_structured_output", {
        affected_components: [
          {
            purpose_label: "auth",
            existing_match: null,
            summary: "Tiny auth change.",
            touched_paths: ["src/auth.py"],
            severity: 0.3,
          },
        ],
        blast_radius_score: 0.2,
        risk_level: "low",
        headline: "Small change",
        notes: "",
      })
      .pushForAgent("change_narrator", "respond_with_structured_output", {
        headline: "Small change",
        body: "Tiny adjustment to authentication module that should have minimal blast radius across the rest of the codebase.",
        suggested_links: [],
      })
      .pushForAgent("decision_archaeologist", "respond_with_structured_output", {
        is_decision: false,
        confidence: 0.1,
        rationale: "Trivial.",
      });

    const deps: Phase2Deps = { client, gitNexusAdapter: adapter, configDir: codeRepo };
    const worker = new PipelineWorker(config, deps);
    const r = await worker.runForShaAsync(sha, codeRepo);

    expect(r.ok).toBe(true);
    // 1 Mapper + 1 Narrator + 1 Decision = 3 calls (no partitioning)
    expect(client.calls.length).toBe(3);
  });
});
