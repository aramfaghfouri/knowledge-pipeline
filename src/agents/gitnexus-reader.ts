/**
 * GitNexus Reader (Stage 2).
 *
 * Bridges the pipeline to GitNexus. Per locked decisions:
 *   - GitNexus is a hard dependency from Phase 2; no degraded fallback.
 *   - Wait up to `gitnexus.index_ready_timeout_seconds`.
 *   - On timeout, fail-loud. Worker decides whether to dead-letter or retry.
 *
 * This is NOT an LLM agent — it's a deterministic adapter call. No
 * runLLMAgent, no tool_use, no prompt versioning. The output is a
 * `CommitContext` consumed by the LLM agents downstream.
 *
 * The Reader takes the adapter as a dependency (decision #3A: pure
 * message-passing). Production wires up the real GitNexus MCP adapter;
 * tests wire up `GitNexusStub`.
 */

import type { Config } from "../config.js";
import type { CommitContext, GitNexusAdapter } from "./gitnexus-types.js";

export interface GitNexusReaderDeps {
  config: Config;
  adapter: GitNexusAdapter;
}

/**
 * Run the Reader for one SHA.
 *
 * Behavior:
 *   - Calls `waitForIndexReady` with the configured timeout.
 *   - On success, immediately calls `fetchCommitContext`.
 *   - On wait timeout: throws (preserving the error name so the worker
 *     can surface "timeout" in the failure note).
 *   - On fetch error: throws.
 */
export async function runGitNexusReader(
  sha: string,
  deps: GitNexusReaderDeps,
): Promise<CommitContext> {
  const timeoutMs = deps.config.gitnexus.index_ready_timeout_seconds * 1000;
  await deps.adapter.waitForIndexReady(sha, timeoutMs);
  return deps.adapter.fetchCommitContext(sha);
}
