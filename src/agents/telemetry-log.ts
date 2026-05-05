/**
 * Telemetry log.
 *
 * Append-only JSONL file at `.kp/telemetry.jsonl` (next to the SQLite
 * databases in the vault). Per decision #14A, every LLM call emits a
 * structured telemetry entry; this is the on-disk persistence.
 *
 * Format: one JSON object per line. Fields:
 *   { ts_iso, agent, model, prompt_version, input_tokens, output_tokens,
 *     cost_usd_estimate, duration_ms, transport_retries, schema_repair_used,
 *     refusal_retry_used, outcome, sha (optional) }
 *
 * `kp status` reads this file (newest 1000 entries) to roll up cost
 * by week, agent, and model.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

import type { Config } from "../config.js";
import type { LLMCallTelemetry, TelemetrySink } from "./runner.js";

export const TELEMETRY_FILENAME = "telemetry.jsonl";

export function telemetryLogPath(config: Config): string {
  return path.join(config.vault.path, ".kp", TELEMETRY_FILENAME);
}

/**
 * A telemetry sink that appends to disk.
 *
 * Optionally records the SHA (the worker provides this; the runner
 * doesn't know it). Falls back gracefully if the directory doesn't
 * exist yet.
 */
export function fileTelemetrySink(config: Config, sha?: string): TelemetrySink {
  const filePath = telemetryLogPath(config);
  return (entry: LLMCallTelemetry) => {
    const dir = path.dirname(filePath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const line =
      JSON.stringify({
        ts_iso: new Date().toISOString(),
        sha,
        ...entry,
      }) + "\n";
    appendFileSync(filePath, line, { encoding: "utf-8" });
  };
}

/** A single telemetry entry as read back from the log. */
export interface PersistedTelemetry extends LLMCallTelemetry {
  ts_iso: string;
  sha?: string;
}

/**
 * Read up to `limit` most-recent telemetry entries.
 *
 * Cheap implementation: reads whole file, splits, parses, slices.
 * Adequate for files up to ~10 MB (millions of entries). When the log
 * gets larger we'll add rotation.
 */
export function readTelemetry(config: Config, limit = 1000): PersistedTelemetry[] {
  const filePath = telemetryLogPath(config);
  if (!existsSync(filePath)) return [];
  const text = readFileSync(filePath, "utf-8");
  const lines = text.split("\n").filter((l) => l.trim().length > 0);
  const tail = lines.slice(-limit);
  const out: PersistedTelemetry[] = [];
  for (const line of tail) {
    try {
      out.push(JSON.parse(line) as PersistedTelemetry);
    } catch {
      // Skip malformed lines; never throw on bad telemetry.
    }
  }
  return out;
}

/** Rollup helper used by `kp status`. */
export interface CostRollup {
  total_calls: number;
  total_cost_usd: number;
  by_agent: Record<string, { calls: number; cost_usd: number; input_tokens: number; output_tokens: number }>;
  by_model: Record<string, { calls: number; cost_usd: number }>;
  failures: number;
}

export function rollupCost(entries: PersistedTelemetry[]): CostRollup {
  const out: CostRollup = {
    total_calls: entries.length,
    total_cost_usd: 0,
    by_agent: {},
    by_model: {},
    failures: 0,
  };
  for (const e of entries) {
    out.total_cost_usd += e.cost_usd_estimate;
    if (e.outcome !== "ok") out.failures++;

    const a = (out.by_agent[e.agent] ??= {
      calls: 0,
      cost_usd: 0,
      input_tokens: 0,
      output_tokens: 0,
    });
    a.calls++;
    a.cost_usd += e.cost_usd_estimate;
    a.input_tokens += e.input_tokens;
    a.output_tokens += e.output_tokens;

    const m = (out.by_model[e.model] ??= { calls: 0, cost_usd: 0 });
    m.calls++;
    m.cost_usd += e.cost_usd_estimate;
  }
  return out;
}

/** Filter to entries within the last N days. */
export function filterRecent(entries: PersistedTelemetry[], days: number): PersistedTelemetry[] {
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  return entries.filter((e) => {
    const t = new Date(e.ts_iso).getTime();
    return Number.isFinite(t) && t >= cutoff;
  });
}
