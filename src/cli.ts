#!/usr/bin/env node
/**
 * Command-line interface for the knowledge pipeline.
 *
 * Subcommands:
 *   kp init [--kit]          Scaffold config; optionally install kit content files.
 *   kp run-once <sha>        Run the pipeline for one specific commit (sync).
 *   kp replay <sha>          Force a re-run, ignoring memoization.
 *   kp drain                 Process all queued entries.
 *   kp enqueue <sha>         Add a SHA to the queue (used by post-commit hook).
 *   kp rebuild-index         Rebuild the SQLite metadata index from filesystem.
 *   kp doctor                Smoke-check the configuration and dependencies.
 *   kp save-note             Manual save path for Claude Code sessions.
 *   kp session-summary       SessionEnd hook handler — reads JSON from stdin.
 */

import { copyFileSync, existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { Command } from "commander";

import type { Config } from "./config.js";
import { findConfig, loadConfig, metadataDbPath } from "./config.js";
import { buildStatus, formatStatusReport } from "./cli-status.js";
import {
  buildProjectSnapshot,
  defaultQuestionsPath,
  loadQuestions,
  writeEvalReport,
} from "./cli-eval.js";
import { installKit } from "./kit/install-kit.js";
import { saveNote } from "./kit/save-note.js";
import type { SaveNoteType } from "./kit/save-note.js";
import { writeSessionSummary } from "./kit/session-summary.js";
import { bootstrapPhase2, loadEnv } from "./phase2-bootstrap.js";
import { PipelineQueue, PipelineWorker } from "./pipeline/index.js";
import type { WorkerResult } from "./pipeline/index.js";
import { rtkAvailable } from "./rtk-wrapper.js";
import { MetadataIndex } from "./vault/metadata-index.js";

function load(): Config {
  // Re-throws on failure. Callers either present their own user-friendly
  // message (e.g. `kp doctor`) or fall back to the default die-with-message
  // path via `loadOrDie`.
  const cfgPath = findConfig();
  return loadConfig(cfgPath);
}

/** Detect placeholder values that survived from `kp init`. Returns null
 *  when config looks edited; otherwise returns a human-readable reason. */
function detectPlaceholderConfig(config: Config): string | null {
  // New-style obvious placeholders.
  if (config.project.name.includes("CHANGEME") || config.project.slug.includes("changeme")) {
    return `[project].name and [project].slug still hold the placeholder values from \`kp init\` (they contain "CHANGEME").`;
  }
  if (config.vault.path.includes("CHANGEME")) {
    return `[vault].path is still the placeholder from \`kp init\` (contains "CHANGEME").`;
  }
  // Legacy placeholders from earlier versions of the example config.
  if (config.project.name === "MyProject" || config.project.slug === "myproject") {
    return `[project].name and [project].slug still hold the placeholder values "MyProject" / "myproject" from an older \`kp init\`.`;
  }
  if (
    config.vault.path === "/abs/path/to/vault" ||
    config.vault.path.startsWith("/abs/path/to/")
  ) {
    return `[vault].path is still the placeholder "/abs/path/to/vault" from an older \`kp init\`.`;
  }
  return null;
}

/** Load config and verify the vault is set up. Exits with a clear message
 *  on any blocking problem (placeholders, missing vault dir, etc.). */
function loadOrDie(): Config {
  let config: Config;
  try {
    config = load();
  } catch (exc) {
    console.error(exc instanceof Error ? exc.message : String(exc));
    process.exit(2);
  }

  const placeholderReason = detectPlaceholderConfig(config);
  if (placeholderReason !== null) {
    console.error(`✗ Configuration not finished: ${placeholderReason}`);
    console.error(
      `\n  Edit vault-pipeline.toml and set:\n` +
        `    [project].name and [project].slug to your project's name\n` +
        `    [vault].path to the absolute path of your Obsidian vault\n` +
        `\n  Then re-run \`kp doctor\` to verify, and only proceed once doctor reports clean.`,
    );
    process.exit(2);
  }

  if (!existsSync(config.vault.path)) {
    console.error(`✗ Vault root does not exist: ${config.vault.path}`);
    console.error(
      `\n  To fix, either:\n` +
        `    - Create the directory: \`mkdir -p "${config.vault.path}"\`\n` +
        `    - Or fix [vault].path in vault-pipeline.toml to point at an existing Obsidian vault.\n` +
        `\n  Then re-run \`kp doctor\` to verify.`,
    );
    process.exit(2);
  }

  return config;
}

function printResult(result: WorkerResult): void {
  const tag = result.ok ? "OK" : "FAIL";
  console.log(`[${result.sha.slice(0, 7)}] ${tag}`);
  for (const [stage, status] of Object.entries(result.stages)) {
    console.log(`  ${stage}: ${status}`);
  }
  if (result.notes_written && result.notes_written.length > 0) {
    console.log("  notes_written:");
    for (const p of result.notes_written) {
      console.log(`    - ${p}`);
    }
  }
  if (result.vault_sha) {
    console.log(`  vault_sha: ${result.vault_sha.slice(0, 7)}`);
  }
}

const program = new Command();
program
  .name("kp")
  .description("Knowledge Pipeline CLI")
  .version("0.1.0");

program
  .command("init")
  .description("Copy the example config into the current directory; optionally install kit content.")
  .option("-t, --target <path>", "Where to write the example config", "vault-pipeline.toml")
  .option("--kit", "Also install kit content files (CLAUDE.md, templates, hooks). Requires the config to exist.")
  .option("--force", "Overwrite existing kit files. Only meaningful with --kit.")
  .option("--skip-home", "Skip writing $HOME/.claude/CLAUDE.md when installing kit. Mostly for tests.")
  .action((opts: { target: string; kit?: boolean; force?: boolean; skipHome?: boolean }) => {
    // Step 1: scaffold the example config (unless one already exists at the target).
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidates = [
      path.resolve(here, "..", "vault-pipeline.toml.example"),
      path.resolve(here, "..", "..", "vault-pipeline.toml.example"),
    ];
    const example = candidates.find(existsSync);
    if (!example) {
      console.error(
        `Example config not found in any of:\n  ${candidates.join("\n  ")}\nReinstall the package.`,
      );
      process.exit(2);
    }
    if (existsSync(opts.target)) {
      console.log(`${opts.target} already exists — leaving it alone.`);
    } else {
      copyFileSync(example, opts.target);
      console.log(
        `Wrote ${opts.target}.\n\n` +
          `NEXT STEP — edit the file before running anything else:\n` +
          `  Required edits (look for "CHANGEME"):\n` +
          `    [project].name           — your project's human-readable name\n` +
          `    [project].slug           — short slug for filenames\n` +
          `    [vault].path             — absolute path to your Obsidian vault\n` +
          `    [vault].project_folder   — folder inside the vault for this project\n\n` +
          `Then run \`kp doctor\` to verify the configuration is valid.\n` +
          `Do NOT run \`kp drain\` or \`kp run-once\` until \`kp doctor\` reports clean.`,
      );
    }

    // Step 2: optionally install kit content files. Requires a loadable config,
    // so it must be edited first if the user just scaffolded.
    if (opts.kit) {
      let config: Config;
      try {
        config = loadConfig(opts.target);
      } catch (exc) {
        console.error(
          `--kit needs a valid vault-pipeline.toml. ` +
            `Edit ${opts.target} to set vault.path and project.{name,slug}, then re-run with --kit.`,
        );
        console.error(`(parse error: ${exc instanceof Error ? exc.message : String(exc)})`);
        process.exit(2);
      }
      const result = installKit(config, {
        // Repo path = directory containing vault-pipeline.toml. Using
        // process.cwd() would be wrong when kp is invoked from elsewhere.
        repoPath: path.dirname(path.resolve(opts.target)),
        force: !!opts.force,
        skipHome: !!opts.skipHome,
      });
      console.log(`\nKit installation:`);
      for (const p of result.installed) console.log(`  ✓ wrote ${p}`);
      for (const s of result.skipped) console.log(`  - skipped ${s.path} (${s.reason})`);
      if (result.installed.length === 0 && result.skipped.length > 0) {
        console.log(
          `\nNothing new installed. Pass --force to overwrite or remove specific files first.`,
        );
      }
    }
  });

program
  .command("run-once")
  .description(
    "Run the pipeline for one commit. Auto-detects Phase 2 from ANTHROPIC_API_KEY env var.",
  )
  .argument("<sha>", "Commit SHA in the code repo")
  .option("-r, --repo <path>", "Path to the code repo", process.cwd())
  .option("--force", "Ignore memoization and re-run all stages")
  .option("--no-phase2", "Force the Phase 1.5 path even if Phase 2 is configured")
  .action(async (sha: string, opts: { repo: string; force?: boolean; phase2?: boolean }) => {
    await loadEnv(opts.repo);
    const config = loadOrDie();
    const configDir = path.dirname(findConfig());
    const phase2 = opts.phase2 === false ? null : bootstrapPhase2(config, configDir).deps;
    const worker = new PipelineWorker(config, phase2 ?? undefined);
    const result = phase2
      ? await worker.runForShaAsync(sha, opts.repo, { force: !!opts.force })
      : worker.runForSha(sha, opts.repo, { force: !!opts.force });
    printResult(result);
    if (!result.ok) process.exit(1);
  });

program
  .command("replay")
  .description("Force a re-run of all stages for the given SHA.")
  .argument("<sha>", "Commit SHA")
  .option("-r, --repo <path>", "Path to the code repo", process.cwd())
  .option("--no-phase2", "Force the Phase 1.5 path even if Phase 2 is configured")
  .action(async (sha: string, opts: { repo: string; phase2?: boolean }) => {
    await loadEnv(opts.repo);
    const config = loadOrDie();
    const configDir = path.dirname(findConfig());
    const phase2 = opts.phase2 === false ? null : bootstrapPhase2(config, configDir).deps;
    const worker = new PipelineWorker(config, phase2 ?? undefined);
    const result = phase2
      ? await worker.runForShaAsync(sha, opts.repo, { force: true })
      : worker.runForSha(sha, opts.repo, { force: true });
    printResult(result);
    if (!result.ok) process.exit(1);
  });

program
  .command("drain")
  .description("Process every queued entry, oldest first.")
  .action(async () => {
    await loadEnv(process.cwd());
    const config = loadOrDie();
    const configDir = path.dirname(findConfig());
    const queue = new PipelineQueue(
      config.pipeline.queue_path,
      config.pipeline.queue_max_depth,
    );
    const phase2 = bootstrapPhase2(config, configDir).deps;
    const worker = new PipelineWorker(config, phase2 ?? undefined);
    const results = await worker.drainQueue(queue);
    if (results.length === 0) {
      console.log("Queue empty.");
      return;
    }
    for (const r of results) printResult(r);
  });

program
  .command("daemon")
  .description(
    "Run continuously, draining the queue every N seconds. Auto-detects Phase 2.",
  )
  .option("-i, --interval <seconds>", "Poll interval in seconds", "5")
  .option("--no-phase2", "Force the Phase 1.5 path even if Phase 2 is configured")
  .action(async (opts: { interval: string; phase2?: boolean }) => {
    await loadEnv(process.cwd());
    const config = loadOrDie();
    const configDir = path.dirname(findConfig());
    const queue = new PipelineQueue(
      config.pipeline.queue_path,
      config.pipeline.queue_max_depth,
    );
    const phase2 = opts.phase2 === false ? null : bootstrapPhase2(config, configDir).deps;
    const worker = new PipelineWorker(config, phase2 ?? undefined);
    const intervalSec = Math.max(1, Number.parseInt(opts.interval, 10));

    console.log(`kp daemon started (interval ${intervalSec}s, phase2 ${phase2 ? "enabled" : "disabled"}).`);
    console.log(`Queue: ${config.pipeline.queue_path}`);
    console.log("Press Ctrl-C to stop.");

    let running = true;
    let inFlight = false;
    const shutdown = (signal: string) => {
      if (!running) return;
      running = false;
      console.log(`\nReceived ${signal}, finishing in-flight work and exiting...`);
    };
    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));

    while (running) {
      if (!inFlight) {
        const depth = await queue.depth();
        if (depth > 0) {
          inFlight = true;
          try {
            const results = await worker.drainQueue(queue);
            for (const r of results) {
              const status = r.ok ? "✓" : "✗";
              const firstNote = r.notes_written?.[0] ?? "(no notes)";
              console.log(`[${new Date().toISOString()}] ${status} ${r.sha.slice(0, 7)} → ${firstNote}`);
              if (!r.ok) {
                for (const [stage, status] of Object.entries(r.stages)) {
                  if (typeof status === "string" && status.startsWith("failed")) {
                    console.log(`    ${stage}: ${status}`);
                  }
                }
              }
            }
          } catch (exc) {
            console.error(`[${new Date().toISOString()}] daemon error: ${exc instanceof Error ? exc.message : String(exc)}`);
          } finally {
            inFlight = false;
          }
        }
      }
      const sleepMs = intervalSec * 1000;
      const start = Date.now();
      while (running && Date.now() - start < sleepMs) {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    console.log("kp daemon stopped.");
  });

program
  .command("enqueue")
  .description("Add a SHA to the queue. Called by the post-commit hook.")
  .argument("<sha>", "Commit SHA")
  .option("-r, --repo <path>", "Path to the code repo", process.cwd())
  .action(async (sha: string, opts: { repo: string }) => {
    const config = loadOrDie();
    const queue = new PipelineQueue(
      config.pipeline.queue_path,
      config.pipeline.queue_max_depth,
    );
    const out = await queue.enqueue(sha, opts.repo);
    if (out.dropped) {
      console.error(`Queue overflow: dropped oldest entry ${out.dropped.sha.slice(0, 7)}.`);
    }
    const depth = await queue.depth();
    console.log(`Enqueued ${sha.slice(0, 7)} (depth: ${depth})`);
  });

program
  .command("rebuild-index")
  .description("Rebuild the SQLite metadata index from the vault filesystem.")
  .action(() => {
    const config = loadOrDie();
    const index = new MetadataIndex(metadataDbPath(config));
    const count = index.rebuild(config.vault.path, config.vault.project_folder);
    console.log(`Rebuilt metadata index: ${count} notes.`);
  });

program
  .command("doctor")
  .description("Smoke-check the configuration and dependencies.")
  .action(async () => {
    await loadEnv(process.cwd());
    console.log("Config:");
    let config: Config;
    const problems: string[] = [];
    try {
      config = load();
      console.log("  ✓ vault-pipeline.toml found");
      console.log(`  Project: ${config.project.name} (${config.project.slug})`);
      console.log(`  Vault root: ${config.vault.path}`);
      console.log(`  Project folder: ${path.join(config.vault.path, config.vault.project_folder)}`);

      // Detect unedited placeholder values from the example config.
      const placeholderReason = detectPlaceholderConfig(config);
      if (placeholderReason !== null) {
        console.log(`  ✗ ${placeholderReason}`);
        problems.push(
          "Edit vault-pipeline.toml: set [project].name, [project].slug, " +
            "and [vault].path to real values (vault.path must be an absolute path " +
            "to your Obsidian vault directory).",
        );
      } else if (!existsSync(config.vault.path)) {
        console.log("  ✗ vault root does not exist");
        problems.push(
          `Create the vault directory or fix [vault].path:\n    mkdir -p "${config.vault.path}"\n    # then re-run \`kp doctor\``,
        );
      } else {
        console.log("  ✓ vault root exists");
      }
    } catch (exc) {
      const msg = exc instanceof Error ? exc.message : String(exc);
      console.error(`  ✗ ${msg}`);
      console.error(
        `\n  Current directory: ${process.cwd()}\n` +
          `  To fix: cd into your code repo and run \`kp init\` to scaffold vault-pipeline.toml,\n` +
          `  then edit [project], [vault], and [pipeline] sections, then re-run \`kp doctor\`.`,
      );
      process.exit(2);
    }

    console.log("\nDependencies:");
    if (rtkAvailable()) {
      console.log("  ✓ rtk: available");
    } else {
      console.log("  ⚠ rtk: not on PATH (fallback to plain git)");
    }

    // Native bindings check — better-sqlite3 needs a compiled .node binary.
    // pnpm 9+ defaults to skipping postinstall scripts, so this fails silently
    // until first use. Catch it here with a friendly diagnostic.
    try {
      // We avoid touching the real vault DB; just instantiate against a temp path
      // to confirm the native binding loads.
      const tmpDb = path.join(
        process.env.TMPDIR ?? "/tmp",
        `kp-doctor-${process.pid}.sqlite`,
      );
      const probe = new MetadataIndex(tmpDb);
      probe.close?.();
      try {
        const fs = await import("node:fs");
        fs.rmSync(tmpDb, { force: true });
      } catch {
        // best-effort cleanup
      }
      console.log("  ✓ better-sqlite3: native binding loads");
    } catch (exc) {
      const msg = exc instanceof Error ? exc.message : String(exc);
      console.log("  ✗ better-sqlite3: native binding failed to load");
      problems.push(
        "better-sqlite3 native binding is missing or not built for this platform.\n" +
          "    To fix:\n" +
          "      cd <install-dir>   # likely ~/.local/lib/knowledge-pipeline\n" +
          "      pnpm rebuild better-sqlite3\n" +
          "    If that fails (e.g. \"There are no packages awaiting approval\"):\n" +
          "      rm -rf node_modules pnpm-lock.yaml\n" +
          "      pnpm install   # this package's package.json pins better-sqlite3 in onlyBuiltDependencies\n" +
          `    Underlying error: ${msg.split("\\n")[0]}`,
      );
    }

    console.log("\nQueue:");
    const queue = new PipelineQueue(
      config.pipeline.queue_path,
      config.pipeline.queue_max_depth,
    );
    const depth = await queue.depth();
    console.log(`  Depth: ${depth} / ${config.pipeline.queue_max_depth}`);
    console.log(`  Path: ${config.pipeline.queue_path}`);

    console.log("\nPhase 2 (LLM enrichment):");
    const configDir = path.dirname(findConfig());
    const bootstrap = bootstrapPhase2(config, configDir);
    if (bootstrap.deps !== null) {
      console.log(`  ✓ ${bootstrap.reason}`);
      console.log(`  GitNexus endpoint: ${config.gitnexus.endpoint}`);
      console.log(`  GitNexus timeout: ${config.gitnexus.index_ready_timeout_seconds}s`);
      // Check that all configured agents have a [agents.X] section
      const requiredAgents = ["impact_mapper", "change_narrator", "decision_archaeologist"];
      const agentsCfg = config.agents as Record<string, unknown>;
      for (const a of requiredAgents) {
        if (a in agentsCfg) console.log(`  ✓ [agents.${a}] configured`);
        else console.log(`  ⚠ [agents.${a}] missing — runs will fail with bad_request`);
      }
    } else {
      console.log(`  ⚠ ${bootstrap.reason}`);
    }

    // Summary: non-zero exit when there are blocking problems.
    if (problems.length > 0) {
      console.log("\n" + "─".repeat(60));
      console.log(`Doctor found ${problems.length} blocking problem${problems.length === 1 ? "" : "s"}:\n`);
      for (let i = 0; i < problems.length; i++) {
        console.log(`  ${i + 1}. ${problems[i]}\n`);
      }
      console.log("Fix the above and re-run `kp doctor`. Do not run `kp drain` or `kp run-once` until doctor reports clean.");
      process.exit(1);
    } else {
      console.log("\n✓ Doctor reports clean. Pipeline is ready.");
    }
  });

program
  .command("status")
  .description("Show pipeline status — queue depth, recent failures, weekly cost rollup.")
  .option("--json", "Emit machine-readable JSON instead of formatted text.")
  .action(async (opts: { json?: boolean }) => {
    const config = loadOrDie();
    const report = await buildStatus(config);
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatStatusReport(report));
    }
  });

program
  .command("eval")
  .description(
    "Run an AI eval against the project folder (decision #11A). Notify-only.",
  )
  .option("-q, --questions <path>", "Path to eval-questions JSON file")
  .option("--json", "Emit machine-readable JSON instead of formatted text")
  .option(
    "--snapshot-only",
    "Just print the project-folder snapshot to stdout (for debugging fresh-context boundary)",
  )
  .option("--no-phase2", "Force the runner to skip the Phase 2 path; the eval still requires it")
  .action(async (opts: { questions?: string; json?: boolean; snapshotOnly?: boolean; phase2?: boolean }) => {
    await loadEnv(process.cwd());
    const config = loadOrDie();

    if (opts.snapshotOnly) {
      console.log(buildProjectSnapshot(config));
      return;
    }

    const questionsPath = opts.questions ?? defaultQuestionsPath(config);
    let questionsFile;
    try {
      questionsFile = loadQuestions(questionsPath);
    } catch (exc) {
      console.error(
        `Could not load eval questions: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
      console.error(
        `\nCreate ${questionsPath} with the following shape:\n` +
          `  {\n` +
          `    "project": "${config.project.name}",\n` +
          `    "questions": [\n` +
          `      { "id": "q1", "question": "What's the auth mechanism?", "expected_answer": "PASETO", "tags": ["auth"] }\n` +
          `    ]\n` +
          `  }\n`,
      );
      process.exit(2);
    }

    // Build Phase 2 deps. Eval requires LLM access — there's no Phase-1.5 fallback.
    const configDir = path.dirname(findConfig());
    if (opts.phase2 === false) {
      console.error("--no-phase2 was passed but eval requires LLM access. Aborting.");
      process.exit(2);
    }
    const bootstrap = bootstrapPhase2(config, configDir);
    if (bootstrap.deps === null) {
      console.error(`Eval cannot run: ${bootstrap.reason}`);
      process.exit(2);
    }

    const snapshot = buildProjectSnapshot(config);
    console.log(
      `Running eval: ${questionsFile.questions.length} questions, snapshot ${snapshot.length} chars.`,
    );

    // Build AgentDeps from the bootstrap result
    const { runEval } = await import("./eval/runner.js");
    const { fileTelemetrySink } = await import("./agents/telemetry-log.js");
    const deps = {
      config,
      configDir,
      client: bootstrap.deps.client,
      telemetry: fileTelemetrySink(config, "eval"),
    };

    const report = await runEval({
      deps,
      snapshot,
      questions: questionsFile.questions,
    });

    const reportPath = writeEvalReport(config, report);
    console.log(
      `\nEval complete: ${report.passed}/${report.total_questions} passed (avg score ${report.avg_score.toFixed(2)}).`,
    );
    console.log(`Report written to: ${reportPath}`);

    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    }

    // Exit with non-zero if any failures, so cron jobs can detect.
    if (report.failed > 0) process.exit(1);
  });

program
  .command("save-note")
  .description("Save a manual note (research, meeting, snippet, decision, writing) to the vault.")
  .requiredOption(
    "-t, --type <type>",
    "Note type: research | meeting | snippet | decision | writing",
  )
  .requiredOption("-T, --title <title>", "Note title")
  .option("-b, --body <body>", "Note body content")
  .option("--stdin-body", "Read body from stdin instead of --body")
  .action(async (opts: { type: string; title: string; body?: string; stdinBody?: boolean }) => {
    const allowedTypes = ["research", "meeting", "snippet", "decision", "writing"] as const;
    if (!allowedTypes.includes(opts.type as SaveNoteType)) {
      console.error(`Invalid --type ${opts.type}. Must be one of: ${allowedTypes.join(", ")}`);
      process.exit(2);
    }
    let body: string;
    if (opts.stdinBody) {
      body = await readStdin();
    } else if (opts.body !== undefined) {
      body = opts.body;
    } else {
      console.error("Provide --body <text> or --stdin-body.");
      process.exit(2);
    }
    const config = loadOrDie();
    const result = saveNote(
      { type: opts.type as SaveNoteType, title: opts.title, body },
      config,
    );
    console.log(`Saved: ${result.vaultRel}`);
  });

program
  .command("session-summary")
  .description(
    "Read SessionEnd JSON from stdin and write a session-summary note to 00 Inbox/Session Summaries/.",
  )
  .action(async () => {
    const raw = await readStdin();
    let parsed: unknown;
    try {
      parsed = raw.trim() === "" ? {} : JSON.parse(raw);
    } catch (exc) {
      console.error(`session-summary: invalid JSON on stdin (${exc instanceof Error ? exc.message : String(exc)})`);
      process.exit(2);
    }
    const config = loadOrDie();
    const result = writeSessionSummary(parsed, config);
    console.log(`Saved: ${result.vaultRel}`);
  });

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

program.parseAsync(process.argv).catch((err) => {
  console.error(err);
  process.exit(1);
});
