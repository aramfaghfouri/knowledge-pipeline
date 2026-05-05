#!/usr/bin/env tsx
/**
 * Record real Anthropic API responses as test fixtures.
 *
 * Usage:
 *   ANTHROPIC_API_KEY=sk-... pnpm record:fixtures           # skip existing
 *   ANTHROPIC_API_KEY=sk-... pnpm record:fixtures --force   # overwrite
 *
 * What it does:
 *   1. Loads the same prompts the agents use in production.
 *   2. Builds representative `CommitContext` + `CommitMeta` for each scenario.
 *   3. Calls each Phase 2 agent (Impact Mapper, Change Narrator, Decision
 *      Archaeologist) against the real Anthropic API.
 *   4. Saves each response as JSON at `tests/fixtures/llm/<agent>/<scenario>.json`.
 *
 * Why this exists:
 *   - The chaos suite proves wiring works; fixtures prove prompts produce
 *     usable output. These are different problems.
 *   - Hand-crafted fixtures (currently shipped) cannot validate prompt quality.
 *
 * Cost: ~$0.05 per scenario across all three agents at current pricing. Trivial.
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import Anthropic from "@anthropic-ai/sdk";

import type { AgentDeps } from "../src/agents/runner.js";
import type { CommitContext } from "../src/agents/gitnexus-types.js";
import { runImpactMapper } from "../src/agents/impact-mapper.js";
import { runChangeNarrator } from "../src/agents/change-narrator.js";
import { runDecisionArchaeologist } from "../src/agents/decision-archaeologist.js";
import { findConfig, loadConfig } from "../src/config.js";
import type { CommitMeta } from "../src/pipeline/messages.js";

const FIXTURE_ROOT = path.join(process.cwd(), "tests/fixtures/llm");
const FORCE = process.argv.includes("--force");

interface Scenario {
  name: string;
  meta: CommitMeta;
  context: CommitContext;
  existing_component_slugs: string[];
  existing_decision_slugs: string[];
}

const scenarios: Scenario[] = [
  {
    name: "add_new_module",
    meta: {
      sha: "abc1234567890abcdef1234567890abcdef12345",
      sha_short: "abc1234",
      parent_shas: ["00deadbeef00deadbeef00deadbeef00deadbeef"],
      author_name: "Alice",
      author_email: "alice@example.com",
      committer_name: "Alice",
      committer_email: "alice@example.com",
      timestamp_iso: "2026-05-04T10:00:00Z",
      branch: "main",
      is_merge_commit: false,
      message_subject: "Add token verification module",
      message_body:
        "Adds src/auth/token.py with verify_token() and a small test suite. " +
        "Token verification is a prereq for the upcoming OAuth flow.",
      changed_files: [
        { path: "src/auth/token.py", change_type: "added", additions: 80, deletions: 0 },
        { path: "tests/test_token.py", change_type: "added", additions: 40, deletions: 0 },
      ],
      additions_total: 120,
      deletions_total: 0,
      raw_diff_compressed: "(compressed diff omitted for fixture brevity)",
    },
    context: {
      sha: "abc1234567890abcdef1234567890abcdef12345",
      added_symbols: [
        {
          canonical_id: "sym:auth.token.verify_token",
          name: "verify_token",
          kind: "function",
          path: "src/auth/token.py",
          language: "python",
        },
      ],
      modified_symbols: [],
      removed_symbols: [],
      renames: [],
      signature_changes: [],
      inbound_callers: [],
      outbound_callees: [],
      new_imports: ["jwt", "cryptography"],
      removed_imports: [],
      raw_diff_compressed: null,
    },
    existing_component_slugs: [],
    existing_decision_slugs: [],
  },
];

function saveFixture(agent: string, scenario: string, payload: unknown): void {
  const dir = path.join(FIXTURE_ROOT, agent);
  mkdirSync(dir, { recursive: true });
  const filepath = path.join(dir, `${scenario}.json`);
  if (existsSync(filepath) && !FORCE) {
    console.log(`  [skip] ${agent}/${scenario}.json (exists; pass --force to overwrite)`);
    return;
  }
  const wrapped = {
    _note: `Recorded fixture from real Anthropic API on ${new Date().toISOString().slice(0, 10)}.`,
    response: payload,
  };
  writeFileSync(filepath, JSON.stringify(wrapped, null, 2) + "\n");
  console.log(`  [ok]   ${agent}/${scenario}.json`);
}

async function main(): Promise<void> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error("ANTHROPIC_API_KEY env var required.");
    process.exit(1);
  }

  // We need a real config to drive agent model selection. Load from cwd.
  let config;
  try {
    config = loadConfig(findConfig());
  } catch (exc) {
    console.error(
      `Could not load vault-pipeline.toml from cwd: ${exc instanceof Error ? exc.message : String(exc)}\n` +
        `Run this script from a directory with vault-pipeline.toml configured for Phase 2.`,
    );
    process.exit(1);
  }

  const client = new Anthropic({ apiKey });
  const deps: AgentDeps = {
    config,
    configDir: path.dirname(findConfig()),
    // Real SDK is a superset of the runner's minimal interface.
    client: client as unknown as AgentDeps["client"],
  };

  for (const scenario of scenarios) {
    console.log(`\n=== Scenario: ${scenario.name} ===`);

    // Impact Mapper
    try {
      const r = await runImpactMapper(
        {
          context: scenario.context,
          existing_component_slugs: scenario.existing_component_slugs,
          meta: scenario.meta,
        },
        deps,
      );
      saveFixture("impact_mapper", scenario.name, r.output);
    } catch (exc) {
      console.error(`  [fail] impact_mapper: ${exc instanceof Error ? exc.message : String(exc)}`);
    }

    // Change Narrator
    try {
      const r = await runChangeNarrator(
        {
          context: scenario.context,
          meta: scenario.meta,
          recent_prior_subjects: [],
        },
        deps,
      );
      saveFixture("change_narrator", scenario.name, r.output);
    } catch (exc) {
      console.error(`  [fail] change_narrator: ${exc instanceof Error ? exc.message : String(exc)}`);
    }

    // Decision Archaeologist (full orchestrator: detect + optional draft)
    try {
      const r = await runDecisionArchaeologist(
        {
          context: scenario.context,
          meta: scenario.meta,
        },
        scenario.existing_decision_slugs,
        deps,
      );
      saveFixture("decision_archaeologist_detect", scenario.name, {
        is_decision: r.detect.is_decision,
        confidence: r.detect.confidence,
        rationale: r.detect.rationale,
      });
      if (r.draft !== null) {
        saveFixture("decision_archaeologist_draft", scenario.name, r.draft);
      } else {
        console.log("  [info] decision_archaeologist: detect-pass said no, no draft recorded");
      }
    } catch (exc) {
      console.error(`  [fail] decision_archaeologist: ${exc instanceof Error ? exc.message : String(exc)}`);
    }
  }

  console.log("\nDone. Verify fixtures under tests/fixtures/llm/<agent>/.");
}

main().catch((exc) => {
  console.error(exc);
  process.exit(1);
});
