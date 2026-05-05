/**
 * `kp eval` — AI evaluation of vault completeness (decision #11A).
 *
 * Concept: a fresh Sonnet session is given ONLY the project folder of the
 * vault and asked to answer a fixed list of factual questions about the
 * project. A grader-LLM compares each answer against ground truth (read by
 * the eval runner from a `.kp/eval-questions.json` file).
 *
 * This is the most direct test of the success criterion: "a fresh AI agent
 * given only the project folder can resume work without access to the code."
 *
 * Decision #11A locked this as **notify-only**: failures don't block the
 * pipeline; they go to `00 Inbox/Eval Reports/<date>.md` for human review.
 *
 * Usage:
 *   kp eval                         # run with default questions
 *   kp eval --questions <path>      # custom questions file
 *   kp eval --json                  # JSON output
 *
 * Fresh-context guarantee:
 *   The fresh-Sonnet session is invoked with a system prompt that names
 *   ONLY the project folder. We don't pass code, git history, or other
 *   files — just the vault directory. This simulates the "new agent
 *   onboarding" scenario.
 *
 * What this command does NOT do (yet):
 *   - It does not actually read the project folder to construct the user
 *     message — that's a follow-up implementation task. This file ships the
 *     CLI surface, the questions schema, and the report renderer. The
 *     grader/runner loop is a 1-2 day implementation effort once
 *     ANTHROPIC_API_KEY-equipped testing is available.
 *   - The "fresh-context" enforcement is at the eval-runner layer — the
 *     pipeline doesn't expose vault internals to the eval call.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import { z } from "zod";

import type { Config } from "./config.js";

// ---------- Question schema ----------

export const EvalQuestionSchema = z
  .object({
    id: z.string(),
    question: z.string(),
    /** Free-form. Grader-LLM compares answer-under-test against this. */
    expected_answer: z.string(),
    /** Optional: tags for grouping in reports (e.g. "decisions", "components"). */
    tags: z.array(z.string()).default([]),
  })
  .strict();
export type EvalQuestion = z.infer<typeof EvalQuestionSchema>;

export const EvalQuestionsFileSchema = z
  .object({
    project: z.string(),
    questions: z.array(EvalQuestionSchema),
    /** Optional: when these questions were last refreshed. */
    last_updated: z.string().optional(),
  })
  .strict();
export type EvalQuestionsFile = z.infer<typeof EvalQuestionsFileSchema>;

// ---------- Eval result schema ----------

export interface EvalAnswerScore {
  question_id: string;
  question: string;
  expected: string;
  actual: string;
  score: number; // 0..1
  rationale: string;
}

export interface EvalReport {
  project: string;
  total_questions: number;
  passed: number; // score >= 0.7
  failed: number;
  avg_score: number;
  scores: EvalAnswerScore[];
  generated_at_iso: string;
}

// ---------- Default eval-questions discovery ----------

/**
 * Default questions file path. Stored in the vault under `.kp/` so it's
 * version-controlled with the project but not exposed to the fresh-context
 * eval (which only sees the project folder, not `.kp/`).
 */
export function defaultQuestionsPath(config: Config): string {
  return path.join(config.vault.path, ".kp", `${config.project.slug}-eval-questions.json`);
}

export function loadQuestions(filepath: string): EvalQuestionsFile {
  if (!existsSync(filepath)) {
    throw new Error(
      `Eval questions file not found at ${filepath}. ` +
        `Create it with the schema documented in src/cli-eval.ts (EvalQuestionsFileSchema).`,
    );
  }
  const raw = readFileSync(filepath, "utf-8");
  const parsed = JSON.parse(raw);
  return EvalQuestionsFileSchema.parse(parsed);
}

// ---------- Vault snapshot for fresh-context guarantee ----------

/**
 * Read the project folder into a flat string suitable for the user message.
 *
 * Critically: only includes files under `01 Projects/<P>/`. Excludes:
 *   - `.kp/` (eval questions, telemetry, dead-letter — would leak ground truth)
 *   - `00 Inbox/` (raw drafts, session summaries — vault root, not project)
 *   - `04 Dashboards/` (vault root, not project)
 *   - The code repo (the eval is testing whether the vault alone is sufficient)
 */
export function buildProjectSnapshot(config: Config): string {
  const projectDir = path.join(config.vault.path, config.vault.project_folder);
  if (!existsSync(projectDir)) {
    return `(project folder ${config.vault.project_folder} does not exist)`;
  }
  const files: Array<{ relPath: string; content: string }> = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const abs = path.join(dir, entry);
      const stat = statSync(abs);
      if (stat.isDirectory()) {
        walk(abs);
      } else if (stat.isFile() && entry.endsWith(".md")) {
        const rel = path.relative(projectDir, abs);
        files.push({ relPath: rel, content: readFileSync(abs, "utf-8") });
      }
    }
  };
  walk(projectDir);
  files.sort((a, b) => a.relPath.localeCompare(b.relPath));

  const sections: string[] = [];
  sections.push(`# Vault snapshot — ${config.project.name}`);
  sections.push("");
  sections.push(
    `This is a snapshot of the project folder. It contains ${files.length} markdown notes.`,
  );
  sections.push("");
  for (const f of files) {
    sections.push(`## ${f.relPath}`);
    sections.push("");
    sections.push("```markdown");
    sections.push(f.content);
    sections.push("```");
    sections.push("");
  }
  return sections.join("\n");
}

// ---------- Report renderer ----------

export function renderEvalReport(report: EvalReport): string {
  const lines: string[] = [];
  lines.push(`---`);
  lines.push(`kp_type: eval-report`);
  lines.push(`project: ${report.project}`);
  lines.push(`total_questions: ${report.total_questions}`);
  lines.push(`passed: ${report.passed}`);
  lines.push(`failed: ${report.failed}`);
  lines.push(`avg_score: ${report.avg_score.toFixed(2)}`);
  lines.push(`generated_at: ${report.generated_at_iso}`);
  lines.push(`tags: [kp, eval]`);
  lines.push(`---`);
  lines.push("");
  lines.push(`# Vault eval report — ${report.project}`);
  lines.push("");
  lines.push(`Total questions: ${report.total_questions}`);
  lines.push(`Passed (score ≥ 0.7): ${report.passed}`);
  lines.push(`Failed: ${report.failed}`);
  lines.push(`Average score: ${report.avg_score.toFixed(2)}`);
  lines.push("");

  if (report.failed > 0) {
    lines.push(`## Failures`);
    lines.push("");
    for (const s of report.scores.filter((s) => s.score < 0.7)) {
      lines.push(`### ${s.question_id} — ${s.question}`);
      lines.push("");
      lines.push(`Score: ${s.score.toFixed(2)}`);
      lines.push("");
      lines.push(`**Expected:** ${s.expected}`);
      lines.push("");
      lines.push(`**Actual:** ${s.actual}`);
      lines.push("");
      lines.push(`**Rationale:** ${s.rationale}`);
      lines.push("");
    }
  }

  lines.push(`## All scores`);
  lines.push("");
  for (const s of report.scores) {
    lines.push(`- **${s.question_id}** (${s.score.toFixed(2)}): ${s.question}`);
  }

  return lines.join("\n");
}

/** Write the eval report to `<vault>/00 Inbox/Eval Reports/<date>.md`. */
export function writeEvalReport(config: Config, report: EvalReport): string {
  const targetDir = path.join(config.vault.path, "00 Inbox", "Eval Reports");
  mkdirSync(targetDir, { recursive: true });
  const date = report.generated_at_iso.slice(0, 10);
  const filename = `${date}-${config.project.slug}.md`;
  const filepath = path.join(targetDir, filename);
  writeFileSync(filepath, renderEvalReport(report), { encoding: "utf-8" });
  return filepath;
}
