/**
 * Scenario factory tests.
 *
 * Each scenario is a thin git-operation helper; these tests check that
 * each produces the expected effect (file existence, commit subject,
 * git rename detection where applicable).
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { git, gitCommitFile, makeCodeRepo, makeTmpDir } from "./helpers.js";
import {
  addDependency,
  addNewModule,
  breakingSignatureChange,
  renameFile,
} from "./scenarios/index.js";

let parent: string;
let repo: string;

beforeEach(() => {
  parent = makeTmpDir();
  repo = makeCodeRepo(parent);
});

afterEach(() => {
  rmSync(parent, { recursive: true, force: true });
});

describe("scenario factories", () => {
  it("addNewModule creates a new file and a commit", () => {
    const sha = addNewModule(repo, { name: "auth" });
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(existsSync(path.join(repo, "src/auth.py"))).toBe(true);

    const subject = git(["log", "-1", "--pretty=format:%s"], repo).trim();
    expect(subject).toBe("add auth module");
  });

  it("renameFile preserves content and is detected as a rename", () => {
    writeFileSync(path.join(repo, "old.py"), "x = 1\n", { encoding: "utf-8" });
    git(["add", "old.py"], repo);
    git(["commit", "-q", "-m", "seed"], repo);

    const sha = renameFile(repo, { oldPath: "old.py", newPath: "new.py" });
    expect(sha).toMatch(/^[0-9a-f]{40}$/);

    expect(existsSync(path.join(repo, "old.py"))).toBe(false);
    expect(readFileSync(path.join(repo, "new.py"), "utf-8")).toBe("x = 1\n");

    const summary = git(["show", "--name-status", "--find-renames", "--pretty=format:", sha], repo).trim();
    expect(summary).toMatch(/^R/); // rename
  });

  it("addDependency appends to manifest", () => {
    writeFileSync(path.join(repo, "pyproject.toml"), '[project]\ndependencies = []\n', {
      encoding: "utf-8",
    });
    git(["add", "pyproject.toml"], repo);
    git(["commit", "-q", "-m", "seed manifest"], repo);

    const sha = addDependency(repo, { dependencyEntry: '"requests==2.31.0"', reason: "HTTP" });
    expect(sha).toMatch(/^[0-9a-f]{40}$/);

    const manifest = readFileSync(path.join(repo, "pyproject.toml"), "utf-8");
    expect(manifest).toContain("requests==2.31.0");
  });

  it("breakingSignatureChange replaces file content in one commit", () => {
    gitCommitFile(repo, "src/auth.py", "def verify(token): pass\n", "seed");
    const sha = breakingSignatureChange(repo, {
      filePath: "src/auth.py",
      newContent: "def verify(token, opts=None): pass\n",
    });
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(readFileSync(path.join(repo, "src/auth.py"), "utf-8")).toContain("opts=None");
  });
});
