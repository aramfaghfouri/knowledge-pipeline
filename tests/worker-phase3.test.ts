/**
 * Phase 3 worker E2E tests.
 *
 * Verifies that the worker, given a "decision-worthy" commit with high
 * severity and new imports, produces all the expected note types: Commit,
 * Component, Decision, Risk, Dependency.
 */

import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
  parent = makeTmpDir("kp-p3-");
  codeRepo = makeCodeRepo(parent);
  vault = makeVaultRepo(parent);
  config = makeConfig(parent, codeRepo, vault);
  (config.gitnexus as { index_ready_timeout_seconds: number }).index_ready_timeout_seconds = 1;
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

function makeCommit(): string {
  return gitCommitFile(codeRepo, "src/store.py", "class EventStore: pass\n", "switch to event sourcing");
}

function highSeverityContext(sha: string): CommitContext {
  return {
    sha,
    added_symbols: [
      { canonical_id: "sym:store.EventStore", name: "EventStore", kind: "class", path: "src/store.py", language: "python" },
    ],
    modified_symbols: [],
    removed_symbols: [
      { canonical_id: "sym:store.CRUDStore", name: "CRUDStore", kind: "class", path: "src/store.py", language: "python" },
    ],
    renames: [],
    signature_changes: [],
    inbound_callers: [],
    outbound_callees: [],
    new_imports: ["eventsourcing", "redis"],
    removed_imports: [],
    raw_diff_compressed: null,
  };
}

/** Build deps where Decision Archaeologist produces a high-confidence draft. */
function makeDecisionDeps(sha: string): Phase2Deps {
  const adapter = new GitNexusStub().registerReady(sha, highSeverityContext(sha));
  const client = new MockAnthropicClient()
    // Impact Mapper — high severity component
    .pushToolUse("respond_with_structured_output", {
      affected_components: [
        {
          purpose_label: "event-store",
          existing_match: null,
          summary: "Replaces CRUDStore with EventStore.",
          touched_paths: ["src/store.py"],
          severity: 0.9,
        },
      ],
      blast_radius_score: 0.8,
      risk_level: "high",
      headline: "Switch to event sourcing",
      notes: "Breaking storage change.",
    })
    // Change Narrator
    .pushToolUse("respond_with_structured_output", {
      headline: "Switch storage layer to event sourcing",
      body: "The commit removed CRUDStore in favor of an event-sourced architecture, replacing the in-place mutations with append-only event logs that downstream consumers project into materialized views as needed. This adds operational complexity but unlocks audit-log generation for free, which the audit-heavy domain requires.",
      suggested_links: [],
    })
    // Decision Archaeologist detect — yes, ADR-worthy, high confidence
    .pushToolUse("respond_with_structured_output", {
      is_decision: true,
      confidence: 0.92,
      rationale: "Storage architecture replacement.",
    })
    // Decision Archaeologist draft
    .pushToolUse("respond_with_structured_output", {
      title: "Adopt event sourcing for the storage layer",
      status: "proposed",
      context: "We had a CRUD-based system and the audit-heavy domain demanded full history.",
      decision: "Replace CRUDStore with an event-sourced EventStore.",
      rationale: "Event sourcing gives us audit logs for free and matches our audit-heavy domain requirements.",
      consequences: "Higher initial complexity but better long-term auditability and the ability to project new views from history.",
      related_links: [],
    });
  return { client, gitNexusAdapter: adapter, configDir: codeRepo };
}

describe("Phase 3 worker — Decision/Risk/Dependency notes", () => {
  it("produces all five enriched note types for a decision-worthy commit", async () => {
    const sha = makeCommit();
    const sha7 = sha.slice(0, 7);
    const worker = new PipelineWorker(config, makeDecisionDeps(sha));
    const r = await worker.runForShaAsync(sha, codeRepo);

    expect(r.ok).toBe(true);

    // Commit note exists
    const commitDir = path.join(vault, "01 Projects/TestProject/Commits");
    const commitFiles = readdirSync(commitDir).filter((f) => f.endsWith(".md"));
    expect(commitFiles.length).toBe(1);
    expect(commitFiles[0]).toContain(sha7);

    // Component note exists
    const compDir = path.join(vault, "01 Projects/TestProject/Architecture/Components");
    const compFiles = readdirSync(compDir);
    expect(compFiles.some((f) => f.startsWith("event-store-"))).toBe(true);

    // Decision note exists with status=draft and number=1
    const decDir = path.join(vault, "01 Projects/TestProject/Decisions");
    expect(existsSync(decDir)).toBe(true);
    const decFiles = readdirSync(decDir);
    expect(decFiles.length).toBe(1);
    expect(decFiles[0]).toMatch(/^0001-adopt-event-sourcing/);
    const decContent = readFileSync(path.join(decDir, decFiles[0]!), "utf-8");
    expect(decContent).toContain("Status: **draft**");
    expect(decContent).toContain("Adopt event sourcing");

    // Risk note exists (severity 0.9 + blast_radius 0.8)
    const riskDir = path.join(vault, "01 Projects/TestProject/Risks");
    expect(existsSync(riskDir)).toBe(true);
    const riskFiles = readdirSync(riskDir);
    expect(riskFiles.length).toBeGreaterThanOrEqual(1);
    // Component-level risk
    expect(riskFiles.some((f) => f.startsWith("event-store-"))).toBe(true);

    // Dependency notes exist
    const depDir = path.join(vault, "01 Projects/TestProject/Dependencies");
    expect(existsSync(depDir)).toBe(true);
    const depFiles = readdirSync(depDir);
    expect(depFiles.some((f) => f === "eventsourcing.md")).toBe(true);
    expect(depFiles.some((f) => f === "redis.md")).toBe(true);

    // Commit note links to the Decision
    const commitContent = readFileSync(path.join(commitDir, commitFiles[0]!), "utf-8");
    expect(commitContent).toContain("0001-adopt-event-sourcing");
  });

  it("does not produce a Decision note when detect-pass says no", async () => {
    const sha = makeCommit();
    const adapter = new GitNexusStub().registerReady(sha, highSeverityContext(sha));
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
        headline: "minor change",
        body: "Small refactor with no architectural significance whatsoever as the commit body explains in detail.",
        suggested_links: [],
      })
      .pushToolUse("respond_with_structured_output", {
        is_decision: false,
        confidence: 0.1,
        rationale: "Pure refactor.",
      });
    const worker = new PipelineWorker(config, { client, gitNexusAdapter: adapter, configDir: codeRepo });
    const r = await worker.runForShaAsync(sha, codeRepo);
    expect(r.ok).toBe(true);

    // No Decision note
    const decDir = path.join(vault, "01 Projects/TestProject/Decisions");
    const exists = existsSync(decDir);
    if (exists) {
      const files = readdirSync(decDir);
      expect(files.length).toBe(0);
    }
  });

  it("Decision numbering increments across commits", async () => {
    // First commit: produces 0001
    const sha1 = makeCommit();
    const w1 = new PipelineWorker(config, makeDecisionDeps(sha1));
    await w1.runForShaAsync(sha1, codeRepo);

    // Force a metadata index rebuild so the second worker sees the first decision
    const { MetadataIndex } = await import("../src/vault/metadata-index.js");
    const { metadataDbPath } = await import("../src/config.js");
    const idx = new MetadataIndex(metadataDbPath(config));
    idx.rebuild(config.vault.path, config.vault.project_folder);
    idx.close();

    // Second commit
    writeFileSync(path.join(codeRepo, "src/cache.py"), "class Cache: pass\n", "utf-8");
    git(["add", "."], codeRepo);
    git(["commit", "-q", "-m", "add cache layer"], codeRepo);
    const sha2 = git(["rev-parse", "HEAD"], codeRepo).trim();

    const w2 = new PipelineWorker(config, makeDecisionDeps(sha2));
    await w2.runForShaAsync(sha2, codeRepo);

    const decFiles = readdirSync(path.join(vault, "01 Projects/TestProject/Decisions")).sort();
    expect(decFiles.length).toBe(2);
    expect(decFiles[0]).toMatch(/^0001-/);
    expect(decFiles[1]).toMatch(/^0002-/);
  });

  it("supersession side-effect patches the predecessor's superseded_by field", async () => {
    // First commit lands decision 0001.
    const sha1 = makeCommit();
    const w1 = new PipelineWorker(config, makeDecisionDeps(sha1));
    await w1.runForShaAsync(sha1, codeRepo);

    // Rebuild index so the second commit sees the first decision.
    const { MetadataIndex } = await import("../src/vault/metadata-index.js");
    const { metadataDbPath } = await import("../src/config.js");
    const idx = new MetadataIndex(metadataDbPath(config));
    idx.rebuild(config.vault.path, config.vault.project_folder);
    idx.close();

    // Second commit: a decision that supersedes the first via related_links.
    writeFileSync(path.join(codeRepo, "src/v2.py"), "class V2: pass\n", "utf-8");
    git(["add", "."], codeRepo);
    git(["commit", "-q", "-m", "rethink the storage layer"], codeRepo);
    const sha2 = git(["rev-parse", "HEAD"], codeRepo).trim();

    // Build a decision-deps where the draft references decision 0001
    const adapter = new GitNexusStub().registerReady(sha2, highSeverityContext(sha2));
    const client = new MockAnthropicClient()
      .pushToolUse("respond_with_structured_output", {
        affected_components: [
          {
            purpose_label: "event-store-v2",
            existing_match: null,
            summary: "Replaces the v1 event store with a more scalable design.",
            touched_paths: ["src/v2.py"],
            severity: 0.85,
          },
        ],
        blast_radius_score: 0.7,
        risk_level: "high",
        headline: "Storage rethink v2",
        notes: "",
      })
      .pushToolUse("respond_with_structured_output", {
        headline: "Replace event store with v2 architecture",
        body: "The commit introduced a v2 event store that replaces the original event-sourced storage with a horizontally-shardable design.",
        suggested_links: [],
      })
      .pushToolUse("respond_with_structured_output", {
        is_decision: true,
        confidence: 0.9,
        rationale: "Replaces the previous storage decision.",
      })
      .pushToolUse("respond_with_structured_output", {
        title: "Replace event store with v2",
        status: "proposed",
        context: "Decision 0001 established event sourcing. Operationally this scaled poorly past N writes/sec.",
        decision: "Replace event sourcing with a horizontally-shardable v2 store.",
        rationale: "v2 retains audit logs while removing the throughput bottleneck.",
        consequences: "Migration of existing event streams; downtime window required.",
        related_links: ["Decisions/0001-adopt-event-sourcing"],
      });

    const w2 = new PipelineWorker(config, { client, gitNexusAdapter: adapter, configDir: codeRepo });
    const r2 = await w2.runForShaAsync(sha2, codeRepo);
    expect(r2.ok).toBe(true);

    const decDir = path.join(vault, "01 Projects/TestProject/Decisions");
    const decFiles = readdirSync(decDir).sort();
    expect(decFiles.length).toBe(2);

    // The new decision (0002) records `supersedes: [0001-adopt-event-sourcing]`
    // The renderer puts this in a "## Supersedes" body section as a wikilink.
    const newContent = readFileSync(path.join(decDir, decFiles[1]!), "utf-8");
    expect(newContent).toContain("## Supersedes");
    expect(newContent).toContain("0001-adopt-event-sourcing");

    // The predecessor (0001) is patched: status=superseded, superseded_by=Decisions/0002-...
    const predContent = readFileSync(path.join(decDir, decFiles[0]!), "utf-8");
    expect(predContent).toContain("Status: **superseded**");
    expect(predContent).toContain("0002-replace-event-store-with-v2");
    // Original context should be preserved
    expect(predContent).toContain("CRUD-based system");
  });
});
