/**
 * Vault-side git auto-commit.
 *
 * After Curator successfully promotes notes into the vault, the worker
 * calls `commitVaultChanges` to record a corresponding commit in the
 * vault's own git repo. Pipeline commits are tagged with the prefix `kp:`
 * so they're easy to distinguish from human edits.
 */

import { spawnSync } from "node:child_process";

interface RunResult {
  status: number;
  out: string;
}

function run(cmd: string, args: string[], cwd: string): RunResult {
  const result = spawnSync(cmd, args, { cwd, encoding: "utf-8" });
  const out = (result.stdout ?? "") + (result.stderr ?? "");
  return { status: result.status ?? 1, out };
}

export function isGitRepo(repoPath: string): boolean {
  return run("git", ["rev-parse", "--is-inside-work-tree"], repoPath).status === 0;
}

export function hasPendingChanges(vaultRoot: string): boolean {
  const r = run("git", ["status", "--porcelain"], vaultRoot);
  if (r.status !== 0) return false;
  return r.out.trim().length > 0;
}

/**
 * Stage all changes and commit them with a `kp:` prefix.
 *
 * Returns the new commit SHA, or null if there was nothing to commit
 * or git was unavailable. Never throws — vault-commit failure does not
 * roll back the pipeline (notes are already on disk).
 *
 * For idempotency (decision #6A), the author/committer dates are derived
 * from the code commit's authored timestamp — not wall clock. This makes
 * the entire vault git history byte-identical on force-replay, which lets
 * the Trail.md note (which embeds vault SHAs) round-trip cleanly.
 */
export function commitVaultChanges(
  vaultRoot: string,
  codeRepoSha: string,
  codeRepoSubject: string,
  codeRepoTimestampIso?: string,
): string | null {
  if (!isGitRepo(vaultRoot)) return null;
  if (!hasPendingChanges(vaultRoot)) return null;

  const shortSha = codeRepoSha.slice(0, 7);
  let safeSubject = codeRepoSubject.replace(/\n/g, " ").trim();
  if (safeSubject.length > 80) {
    safeSubject = safeSubject.slice(0, 77) + "...";
  }
  const message = `kp: ${shortSha} ${safeSubject}`;

  // Pin author/committer date to the code commit's timestamp so the resulting
  // vault SHA is fully determined by inputs (enables byte-identical idempotency).
  const env: Record<string, string> = { ...process.env } as Record<string, string>;
  if (codeRepoTimestampIso) {
    env.GIT_AUTHOR_DATE = codeRepoTimestampIso;
    env.GIT_COMMITTER_DATE = codeRepoTimestampIso;
  }

  if (run("git", ["add", "."], vaultRoot).status !== 0) return null;
  if (runWithEnv("git", ["commit", "-m", message], vaultRoot, env).status !== 0) return null;

  const rev = run("git", ["rev-parse", "HEAD"], vaultRoot);
  if (rev.status !== 0) return null;
  return rev.out.trim();
}

function runWithEnv(cmd: string, args: string[], cwd: string, env: Record<string, string>): RunResult {
  const result = spawnSync(cmd, args, { cwd, encoding: "utf-8", env });
  const out = (result.stdout ?? "") + (result.stderr ?? "");
  return { status: result.status ?? 1, out };
}
