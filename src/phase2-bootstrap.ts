/**
 * Phase 2 dependency factory.
 *
 * Single place where the CLI decides whether Phase 2 is enabled and wires up
 * the Anthropic SDK + GitNexus adapter from environment + config.
 *
 * Bootstrap principle: a Claude agent reading SETUP.md should be able to set
 * `ANTHROPIC_API_KEY`, optionally configure GitNexus, and have `kp run-once`
 * and `kp drain` automatically use Phase 2 — without writing TypeScript glue.
 *
 * Decision tree:
 *   - If `ANTHROPIC_API_KEY` is set, Phase 2 is enabled.
 *   - GitNexus adapter:
 *     - `gitnexus.endpoint = "stub"` → in-memory stub (test/demo mode)
 *     - any other value → real adapter (Phase 3+ wires this up; for now,
 *       a clear error tells the user to either set "stub" or wait)
 *   - If `ANTHROPIC_API_KEY` is unset, Phase 2 is disabled and `kp run-once`
 *     falls back to the sync Phase-1.5 path. This is the "no API access"
 *     development mode and is fully supported.
 */

import process from "node:process";

import Anthropic from "@anthropic-ai/sdk";

import type { Config } from "./config.js";
import { GitNexusStub } from "./agents/gitnexus-stub.js";
import type { CommitContext, GitNexusAdapter } from "./agents/gitnexus-types.js";
import type { Phase2Deps } from "./pipeline/worker.js";

export interface Phase2BootstrapResult {
  /** Phase 2 deps to pass to PipelineWorker. Null if Phase 2 is disabled. */
  deps: Phase2Deps | null;
  /** Human-readable explanation, surfaced by `kp doctor` and CLI. */
  reason: string;
}

/**
 * Decide whether Phase 2 is enabled and build the deps if so.
 *
 * `gitnexusContexts`: optional pre-registered SHA → CommitContext map for
 * stub-mode usage. The CLI passes an empty map; tests pass real fixtures.
 * In production with `endpoint = "stub"`, this is the override path so users
 * can drop `.kp/gitnexus-stub-fixtures/<sha>.json` files for ad-hoc testing.
 */
export function bootstrapPhase2(
  config: Config,
  configDir?: string,
  gitnexusContexts?: Map<string, CommitContext>,
): Phase2BootstrapResult {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey || apiKey.trim() === "") {
    return {
      deps: null,
      reason:
        "Phase 2 disabled: ANTHROPIC_API_KEY env var not set. " +
        "Pipeline will run in Phase 1.5 mode (basic Commit notes only). " +
        "Set the env var to enable LLM enrichment.",
    };
  }

  // Build the adapter.
  let adapter: GitNexusAdapter;
  if (config.gitnexus.endpoint === "stub") {
    const stub = new GitNexusStub();
    if (gitnexusContexts) {
      for (const [sha, ctx] of gitnexusContexts) {
        stub.registerReady(sha, ctx);
      }
    }
    adapter = stub;
  } else {
    // Real GitNexus MCP adapter is a Phase 3 task. For now, fail loud with
    // a helpful message rather than silently falling back to stub.
    return {
      deps: null,
      reason:
        `Phase 2 disabled: gitnexus.endpoint = "${config.gitnexus.endpoint}" is not yet supported. ` +
        `Use endpoint = "stub" to run in test/demo mode. Real GitNexus integration is a Phase 3 task.`,
    };
  }

  const client = new Anthropic({ apiKey });

  return {
    deps: {
      // The real Anthropic SDK is a superset of our AnthropicLikeClient
      // interface. Cast through unknown to thread it through.
      client: client as unknown as Phase2Deps["client"],
      gitNexusAdapter: adapter,
      configDir,
    },
    reason: `Phase 2 enabled (gitnexus.endpoint = "${config.gitnexus.endpoint}").`,
  };
}

/**
 * Load `.env` from the given directory (and parent dirs up to repo root).
 *
 * We intentionally don't pull in @types/dotenv or write a heavy wrapper —
 * just a thin shim around the dotenv side-effect import.
 */
export async function loadEnv(startDir?: string): Promise<void> {
  // dotenv has a side-effect default import; isolate it here so the rest of
  // the codebase doesn't import dotenv directly.
  const { config: dotenvConfig } = await import("dotenv");
  // dotenv reads from process.cwd() by default. If the user invoked kp from
  // a subdirectory, walk up looking for .env.
  if (startDir) {
    const path = await import("node:path");
    const fs = await import("node:fs");
    let cur = path.resolve(startDir);
    while (true) {
      const candidate = path.join(cur, ".env");
      if (fs.existsSync(candidate)) {
        dotenvConfig({ path: candidate });
        return;
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  dotenvConfig(); // fallback: cwd
}
