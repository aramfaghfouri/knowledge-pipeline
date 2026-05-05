/**
 * End-to-end CLI subprocess test.
 *
 * The unit and integration tests exercise individual modules with explicit
 * paths. This test invokes the actual `kp` CLI as a child process to catch
 * launch-time regressions: CWD resolution, findConfig() walking, argv
 * parsing, stdin handling for save-note and session-summary.
 *
 * Mirrors the manual smoke test that verified Phase 1.5 ships correctly.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { git, gitInit, makeTmpDir } from "./helpers.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, "..");
const TSX_BIN = path.join(REPO_ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const CLI_ENTRY = path.join(REPO_ROOT, "src", "cli.ts");

/** Resolve tsx through the pnpm-managed location if the symlink form is missing. */
function resolveTsx(): string {
  if (existsSync(TSX_BIN)) return TSX_BIN;
  // Fall back to the pnpm store layout: node_modules/.pnpm/tsx@<v>/node_modules/tsx/dist/cli.mjs
  const pnpmDir = path.join(REPO_ROOT, "node_modules", ".pnpm");
  const { readdirSync } = require("node:fs") as typeof import("node:fs");
  if (!existsSync(pnpmDir)) throw new Error(`tsx not found at ${TSX_BIN} and no .pnpm dir`);
  const entries = readdirSync(pnpmDir).filter((n) => n.startsWith("tsx@"));
  if (entries.length === 0) throw new Error(`no tsx@<version> in ${pnpmDir}`);
  // entries[0] is fine — there's only one tsx version installed.
  const candidate = path.join(pnpmDir, entries[0]!, "node_modules", "tsx", "dist", "cli.mjs");
  if (!existsSync(candidate)) throw new Error(`tsx not found at ${candidate}`);
  return candidate;
}

interface CliResult {
  stdout: string;
  stderr: string;
  status: number;
}

function runCli(args: string[], cwd: string, stdin?: string): CliResult {
  const tsx = resolveTsx();
  const result = spawnSync("node", [tsx, CLI_ENTRY, ...args], {
    cwd,
    encoding: "utf-8",
    input: stdin,
    timeout: 30_000,
  });
  return {
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    status: result.status ?? 1,
  };
}

let parent: string;
let codeRepo: string;
let vault: string;
let fakeHome: string;

beforeEach(() => {
  parent = makeTmpDir("kp-e2e-");
  codeRepo = path.join(parent, "code");
  vault = path.join(parent, "vault");
  fakeHome = path.join(parent, "home");
  mkdirSync(codeRepo, { recursive: true });
  mkdirSync(vault, { recursive: true });
  mkdirSync(fakeHome, { recursive: true });

  gitInit(codeRepo);
  writeFileSync(path.join(codeRepo, "README.md"), "# Demo\n", { encoding: "utf-8" });
  git(["add", "README.md"], codeRepo);
  git(["commit", "-q", "-m", "initial"], codeRepo);

  gitInit(vault);
  writeFileSync(path.join(vault, "README.md"), "# vault\n", { encoding: "utf-8" });
  git(["add", "README.md"], vault);
  git(["commit", "-q", "-m", "initial"], vault);

  // Real-shaped config that points at the test directories
  const cfg = `
[project]
name = "Demo"
slug = "demo"

[vault]
path = "${vault}"
project_folder = "01 Projects/Demo"

[pipeline]
queue_path = "${path.join(parent, "queue.jsonl")}"

[pipeline.failure]
staging_dir = "${path.join(parent, "staging")}"
`;
  writeFileSync(path.join(codeRepo, "vault-pipeline.toml"), cfg, { encoding: "utf-8" });
});

afterEach(() => {
  rmSync(parent, { recursive: true, force: true });
});

describe("kp CLI end-to-end", () => {
  it("init --kit installs all 9 artifacts when invoked from the repo root", () => {
    const r = runCli(["init", "--kit", "--skip-home"], codeRepo);
    expect(r.status, `stderr: ${r.stderr}`).toBe(0);

    // Repo-side
    expect(existsSync(path.join(codeRepo, "CLAUDE.md"))).toBe(true);
    expect(existsSync(path.join(codeRepo, ".claude/settings.local.json"))).toBe(true);

    // Vault-side
    expect(existsSync(path.join(vault, "CLAUDE.md"))).toBe(true);
    expect(existsSync(path.join(vault, ".gitignore"))).toBe(true);
    expect(existsSync(path.join(vault, "90 Templates/research-note.md"))).toBe(true);
    expect(existsSync(path.join(vault, "90 Templates/decision-note.md"))).toBe(true);
    expect(existsSync(path.join(vault, "90 Templates/snippet-note.md"))).toBe(true);
    expect(existsSync(path.join(vault, "90 Templates/session-summary.md"))).toBe(true);

    // Repo CLAUDE.md should have placeholders substituted
    const repoClaude = readFileSync(path.join(codeRepo, "CLAUDE.md"), "utf-8");
    expect(repoClaude).toContain("Demo"); // __PROJECT_NAME__ → Demo
    expect(repoClaude).not.toContain("__PROJECT_NAME__");
  });

  it("init --kit doesn't clobber an existing edited config", () => {
    const before = readFileSync(path.join(codeRepo, "vault-pipeline.toml"), "utf-8");
    const r = runCli(["init", "--kit", "--skip-home"], codeRepo);
    expect(r.status).toBe(0);
    const after = readFileSync(path.join(codeRepo, "vault-pipeline.toml"), "utf-8");
    expect(after).toBe(before);
  });

  it("save-note (stdin) routes by type to the right vault folder", () => {
    const r = runCli(
      ["save-note", "--type", "research", "--title", "JWT findings", "--stdin-body"],
      codeRepo,
      "JWT refresh tokens are tricky.",
    );
    expect(r.status, `stderr: ${r.stderr}`).toBe(0);
    expect(r.stdout).toContain("01 Projects/Demo/Research/");

    // File should actually exist with the expected content
    const target = path.join(vault, "01 Projects/Demo/Research/2026-05-04-jwt-findings.md");
    // The exact date could differ if test runs across midnight; tolerate that.
    const dirEntries = require("node:fs").readdirSync(
      path.join(vault, "01 Projects/Demo/Research"),
    );
    const file = dirEntries.find((f: string) => f.endsWith("-jwt-findings.md"));
    expect(file).toBeDefined();
    if (file) {
      const content = readFileSync(
        path.join(vault, "01 Projects/Demo/Research", file),
        "utf-8",
      );
      expect(content).toContain("JWT refresh tokens are tricky.");
      expect(content).toContain("project: Demo");
      expect(content).toContain("type: research");
    }
    void target;
  });

  it("run-once produces a Commit note + Trail.md with correct cross-references", () => {
    // Make a real commit to document
    writeFileSync(path.join(codeRepo, "server.py"), "def serve(): pass\n", { encoding: "utf-8" });
    git(["add", "server.py"], codeRepo);
    git(["commit", "-q", "-m", "add server"], codeRepo);
    const sha = git(["rev-parse", "HEAD"], codeRepo).trim();

    const r = runCli(["run-once", sha, "-r", codeRepo], codeRepo);
    expect(r.status, `stderr: ${r.stderr}`).toBe(0);
    expect(r.stdout).toContain("OK");
    expect(r.stdout).toContain("01 Projects/Demo/Commits/");
    expect(r.stdout).toContain("01 Projects/Demo/Trail.md");

    const sha7 = sha.slice(0, 7);
    const commitNotes = require("node:fs")
      .readdirSync(path.join(vault, "01 Projects/Demo/Commits"))
      .filter((f: string) => f.endsWith(`-${sha7}.md`));
    expect(commitNotes.length).toBe(1);

    const trail = readFileSync(path.join(vault, "01 Projects/Demo/Trail.md"), "utf-8");
    expect(trail).toContain(`code \`${sha7}\``);
    expect(trail).toContain("add server");
    expect(trail).toContain(`Commits/${commitNotes[0].replace(/\.md$/, "")}`);

    // Vault git log should have 3 entries: initial, code-sha doc, trail update
    const log = git(["log", "--pretty=format:%s"], vault).trim().split("\n");
    expect(log.length).toBe(3);
    expect(log[0]).toBe(`kp: ${sha7} trail update for add server`);
    expect(log[1]).toBe(`kp: ${sha7} add server`);
    expect(log[2]).toBe("initial");
  });

  it("session-summary (stdin JSON) writes a stub to 00 Inbox/Session Summaries", () => {
    const payload = JSON.stringify({
      session_id: "abc12345-test",
      cwd: codeRepo,
      hook_event_name: "SessionEnd",
      reason: "user_quit",
      transcript_path: "/tmp/transcript.jsonl",
    });
    const r = runCli(["session-summary"], codeRepo, payload);
    expect(r.status, `stderr: ${r.stderr}`).toBe(0);
    expect(r.stdout).toContain("00 Inbox/Session Summaries/");

    const dir = path.join(vault, "00 Inbox/Session Summaries");
    const entries = require("node:fs").readdirSync(dir);
    expect(entries.length).toBe(1);
    const content = readFileSync(path.join(dir, entries[0]), "utf-8");
    expect(content).toContain("session_id: abc12345-test");
    expect(content).toContain("reason: user_quit");
  });

  it("findConfig walks up from a subdirectory of the repo", () => {
    const sub = path.join(codeRepo, "src", "deep", "nested");
    mkdirSync(sub, { recursive: true });
    const r = runCli(
      ["save-note", "--type", "snippet", "--title", "from-deep", "--stdin-body"],
      sub,
      "snippet body",
    );
    expect(r.status, `stderr: ${r.stderr}`).toBe(0);
    expect(r.stdout).toContain("01 Projects/Demo/Snippets/");
  });

  it("status --json emits a queue + cost report on a fresh vault", () => {
    // No commits documented yet; no telemetry yet. Output should be valid JSON
    // with zeroed rollups and no failures.
    const r = runCli(["status", "--json"], codeRepo);
    expect(r.status, `stderr: ${r.stderr}`).toBe(0);
    const report = JSON.parse(r.stdout);
    expect(report.queue_depth).toBe(0);
    expect(report.recent_failures).toEqual([]);
    expect(report.last_successful_commit_path).toBe(null);
    expect(report.cost_last_7_days.total_calls).toBe(0);
    expect(report.cost_last_7_days.total_cost_usd).toBe(0);
  });

  it("status (formatted) renders human-readable output", () => {
    const r = runCli(["status"], codeRepo);
    expect(r.status, `stderr: ${r.stderr}`).toBe(0);
    expect(r.stdout).toContain("Knowledge Pipeline status");
    expect(r.stdout).toContain("Queue depth: 0");
    expect(r.stdout).toContain("Cost (last 7 days)");
  });

  it("status reports a successful commit after run-once lands one", () => {
    // Make a commit, run-once, then check status.
    writeFileSync(path.join(codeRepo, "x.py"), "x = 1\n", { encoding: "utf-8" });
    git(["add", "x.py"], codeRepo);
    git(["commit", "-q", "-m", "add x"], codeRepo);
    const sha = git(["rev-parse", "HEAD"], codeRepo).trim();

    const r1 = runCli(["run-once", sha, "-r", codeRepo], codeRepo);
    expect(r1.status).toBe(0);

    const r2 = runCli(["status", "--json"], codeRepo);
    const report = JSON.parse(r2.stdout);
    expect(report.last_successful_commit_path).toContain(`-${sha.slice(0, 7)}.md`);
  });

  it("doctor reports Phase 2 disabled when ANTHROPIC_API_KEY is unset", () => {
    // Ensure no .env is present
    const r = runCli(["doctor"], codeRepo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("Phase 2 (LLM enrichment):");
    expect(r.stdout).toContain("Phase 2 disabled: ANTHROPIC_API_KEY env var not set");
  });

  it("doctor reports Phase 2 enabled when ANTHROPIC_API_KEY is set via .env", () => {
    // Drop a .env in the repo root so loadEnv finds it
    writeFileSync(path.join(codeRepo, ".env"), "ANTHROPIC_API_KEY=sk-test-fake\n", {
      encoding: "utf-8",
    });
    // Inject Phase 2 agent configs into vault-pipeline.toml
    const cfg = readFileSync(path.join(codeRepo, "vault-pipeline.toml"), "utf-8");
    writeFileSync(
      path.join(codeRepo, "vault-pipeline.toml"),
      cfg +
        `
[agents.impact_mapper]
model = "claude-sonnet-4-6"
prompt = "impact_mapper.md"

[agents.change_narrator]
model = "claude-sonnet-4-6"
prompt = "change_narrator.md"

[agents.decision_archaeologist]
model = "claude-sonnet-4-6"
prompt = "decision_archaeologist.md"
`,
      { encoding: "utf-8" },
    );
    const r = runCli(["doctor"], codeRepo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("Phase 2 enabled");
    expect(r.stdout).toContain('gitnexus.endpoint = "stub"');
    expect(r.stdout).toContain("[agents.impact_mapper] configured");
    expect(r.stdout).toContain("[agents.change_narrator] configured");
    expect(r.stdout).toContain("[agents.decision_archaeologist] configured");
  });

  it("doctor warns when gitnexus.endpoint is not 'stub' and not yet supported", () => {
    writeFileSync(path.join(codeRepo, ".env"), "ANTHROPIC_API_KEY=sk-test-fake\n");
    const cfg = readFileSync(path.join(codeRepo, "vault-pipeline.toml"), "utf-8");
    writeFileSync(
      path.join(codeRepo, "vault-pipeline.toml"),
      cfg + `\n[gitnexus]\nendpoint = "https://gitnexus.example.com/mcp"\n`,
    );
    const r = runCli(["doctor"], codeRepo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("not yet supported");
  });

  it("daemon --help is reachable", () => {
    const r = runCli(["daemon", "--help"], codeRepo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("Run continuously");
    expect(r.stdout).toContain("--interval");
  });

  it("eval --help is reachable", () => {
    const r = runCli(["eval", "--help"], codeRepo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("AI eval");
    expect(r.stdout).toContain("--snapshot-only");
  });

  it("eval --snapshot-only emits the project folder content", () => {
    // First, get a Commit note in the vault
    writeFileSync(path.join(codeRepo, "x.py"), "x = 1\n", { encoding: "utf-8" });
    git(["add", "x.py"], codeRepo);
    git(["commit", "-q", "-m", "add x"], codeRepo);
    const sha = git(["rev-parse", "HEAD"], codeRepo).trim();
    runCli(["run-once", sha, "-r", codeRepo], codeRepo);

    // Now snapshot
    const r = runCli(["eval", "--snapshot-only"], codeRepo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("# Vault snapshot");
    // Should contain the Commit note we just made
    expect(r.stdout).toContain(sha.slice(0, 7));
  });
});
