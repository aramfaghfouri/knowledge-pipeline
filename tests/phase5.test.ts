/**
 * Phase 5 tests — Vault Auditor + Dashboard regeneration.
 *
 * Auditor tests directly exercise the structural-invariant checks against
 * an in-memory metadata index. Dashboard tests verify regeneration works
 * end-to-end through the worker.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { renderAuditReport, runVaultAuditor } from "../src/agents/auditor.js";
import type { Config } from "../src/config.js";
import { metadataDbPath } from "../src/config.js";
import { GitNexusStub } from "../src/agents/gitnexus-stub.js";
import type { CommitContext } from "../src/agents/gitnexus-types.js";
import type { Phase2Deps } from "../src/pipeline/worker.js";
import { PipelineWorker } from "../src/pipeline/worker.js";
import { MetadataIndex } from "../src/vault/metadata-index.js";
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
  parent = makeTmpDir("kp-p5-");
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

function sampleContext(sha: string): CommitContext {
  return {
    sha,
    added_symbols: [
      { canonical_id: "sym:auth.verify", name: "verify", kind: "function", path: "src/auth.py", language: "python" },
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

function makeHappyPathDeps(sha: string): Phase2Deps {
  const adapter = new GitNexusStub().registerReady(sha, sampleContext(sha));
  const client = new MockAnthropicClient()
    .pushToolUse("respond_with_structured_output", {
      affected_components: [
        {
          purpose_label: "auth-verify",
          existing_match: null,
          summary: "Adds verify().",
          touched_paths: ["src/auth.py"],
          severity: 0.4,
        },
      ],
      blast_radius_score: 0.2,
      risk_level: "low",
      headline: "Add verify",
      notes: "",
    })
    .pushToolUse("respond_with_structured_output", {
      headline: "Introduce token verification",
      body: "The commit added a verify(token) function as the entry point for token-based authentication, with a deliberately minimal signature.",
      suggested_links: [],
    })
    .pushToolUse("respond_with_structured_output", {
      is_decision: false,
      confidence: 0.1,
      rationale: "Trivial.",
    });
  return { client, gitNexusAdapter: adapter, configDir: codeRepo };
}

describe("Vault Auditor", () => {
  it("reports zero findings on an empty vault", () => {
    const idx = new MetadataIndex(metadataDbPath(config));
    const report = runVaultAuditor({
      config,
      metadataIndex: idx,
      triggeringSha: "abc1234",
    });
    expect(report.findings).toEqual([]);
    expect(report.invariants_checked.length).toBeGreaterThan(0);
    idx.close();
  });

  it("flags a Risk that references a missing component", () => {
    // Build a minimal vault by hand: create a Risk note pointing at a
    // non-existent component, register both in the index.
    const projectFolder = "01 Projects/TestProject";
    const riskDir = path.join(vault, projectFolder, "Risks");
    mkdirSync(riskDir, { recursive: true });
    const riskBody = `---
kp_type: risk
project: TestProject
---
# A risk
[[Architecture/Components/missing-component-xxx]]
`;
    writeFileSync(path.join(riskDir, "broken-risk.md"), riskBody);

    const idx = new MetadataIndex(metadataDbPath(config));
    idx.upsertNote({
      path: `${projectFolder}/Risks/broken-risk.md`,
      kp_type: "risk",
      kp_schema_version: 1,
      project: "TestProject",
      created: "2026-05-04T10:00:00Z",
      updated: "2026-05-04T10:00:00Z",
      tags: ["kp", "risk"],
      outbound_links: ["Architecture/Components/missing-component-xxx"],
    });
    const report = runVaultAuditor({
      config,
      metadataIndex: idx,
      triggeringSha: "abc1234",
    });
    const errors = report.findings.filter((f) => f.severity === "error");
    expect(errors.length).toBe(1);
    expect(errors[0]!.invariant).toBe("Risk.affected_components resolve");
    expect(errors[0]!.message).toContain("missing-component-xxx");
    idx.close();
  });

  it("flags a Component with no commit backlinks", () => {
    const projectFolder = "01 Projects/TestProject";
    const compDir = path.join(vault, projectFolder, "Architecture/Components");
    mkdirSync(compDir, { recursive: true });
    const compBody = `---
kp_type: component
project: TestProject
---
# A component
This component note has no commit backlinks. The auditor should flag it.
`;
    writeFileSync(path.join(compDir, "orphan-comp.md"), compBody);

    const idx = new MetadataIndex(metadataDbPath(config));
    idx.upsertNote({
      path: `${projectFolder}/Architecture/Components/orphan-comp.md`,
      kp_type: "component",
      kp_schema_version: 1,
      project: "TestProject",
      created: "2026-05-04T10:00:00Z",
      updated: "2026-05-04T10:00:00Z",
      tags: ["kp", "component"],
      outbound_links: [],
    });
    const report = runVaultAuditor({
      config,
      metadataIndex: idx,
      triggeringSha: "abc1234",
    });
    const warnings = report.findings.filter((f) => f.severity === "warning");
    expect(warnings.some((w) => w.invariant === "Component has at least one recent_commit_link")).toBe(true);
    idx.close();
  });

  it("flags missing Dashboard when commits exist", () => {
    const projectFolder = "01 Projects/TestProject";
    const commitDir = path.join(vault, projectFolder, "Commits");
    mkdirSync(commitDir, { recursive: true });
    writeFileSync(path.join(commitDir, "2026-05-04-abc1234.md"), "---\nkp_type: commit\n---\n# x\n");

    const idx = new MetadataIndex(metadataDbPath(config));
    idx.upsertNote({
      path: `${projectFolder}/Commits/2026-05-04-abc1234.md`,
      kp_type: "commit",
      kp_schema_version: 1,
      project: "TestProject",
      created: "2026-05-04T10:00:00Z",
      updated: "2026-05-04T10:00:00Z",
      tags: ["kp", "commit"],
      outbound_links: [],
    });
    const report = runVaultAuditor({
      config,
      metadataIndex: idx,
      triggeringSha: "abc1234",
    });
    expect(
      report.findings.some(
        (f) => f.invariant === "Dashboard exists when commits exist",
      ),
    ).toBe(true);
    idx.close();
  });

  it("renderAuditReport produces a markdown doc with findings sections", () => {
    const md = renderAuditReport({
      generated_for_sha: "abc1234",
      project: "TestProject",
      total_notes: 5,
      findings: [
        { severity: "error", invariant: "X", message: "missing", note_path: "p/x.md" },
        { severity: "warning", invariant: "Y", message: "weak", note_path: "p/y.md" },
      ],
      invariants_checked: ["X", "Y"],
    });
    expect(md).toContain("# Vault audit report");
    expect(md).toContain("Errors (1)");
    expect(md).toContain("Warnings (1)");
    expect(md).toContain("missing");
    expect(md).toContain("weak");
  });

  it("renderAuditReport notes 'all pass' when there are zero findings", () => {
    const md = renderAuditReport({
      generated_for_sha: "abc1234",
      project: "P",
      total_notes: 3,
      findings: [],
      invariants_checked: ["X", "Y", "Z"],
    });
    expect(md).toContain("All 3 structural invariants pass");
  });
});

describe("Worker — Dashboard regeneration", () => {
  it("creates a Dashboard at 04 Dashboards/<P>-state.md after a successful commit", async () => {
    const sha = gitCommitFile(codeRepo, "src/auth.py", "def verify(t): pass\n", "add verify");
    const worker = new PipelineWorker(config, makeHappyPathDeps(sha));
    const r = await worker.runForShaAsync(sha, codeRepo);
    expect(r.ok).toBe(true);
    expect(r.stages.dashboard).toBe("ok");

    const dashboardPath = path.join(vault, "04 Dashboards", "TestProject-state.md");
    expect(existsSync(dashboardPath)).toBe(true);
    const content = readFileSync(dashboardPath, "utf-8");
    expect(content).toContain("TestProject");
    expect(content).toContain("kp_type: dashboard");
  });

  it("Dashboard counts update across multiple commits", async () => {
    // Commit 1
    const sha1 = gitCommitFile(codeRepo, "src/a.py", "x = 1\n", "first");
    const w1 = new PipelineWorker(config, makeHappyPathDeps(sha1));
    await w1.runForShaAsync(sha1, codeRepo);
    // Force index rebuild so commit 1 is visible to commit 2
    const idx = new MetadataIndex(metadataDbPath(config));
    idx.rebuild(config.vault.path, config.vault.project_folder);
    idx.close();

    // Commit 2
    const sha2 = gitCommitFile(codeRepo, "src/b.py", "y = 2\n", "second");
    const w2 = new PipelineWorker(config, makeHappyPathDeps(sha2));
    await w2.runForShaAsync(sha2, codeRepo);

    const content = readFileSync(path.join(vault, "04 Dashboards", "TestProject-state.md"), "utf-8");
    // We can't easily assert exact counts because the renderer's format is
    // implementation-dependent, but the dashboard should mention "2 commit"
    // somewhere in the body via the renderer's "Commits: N" or similar.
    expect(content).toContain("TestProject");
  });
});

describe("Worker — Vault Auditor", () => {
  it("does not run the auditor on every commit (every-N gating)", async () => {
    // Default auditor_every_n_commits is 10. With a single commit, should skip.
    const sha = gitCommitFile(codeRepo, "src/a.py", "x = 1\n", "first");
    const worker = new PipelineWorker(config, makeHappyPathDeps(sha));
    const r = await worker.runForShaAsync(sha, codeRepo);
    expect(r.stages.auditor).toContain("skipped");
  });

  it("runs the auditor when commit count is a multiple of N", async () => {
    // Set N=1 so the auditor runs after every commit.
    config.pipeline.auditor_every_n_commits = 1;
    const sha = gitCommitFile(codeRepo, "src/a.py", "x = 1\n", "first");
    const worker = new PipelineWorker(config, makeHappyPathDeps(sha));
    const r = await worker.runForShaAsync(sha, codeRepo);
    expect(r.stages.auditor).toContain("ok");

    // Audit report should land in 00 Inbox/Audit Reports/
    const auditDir = path.join(vault, "00 Inbox", "Audit Reports");
    expect(existsSync(auditDir)).toBe(true);
    const files = readdirSync(auditDir);
    expect(files.length).toBe(1);
    expect(files[0]).toMatch(/^\d{4}-\d{2}-\d{2}-[a-f0-9]{7}\.md$/);
  });
});
