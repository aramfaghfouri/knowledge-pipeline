/**
 * Shared test fixtures.
 *
 * The headline helpers produce a fully-functional but ephemeral environment
 * for the pipeline:
 *   - makeCodeRepo(): a temp git repo with one initial commit.
 *   - makeVaultRepo(): a temp git repo with the kit's folder layout.
 *   - makeConfig(): a Config object pointing at both, plus a vault-pipeline.toml
 *     written to the code repo for round-trip tests.
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Config } from "../src/config.js";
import { loadConfig } from "../src/config.js";

export function git(args: string[], cwd: string): string {
  const proc = spawnSync("git", args, {
    cwd,
    encoding: "utf-8",
    timeout: 30_000,
  });
  if (proc.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed in ${cwd}\nstdout: ${proc.stdout}\nstderr: ${proc.stderr}`,
    );
  }
  return proc.stdout;
}

export function gitInit(repo: string): void {
  git(["init", "-b", "main"], repo);
  git(["config", "user.email", "test@example.com"], repo);
  git(["config", "user.name", "Test User"], repo);
  git(["config", "commit.gpgsign", "false"], repo);
}

export function gitCommitFile(
  repo: string,
  filePath: string,
  content: string,
  message: string,
): string {
  const target = path.join(repo, filePath);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content, { encoding: "utf-8" });
  git(["add", filePath], repo);
  git(
    [
      "-c",
      "user.email=test@example.com",
      "-c",
      "user.name=Test User",
      "commit",
      "-m",
      message,
    ],
    repo,
  );
  return git(["rev-parse", "HEAD"], repo).trim();
}

/** Commit whatever is currently staged. */
export function gitCommit(repo: string, message: string): string {
  git(
    [
      "-c",
      "user.email=test@example.com",
      "-c",
      "user.name=Test User",
      "commit",
      "-m",
      message,
    ],
    repo,
  );
  return git(["rev-parse", "HEAD"], repo).trim();
}

export function makeTmpDir(prefix = "kp-test-"): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

export function makeCodeRepo(parent: string): string {
  const repo = path.join(parent, "code");
  mkdirSync(repo, { recursive: true });
  gitInit(repo);
  gitCommitFile(repo, "README.md", "# initial\n", "initial commit");
  return repo;
}

export function makeVaultRepo(parent: string): string {
  const vault = path.join(parent, "vault");
  mkdirSync(vault, { recursive: true });
  for (const sub of [
    "00 Inbox",
    "00 Inbox/Pipeline Failures",
    "01 Projects/TestProject/Architecture/Components",
    "01 Projects/TestProject/Architecture/Call-Graphs",
    "01 Projects/TestProject/Commits",
    "01 Projects/TestProject/Decisions",
    "01 Projects/TestProject/Risks",
    "01 Projects/TestProject/Dependencies",
    "04 Dashboards",
    "90 Templates",
  ]) {
    mkdirSync(path.join(vault, sub), { recursive: true });
  }
  gitInit(vault);
  // Pipeline-internal state (.kp/) lives in the vault root but isn't vault content.
  // The kit's installKit() ships a richer .gitignore; here we add just .kp/ so
  // tests that don't run installKit() still have a clean force-replay path.
  writeFileSync(path.join(vault, ".gitignore"), ".kp/\n", { encoding: "utf-8" });
  writeFileSync(path.join(vault, "README.md"), "# vault\n", { encoding: "utf-8" });
  git(["add", ".gitignore", "README.md"], vault);
  gitCommit(vault, "initial");
  return vault;
}

export function makeConfig(parent: string, codeRepo: string, vaultRepo: string): Config {
  const queuePath = path.join(parent, "queue.jsonl");
  const stagingDir = path.join(parent, "staging");

  const cfgText = `
[project]
name = "TestProject"
slug = "testproject"

[vault]
path = "${vaultRepo}"
project_folder = "01 Projects/TestProject"
vault_repo_remote = ""

[pipeline]
queue_path = "${queuePath}"
queue_max_depth = 5
worker_timeout_seconds = 60
auditor_every_n_commits = 10

[pipeline.indexing]
gitnexus_index_ready_timeout_seconds = 30

[pipeline.idempotency]
memoization_backend = "sqlite"
memoization_ttl_days = 30

[pipeline.failure]
staging_dir = "${stagingDir}"
failure_notes_path = "00 Inbox/Pipeline Failures"
`;
  const cfgPath = path.join(codeRepo, "vault-pipeline.toml");
  writeFileSync(cfgPath, cfgText, { encoding: "utf-8" });
  return loadConfig(cfgPath);
}

/** Best-effort cleanup on test teardown. */
export function safeUnlink(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch {
    // ignore
  }
}
