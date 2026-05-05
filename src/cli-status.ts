/**
 * `kp status` — observability for the pipeline.
 *
 * Per decision #13A, this is the main visibility tool when commits
 * aren't getting documented. Surfaces:
 *
 *   - Queue depth (how many SHAs are waiting to be processed)
 *   - Recent failure notes (last 10 from `00 Inbox/Pipeline Failures/`)
 *   - Dead-letter contents (Phase 4 will populate this)
 *   - Weekly LLM cost rollup, by agent and model
 *   - Last-10-calls success rate
 *   - Last successful commit (most recent Commit note in vault)
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import type { Config } from "./config.js";
import { failureNotesAbs } from "./config.js";
import { filterRecent, readTelemetry, rollupCost } from "./agents/telemetry-log.js";
import type { CostRollup, PersistedTelemetry } from "./agents/telemetry-log.js";
import { PipelineQueue } from "./pipeline/queue.js";

export interface StatusReport {
  queue_depth: number;
  recent_failures: Array<{ filename: string; sha: string; stage: string; mtime: string }>;
  last_successful_commit_path: string | null;
  cost_last_7_days: ReturnType<typeof rollupCost>;
  cost_last_30_days: ReturnType<typeof rollupCost>;
  recent_call_success_rate: number;
}

export async function buildStatus(config: Config): Promise<StatusReport> {
  const queue = new PipelineQueue(config.pipeline.queue_path);
  const queueDepth = await queue.depth();

  const failuresDir = failureNotesAbs(config);
  const recentFailures: StatusReport["recent_failures"] = [];
  if (existsSync(failuresDir)) {
    const entries = readdirSync(failuresDir)
      .filter((f) => f.endsWith(".md"))
      .map((f) => {
        const stat = statSync(path.join(failuresDir, f));
        return { f, mtime: stat.mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, 10);
    for (const { f, mtime } of entries) {
      // Filename: <sha7>-<stage>.md
      const m = /^([0-9a-f]{7})-(.+)\.md$/.exec(f);
      if (m) {
        recentFailures.push({
          filename: f,
          sha: m[1]!,
          stage: m[2]!,
          mtime: new Date(mtime).toISOString(),
        });
      }
    }
  }

  // Last successful commit: find newest file under <project>/Commits/.
  const commitsDir = path.join(config.vault.path, config.vault.project_folder, "Commits");
  let lastSuccessful: string | null = null;
  if (existsSync(commitsDir)) {
    const entries = readdirSync(commitsDir)
      .filter((f) => f.endsWith(".md"))
      .map((f) => ({ f, mtime: statSync(path.join(commitsDir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    if (entries.length > 0) {
      lastSuccessful = `${config.vault.project_folder}/Commits/${entries[0]!.f}`;
    }
  }

  // Cost rollups from telemetry log.
  const all = readTelemetry(config, 5000);
  const last7 = filterRecent(all, 7);
  const last30 = filterRecent(all, 30);
  const cost7 = rollupCost(last7);
  const cost30 = rollupCost(last30);

  // Recent call success rate over last 30 entries.
  const recentN = all.slice(-30);
  const okCount = recentN.filter((e) => e.outcome === "ok").length;
  const successRate = recentN.length === 0 ? 1 : okCount / recentN.length;

  return {
    queue_depth: queueDepth,
    recent_failures: recentFailures,
    last_successful_commit_path: lastSuccessful,
    cost_last_7_days: cost7,
    cost_last_30_days: cost30,
    recent_call_success_rate: successRate,
  };
}

/** Format the status report as human-readable text for the terminal. */
export function formatStatusReport(report: StatusReport): string {
  const lines: string[] = [];
  lines.push("Knowledge Pipeline status");
  lines.push("=========================");
  lines.push(`Queue depth: ${report.queue_depth}`);
  lines.push(`Last successful Commit note: ${report.last_successful_commit_path ?? "(none yet)"}`);
  lines.push(`Recent call success rate (last 30): ${(report.recent_call_success_rate * 100).toFixed(1)}%`);
  lines.push("");

  lines.push("Recent failures:");
  if (report.recent_failures.length === 0) {
    lines.push("  (none)");
  } else {
    for (const f of report.recent_failures) {
      lines.push(`  - ${f.mtime}  sha=${f.sha}  stage=${f.stage}`);
    }
  }
  lines.push("");

  const formatCost = (label: string, c: ReturnType<typeof rollupCost>): string[] => {
    const out: string[] = [];
    out.push(`Cost (${label}):`);
    out.push(`  total: $${c.total_cost_usd.toFixed(4)} over ${c.total_calls} calls (${c.failures} failures)`);
    if (Object.keys(c.by_agent).length > 0) {
      out.push(`  by agent:`);
      for (const [agent, stats] of Object.entries(c.by_agent).sort((a, b) => b[1].cost_usd - a[1].cost_usd)) {
        out.push(
          `    ${agent.padEnd(36)}  $${stats.cost_usd.toFixed(4)}  (${stats.calls} calls, ${stats.input_tokens}+${stats.output_tokens} tok)`,
        );
      }
    }
    if (Object.keys(c.by_model).length > 0) {
      out.push(`  by model:`);
      for (const [model, stats] of Object.entries(c.by_model).sort((a, b) => b[1].cost_usd - a[1].cost_usd)) {
        out.push(`    ${model.padEnd(28)}  $${stats.cost_usd.toFixed(4)}  (${stats.calls} calls)`);
      }
    }
    return out;
  };

  lines.push(...formatCost("last 7 days", report.cost_last_7_days));
  lines.push("");
  lines.push(...formatCost("last 30 days", report.cost_last_30_days));
  return lines.join("\n");
}
