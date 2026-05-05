/**
 * Idempotency E2E test (decision #6A).
 *
 * The load-bearing test for the whole memoization model: running the
 * pipeline twice on the same set of commits must produce a byte-identical
 * vault. Exercises a representative mix of commit shapes (add, modify,
 * delete, rename, multi-file) to catch any non-determinism hiding in a
 * renderer or in metadata index updates.
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Config } from "../src/config.js";
import { metadataDbPath } from "../src/config.js";
import { PipelineWorker } from "../src/pipeline/worker.js";
import { MetadataIndex } from "../src/vault/metadata-index.js";
import {
  git,
  gitCommit,
  gitCommitFile,
  makeCodeRepo,
  makeConfig,
  makeTmpDir,
  makeVaultRepo,
} from "./helpers.js";

let parent: string;
let codeRepo: string;
let vaultRepo: string;
let config: Config;

beforeEach(() => {
  parent = makeTmpDir();
  codeRepo = makeCodeRepo(parent);
  vaultRepo = makeVaultRepo(parent);
  config = makeConfig(parent, codeRepo, vaultRepo);
});

afterEach(() => {
  rmSync(parent, { recursive: true, force: true });
});

function* walkMd(root: string): IterableIterator<string> {
  const stack = [root];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        yield full;
      }
    }
  }
}

function fileHash(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function vaultSnapshot(vaultRoot: string): Record<string, string> {
  const out: Record<string, string> = {};
  // Sort for stable iteration order (deterministic comparison).
  const allFiles = [...walkMd(vaultRoot)].filter((p) => statSync(p).isFile()).sort();
  for (const p of allFiles) {
    const rel = path.relative(vaultRoot, p).replaceAll(path.sep, "/");
    out[rel] = fileHash(p);
  }
  return out;
}

function buildDiverseCommits(): string[] {
  const shas: string[] = [git(["rev-parse", "HEAD"], codeRepo).trim()];
  shas.push(gitCommitFile(codeRepo, "src/server.py", "def serve(): pass\n", "add server"));
  shas.push(
    gitCommitFile(codeRepo, "src/server.py", "def serve(): return 1\n", "modify server"),
  );
  shas.push(gitCommitFile(codeRepo, "src/utils.py", "x = 1\n".repeat(30), "add utils"));

  // Rename
  git(["mv", "src/utils.py", "src/helpers.py"], codeRepo);
  shas.push(gitCommit(codeRepo, "rename utils to helpers"));

  // Delete
  unlinkSync(path.join(codeRepo, "src/helpers.py"));
  git(["add", "-A"], codeRepo);
  shas.push(gitCommit(codeRepo, "delete helpers"));

  // Multi-file change
  writeFileSync(path.join(codeRepo, "a.py"), "a\n");
  writeFileSync(path.join(codeRepo, "b.py"), "b\n");
  git(["add", "a.py", "b.py"], codeRepo);
  shas.push(gitCommit(codeRepo, "two files"));

  return shas;
}

describe("Idempotency", () => {
  it("double-run produces identical vault (memoization path)", () => {
    const worker = new PipelineWorker(config);
    const shas = buildDiverseCommits();

    // First pass: process every commit.
    for (const sha of shas) {
      const result = worker.runForSha(sha, codeRepo);
      expect(result.ok, `first pass failed for ${sha}: ${JSON.stringify(result)}`).toBe(true);
    }
    const snapAfterFirst = vaultSnapshot(config.vault.path);

    // Second pass: same commits, no force. Memoization should make this a no-op.
    for (const sha of shas) {
      const result = worker.runForSha(sha, codeRepo);
      expect(result.ok, `second pass failed for ${sha}: ${JSON.stringify(result)}`).toBe(true);
    }
    const snapAfterSecond = vaultSnapshot(config.vault.path);

    expect(snapAfterSecond).toEqual(snapAfterFirst);
  });

  it("force-replay produces identical vault (memoization bypassed)", () => {
    const worker = new PipelineWorker(config);
    const shas = buildDiverseCommits();

    for (const sha of shas) {
      expect(worker.runForSha(sha, codeRepo).ok).toBe(true);
    }
    const snapFirst = vaultSnapshot(config.vault.path);

    for (const sha of shas) {
      expect(worker.runForSha(sha, codeRepo, { force: true }).ok).toBe(true);
    }
    const snapSecond = vaultSnapshot(config.vault.path);

    expect(snapSecond).toEqual(snapFirst);
  });

  it("does not produce duplicate metadata-index rows", () => {
    const worker = new PipelineWorker(config);
    const shas = buildDiverseCommits();

    for (const sha of shas) {
      expect(worker.runForSha(sha, codeRepo).ok).toBe(true);
    }
    const index = new MetadataIndex(metadataDbPath(config));
    const firstPaths = index.allPaths();
    // shas.length Commit notes + 1 Trail.md (regenerated in place each commit).
    expect(firstPaths.size).toBe(shas.length + 1);

    for (const sha of shas) {
      expect(worker.runForSha(sha, codeRepo, { force: true }).ok).toBe(true);
    }
    const secondPaths = index.allPaths();
    expect(secondPaths).toEqual(firstPaths);
    index.close();
  });

  it("produces exactly one note per commit", () => {
    const worker = new PipelineWorker(config);
    const shas = buildDiverseCommits();
    for (const sha of shas) {
      expect(worker.runForSha(sha, codeRepo).ok).toBe(true);
    }
    const commitsDir = path.join(
      config.vault.path,
      config.vault.project_folder,
      "Commits",
    );
    const files = readdirSync(commitsDir).filter((f) => f.endsWith(".md"));
    expect(files).toHaveLength(shas.length);
  });
});

describe("Memoization skips", () => {
  it("second run reports cached stages", () => {
    const worker = new PipelineWorker(config);
    const sha = git(["rev-parse", "HEAD"], codeRepo).trim();

    const first = worker.runForSha(sha, codeRepo);
    expect(first.stages["sentinel"]).toBe("ok");
    expect(first.stages["curator"]).toBe("ok");

    const second = worker.runForSha(sha, codeRepo);
    expect(second.stages["sentinel"]).toContain("skipped");
    expect(second.stages["curator"]).toContain("skipped");
  });

  it("force=true bypasses memoization", () => {
    const worker = new PipelineWorker(config);
    const sha = git(["rev-parse", "HEAD"], codeRepo).trim();

    worker.runForSha(sha, codeRepo);
    const forced = worker.runForSha(sha, codeRepo, { force: true });
    expect(forced.stages["sentinel"]).toBe("ok");
    expect(forced.stages["curator"]).toBe("ok");
  });
});
