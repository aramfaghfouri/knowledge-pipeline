import { rmSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { collectCommitMeta } from "../src/pipeline/sentinel.js";
import {
  git,
  gitCommit,
  gitCommitFile,
  makeCodeRepo,
  makeTmpDir,
} from "./helpers.js";

let parent: string;
let codeRepo: string;

beforeEach(() => {
  parent = makeTmpDir();
  codeRepo = makeCodeRepo(parent);
});

afterEach(() => {
  rmSync(parent, { recursive: true, force: true });
});

describe("Sentinel — simple commits", () => {
  it("initial commit has no parents", () => {
    const sha = git(["rev-parse", "HEAD"], codeRepo).trim();
    const meta = collectCommitMeta(sha, codeRepo);
    expect(meta.sha).toBe(sha);
    expect(meta.sha_short).toBe(sha.slice(0, 7));
    expect(meta.parent_shas).toEqual([]);
    expect(meta.is_merge_commit).toBe(false);
    expect(meta.message_subject).toBe("initial commit");
    expect(meta.author_name).toBe("Test User");
    expect(meta.author_email).toBe("test@example.com");
    expect(meta.branch).toBe("main");
  });

  it("modify-file commit produces M change_type with stats", () => {
    const sha = gitCommitFile(codeRepo, "README.md", "# updated\n", "modify readme");
    const meta = collectCommitMeta(sha, codeRepo);

    expect(meta.changed_files).toHaveLength(1);
    const cf = meta.changed_files[0]!;
    expect(cf.path).toBe("README.md");
    expect(cf.change_type).toBe("M");
    expect(cf.additions).toBeGreaterThanOrEqual(1);
    expect(cf.deletions).toBeGreaterThanOrEqual(1);
    expect(meta.additions_total).toBe(cf.additions);
    expect(meta.deletions_total).toBe(cf.deletions);
  });

  it("add-file commit produces A with no deletions", () => {
    const sha = gitCommitFile(codeRepo, "src/server.py", "print('hi')\n", "add server");
    const meta = collectCommitMeta(sha, codeRepo);
    expect(meta.changed_files).toHaveLength(1);
    const cf = meta.changed_files[0]!;
    expect(cf.path).toBe("src/server.py");
    expect(cf.change_type).toBe("A");
    expect(cf.deletions).toBe(0);
    expect(cf.additions).toBeGreaterThanOrEqual(1);
  });

  it("multi-file commit lists every file", () => {
    writeFileSync(path.join(codeRepo, "a.py"), "a\n");
    writeFileSync(path.join(codeRepo, "b.py"), "b\n");
    git(["add", "a.py", "b.py"], codeRepo);
    const sha = gitCommit(codeRepo, "two files");

    const meta = collectCommitMeta(sha, codeRepo);
    const paths = meta.changed_files.map((cf) => cf.path).sort();
    expect(paths).toEqual(["a.py", "b.py"]);
    for (const cf of meta.changed_files) {
      expect(cf.change_type).toBe("A");
    }
  });
});

describe("Sentinel — renames", () => {
  it("captures rename as R with rename_from set", () => {
    gitCommitFile(codeRepo, "oldname.py", "x\n".repeat(20), "add file to rename");
    git(["mv", "oldname.py", "newname.py"], codeRepo);
    const sha = gitCommit(codeRepo, "rename file");

    const meta = collectCommitMeta(sha, codeRepo);
    expect(meta.changed_files).toHaveLength(1);
    const cf = meta.changed_files[0]!;
    expect(cf.change_type).toBe("R");
    expect(cf.path).toBe("newname.py");
    expect(cf.rename_from).toBe("oldname.py");
  });
});

describe("Sentinel — deletes", () => {
  it("records D for removed files", () => {
    gitCommitFile(codeRepo, "doomed.py", "x\n", "add doomed");
    unlinkSync(path.join(codeRepo, "doomed.py"));
    git(["add", "-A"], codeRepo);
    const sha = gitCommit(codeRepo, "delete doomed");

    const meta = collectCommitMeta(sha, codeRepo);
    expect(meta.changed_files).toHaveLength(1);
    const cf = meta.changed_files[0]!;
    expect(cf.change_type).toBe("D");
    expect(cf.path).toBe("doomed.py");
  });
});

describe("Sentinel — merges", () => {
  it("merge commit reports multiple parents", () => {
    gitCommitFile(codeRepo, "feature.py", "feat\n", "feature work on main");

    git(["checkout", "-b", "side"], codeRepo);
    git(["reset", "--hard", "HEAD~1"], codeRepo);
    writeFileSync(path.join(codeRepo, "side.py"), "side\n");
    git(["add", "side.py"], codeRepo);
    gitCommit(codeRepo, "side work");

    git(["checkout", "main"], codeRepo);
    git(
      [
        "-c",
        "user.email=test@example.com",
        "-c",
        "user.name=Test User",
        "merge",
        "--no-ff",
        "-m",
        "merge side",
        "side",
      ],
      codeRepo,
    );
    const mergeSha = git(["rev-parse", "HEAD"], codeRepo).trim();

    const meta = collectCommitMeta(mergeSha, codeRepo);
    expect(meta.parent_shas).toHaveLength(2);
    expect(meta.is_merge_commit).toBe(true);
    expect(meta.message_subject).toBe("merge side");
  });
});

describe("Sentinel — message body", () => {
  it("captures multi-paragraph body up to --BODYEND-- sentinel", () => {
    writeFileSync(path.join(codeRepo, "x.py"), "x\n");
    git(["add", "x.py"], codeRepo);
    git(
      [
        "-c",
        "user.email=test@example.com",
        "-c",
        "user.name=Test User",
        "commit",
        "-m",
        "subject line",
        "-m",
        "First body paragraph.\n\nSecond body paragraph.",
      ],
      codeRepo,
    );
    const sha = git(["rev-parse", "HEAD"], codeRepo).trim();
    const meta = collectCommitMeta(sha, codeRepo);
    expect(meta.message_subject).toBe("subject line");
    expect(meta.message_body).toContain("First body paragraph.");
    expect(meta.message_body).toContain("Second body paragraph.");
  });
});
