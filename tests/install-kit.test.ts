/**
 * installKit tests (kp init --kit).
 *
 * Verify:
 *  - Right files land in the right places
 *  - Placeholders (__PROJECT_NAME__, __project-name-slug__) get substituted
 *  - Existing files are skipped without --force, overwritten with --force
 *  - --skip-home actually skips the $HOME write
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Config } from "../src/config.js";
import { installKit } from "../src/kit/install-kit.js";
import { makeCodeRepo, makeConfig, makeTmpDir, makeVaultRepo } from "./helpers.js";

let parent: string;
let codeRepo: string;
let vaultRepo: string;
let fakeHome: string;
let config: Config;

beforeEach(() => {
  parent = makeTmpDir();
  codeRepo = makeCodeRepo(parent);
  vaultRepo = makeVaultRepo(parent);
  fakeHome = path.join(parent, "home");
  mkdirSync(fakeHome, { recursive: true });
  config = makeConfig(parent, codeRepo, vaultRepo);
});

afterEach(() => {
  rmSync(parent, { recursive: true, force: true });
});

describe("kp init --kit (installKit)", () => {
  it("installs the 9 kit artifacts (vault/.gitignore may already be present from setup, in which case it skips)", () => {
    const result = installKit(config, { repoPath: codeRepo, homeDir: fakeHome });

    // Repo-side
    expect(existsSync(path.join(codeRepo, "CLAUDE.md"))).toBe(true);
    expect(existsSync(path.join(codeRepo, ".claude/settings.local.json"))).toBe(true);

    // Vault-side
    expect(existsSync(path.join(vaultRepo, "CLAUDE.md"))).toBe(true);
    expect(existsSync(path.join(vaultRepo, ".gitignore"))).toBe(true);
    expect(existsSync(path.join(vaultRepo, "90 Templates/research-note.md"))).toBe(true);
    expect(existsSync(path.join(vaultRepo, "90 Templates/decision-note.md"))).toBe(true);
    expect(existsSync(path.join(vaultRepo, "90 Templates/snippet-note.md"))).toBe(true);
    expect(existsSync(path.join(vaultRepo, "90 Templates/session-summary.md"))).toBe(true);

    // Home
    expect(existsSync(path.join(fakeHome, ".claude/CLAUDE.md"))).toBe(true);

    // Test fixture pre-creates a starter vault/.gitignore (for idempotency
    // tests that don't run installKit), so installKit reports 8 installed +
    // 1 skipped on a fresh fixture. The total is still 9 ops.
    expect(result.installed.length + result.skipped.length).toBe(9);
  });

  it("substitutes __PROJECT_NAME__ in CLAUDE.md and templates", () => {
    installKit(config, { repoPath: codeRepo, homeDir: fakeHome });

    const repoClaude = readFileSync(path.join(codeRepo, "CLAUDE.md"), "utf-8");
    expect(repoClaude).toContain("TestProject");
    expect(repoClaude).not.toContain("__PROJECT_NAME__");

    const vaultClaude = readFileSync(path.join(vaultRepo, "CLAUDE.md"), "utf-8");
    expect(vaultClaude).toContain("TestProject");
    expect(vaultClaude).not.toContain("__PROJECT_NAME__");

    const research = readFileSync(path.join(vaultRepo, "90 Templates/research-note.md"), "utf-8");
    expect(research).toContain("project: TestProject");
    expect(research).not.toContain("__PROJECT_NAME__");
    // slug placeholder also substituted
    expect(research).toContain("[[testproject]]");
  });

  it("skips existing files without --force", () => {
    // Pre-populate one file
    writeFileSync(path.join(codeRepo, "CLAUDE.md"), "# don't clobber me\n", { encoding: "utf-8" });

    const result = installKit(config, { repoPath: codeRepo, homeDir: fakeHome });
    expect(readFileSync(path.join(codeRepo, "CLAUDE.md"), "utf-8")).toContain("don't clobber me");
    expect(result.skipped.some((s) => s.path.endsWith("CLAUDE.md"))).toBe(true);
  });

  it("--force overwrites existing files", () => {
    writeFileSync(path.join(codeRepo, "CLAUDE.md"), "# stale\n", { encoding: "utf-8" });

    installKit(config, { repoPath: codeRepo, homeDir: fakeHome, force: true });
    const written = readFileSync(path.join(codeRepo, "CLAUDE.md"), "utf-8");
    expect(written).not.toContain("# stale");
    expect(written).toContain("TestProject");
  });

  it("--skip-home skips writing $HOME/.claude/CLAUDE.md", () => {
    const result = installKit(config, { repoPath: codeRepo, homeDir: fakeHome, skipHome: true });

    expect(existsSync(path.join(fakeHome, ".claude/CLAUDE.md"))).toBe(false);
    // 8 ops total when --skip-home (9 minus the home one). Of those, the
    // starter vault/.gitignore from the fixture is skipped → 7 installed + 1 skipped.
    expect(result.installed.length + result.skipped.length).toBe(8);
  });

  it("vault/.gitignore content includes .kp/ and Pipeline Failures", () => {
    // Force overwrite the test fixture's starter .gitignore with the kit's full one.
    installKit(config, { repoPath: codeRepo, homeDir: fakeHome, force: true });
    const ignore = readFileSync(path.join(vaultRepo, ".gitignore"), "utf-8");
    expect(ignore).toContain(".kp/");
    expect(ignore).toContain("00 Inbox/Pipeline Failures/");
    expect(ignore).toContain(".obsidian/workspace.json");
  });

  it("settings.local.json registers a SessionEnd hook calling kp session-summary", () => {
    installKit(config, { repoPath: codeRepo, homeDir: fakeHome });
    const settings = JSON.parse(
      readFileSync(path.join(codeRepo, ".claude/settings.local.json"), "utf-8"),
    );
    expect(settings.hooks?.SessionEnd?.[0]?.hooks?.[0]?.command).toBe("kp session-summary");
  });
});
