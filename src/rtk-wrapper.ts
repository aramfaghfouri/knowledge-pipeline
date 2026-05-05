/**
 * Thin wrapper around the RTK CLI.
 *
 * RTK is an optional dependency. If not installed (or RTK_DISABLED=1),
 * each wrapper falls back to plain `git`. The fallback uses raw output —
 * token-cheap on small repos, less so on big.
 */

import { spawnSync } from "node:child_process";
import process from "node:process";

/** True iff `rtk` is on PATH and RTK_DISABLED is not set. */
export function rtkAvailable(): boolean {
  if (process.env["RTK_DISABLED"] === "1") return false;
  // `which rtk` semantics, but cross-platform via spawnSync(rtk --version).
  const probe = spawnSync("rtk", ["--version"], { stdio: "ignore" });
  return probe.status === 0;
}

interface RunOptions {
  cwd?: string;
  timeoutMs?: number;
}

/** Run a subprocess synchronously, return stdout, throw on non-zero exit. */
function run(cmd: string, args: string[], opts: RunOptions = {}): string {
  const result = spawnSync(cmd, args, {
    cwd: opts.cwd,
    timeout: opts.timeoutMs ?? 30_000,
    encoding: "utf-8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const stderr = result.stderr ?? "";
    throw new Error(
      `Command failed: ${cmd} ${args.join(" ")}\nExit ${result.status}\n${stderr}`,
    );
  }
  return result.stdout;
}

/** Single-commit log with our format string. RTK or plain git. */
export function gitLogOne(sha: string, repo: string): string {
  const fmt = "%H%n%P%n%an%n%ae%n%cn%n%ce%n%aI%n%s%n%b%n--BODYEND--";
  const args = ["log", "-1", `--format=${fmt}`, sha];
  if (rtkAvailable()) {
    return run("rtk", ["git", ...args], { cwd: repo });
  }
  return run("git", args, { cwd: repo });
}

/** Compact diff for the commit. RTK aggressive vs plain git --stat. */
export function gitDiffCompressed(sha: string, repo: string): string {
  if (rtkAvailable()) {
    return run("rtk", ["git", "diff", `${sha}^!`, "--level", "aggressive"], { cwd: repo });
  }
  // Fallback: just stats. Phase 2 agents won't see full diff text without RTK.
  return run("git", ["diff", "--stat", `${sha}^!`], { cwd: repo });
}

/** Per-file numstat: additions, deletions, path. */
export function gitNumstat(sha: string, repo: string): string {
  const args = ["log", "-1", "--numstat", "--format=", sha];
  if (rtkAvailable()) {
    return run("rtk", ["git", ...args], { cwd: repo });
  }
  return run("git", args, { cwd: repo });
}

/** Per-file change-type (A/M/D/R...) with rename detection. */
export function gitNameStatus(sha: string, repo: string): string {
  const args = ["log", "-1", "--name-status", "--format=", sha];
  if (rtkAvailable()) {
    return run("rtk", ["git", ...args], { cwd: repo });
  }
  return run("git", args, { cwd: repo });
}

/** Current branch name, or null if detached. */
export function gitCurrentBranch(repo: string): string | null {
  try {
    const out = run("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repo }).trim();
    return out === "HEAD" ? null : out;
  } catch {
    return null;
  }
}
