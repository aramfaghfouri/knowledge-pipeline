import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Config } from "../src/config.js";
import { metadataDbPath } from "../src/config.js";
import { Curator } from "../src/pipeline/curator.js";
import { collectCommitMeta } from "../src/pipeline/sentinel.js";
import { parseFrontmatter } from "../src/renderers/frontmatter.js";
import { MetadataIndex } from "../src/vault/metadata-index.js";
import {
  git,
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

function headSha(): string {
  return git(["rev-parse", "HEAD"], codeRepo).trim();
}

describe("Curator — basic", () => {
  it("writes a Commit note at the expected path", () => {
    const sha = headSha();
    const meta = collectCommitMeta(sha, codeRepo);

    const curator = new Curator(config);
    const result = curator.curateFromCommitMeta(meta);

    expect(result.failures).toEqual([]);
    expect(result.notes_written).toHaveLength(1);

    const written = result.notes_written[0]!;
    expect(written.note_type).toBe("commit");
    expect(written.action).toBe("created");

    const expected = path.join(
      config.vault.path,
      config.vault.project_folder,
      "Commits",
      `${meta.timestamp_iso.slice(0, 10)}-${meta.sha_short}.md`,
    );
    expect(existsSync(expected)).toBe(true);

    const text = readFileSync(expected, "utf-8");
    const [fm, body] = parseFrontmatter(text);
    expect(fm["kp_type"]).toBe("commit");
    expect(fm["kp_schema_version"]).toBe(1);
    expect(fm["project"]).toBe("TestProject");
    expect(fm["generated_for_sha"]).toBe(sha);

    expect(body).toContain("initial commit");
  });

  it("updates the metadata index alongside the file move", () => {
    const sha = headSha();
    const meta = collectCommitMeta(sha, codeRepo);

    new Curator(config).curateFromCommitMeta(meta);

    const index = new MetadataIndex(metadataDbPath(config));
    const relPath = `${config.vault.project_folder}/Commits/${meta.timestamp_iso.slice(0, 10)}-${meta.sha_short}.md`;
    const row = index.getNote(relPath);
    expect(row).not.toBeNull();
    expect(row!.kp_type).toBe("commit");
    expect(row!.project).toBe("TestProject");
    index.close();
  });

  it("cleans up the staging directory after a successful promote", () => {
    const sha = headSha();
    const meta = collectCommitMeta(sha, codeRepo);

    new Curator(config).curateFromCommitMeta(meta);

    const stagingDir = path.join(config.pipeline.failure.staging_dir, sha);
    expect(existsSync(stagingDir)).toBe(false);
  });

  it("reports 'updated' on a re-run for the same SHA", () => {
    const sha = headSha();
    const meta = collectCommitMeta(sha, codeRepo);

    const curator = new Curator(config);
    const first = curator.curateFromCommitMeta(meta);
    const second = curator.curateFromCommitMeta(meta);

    expect(first.notes_written[0]!.action).toBe("created");
    expect(second.notes_written[0]!.action).toBe("updated");
    // Same path both times — idempotent file naming (decision #6A).
    expect(first.notes_written[0]!.path).toBe(second.notes_written[0]!.path);
  });
});

describe("Curator — multiple commits", () => {
  it("two commits produce two distinct notes", () => {
    const sha1 = headSha();
    const sha2 = gitCommitFile(codeRepo, "a.py", "a\n", "second commit");

    const curator = new Curator(config);
    curator.curateFromCommitMeta(collectCommitMeta(sha1, codeRepo));
    curator.curateFromCommitMeta(collectCommitMeta(sha2, codeRepo));

    const commitsDir = path.join(
      config.vault.path,
      config.vault.project_folder,
      "Commits",
    );
    const files = readdirSync(commitsDir).filter((f) => f.endsWith(".md"));
    expect(files).toHaveLength(2);

    const names = new Set(files);
    expect([...names].some((n) => n.includes(sha1.slice(0, 7)))).toBe(true);
    expect([...names].some((n) => n.includes(sha2.slice(0, 7)))).toBe(true);
  });
});
