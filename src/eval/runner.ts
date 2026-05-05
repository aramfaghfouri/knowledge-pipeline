/**
 * Eval runner — fresh-Sonnet answerer + grader-LLM scoring.
 *
 * The answerer runs against ONLY the project-folder snapshot built by
 * `buildProjectSnapshot()` in cli-eval.ts. It does NOT see:
 *   - the code repo
 *   - `.kp/` (which contains the expected_answer ground truth)
 *   - vault-root folders (`00 Inbox`, `04 Dashboards`, etc.)
 *
 * The grader scores each answer against the expected_answer on a 0..1 scale
 * with rationale. Failures (score < 0.7) end up in the eval report.
 *
 * Both passes use `runLLMAgent` for the same retry/tool-use/telemetry
 * treatment as the Phase 2 production agents. This means: schema-validated
 * structured output, prompt-version-hashed memo keys, and per-call cost
 * telemetry into `<vault>/.kp/telemetry.jsonl`.
 *
 * Failure mode: any per-question failure is captured as a low-score entry
 * with the error in the rationale. The eval report still writes; the
 * pipeline doesn't fail.
 */

import { z } from "zod";

import { runLLMAgent, type AgentDeps, type AgentSpec } from "../agents/runner.js";
import type { EvalAnswerScore, EvalQuestion, EvalReport } from "../cli-eval.js";

// ---------- Answerer ----------

export const AnswererInputSchema = z
  .object({
    snapshot: z.string(),
    question: z.string(),
  })
  .strict();
type AnswererInput = z.infer<typeof AnswererInputSchema>;

export const AnswererOutputSchema = z
  .object({
    answer: z
      .string()
      .min(1)
      .max(2000)
      .describe(
        "Your answer to the question, drawing only from the vault snapshot above. " +
          "If the answer cannot be determined from the snapshot, say so explicitly.",
      ),
  })
  .strict();
export type AnswererOutput = z.infer<typeof AnswererOutputSchema>;

function formatAnswererMessage(input: AnswererInput): string {
  return `${input.snapshot}

---

Question: ${input.question}

Provide your answer.`;
}

const answererSpec: AgentSpec<AnswererInput, AnswererOutput> = {
  name: "eval_answerer",
  inputSchema: AnswererInputSchema,
  outputSchema: AnswererOutputSchema,
  formatUserMessage: formatAnswererMessage,
};

// ---------- Grader ----------

export const GraderInputSchema = z
  .object({
    question: z.string(),
    expected: z.string(),
    actual: z.string(),
  })
  .strict();
type GraderInput = z.infer<typeof GraderInputSchema>;

export const GraderOutputSchema = z
  .object({
    score: z
      .number()
      .min(0)
      .max(1)
      .describe(
        "0.0 = completely wrong/missing. 1.0 = factually equivalent to expected. " +
          "0.7 is the pass threshold: actual captures the substance of expected " +
          "even if phrased differently.",
      ),
    rationale: z
      .string()
      .min(10)
      .max(500)
      .describe("Brief explanation of the score. What did the actual answer get right or wrong?"),
  })
  .strict();
export type GraderOutput = z.infer<typeof GraderOutputSchema>;

function formatGraderMessage(input: GraderInput): string {
  return `Question: ${input.question}

Expected answer: ${input.expected}

Actual answer: ${input.actual}

Score the actual answer.`;
}

const graderSpec: AgentSpec<GraderInput, GraderOutput> = {
  name: "eval_grader",
  inputSchema: GraderInputSchema,
  outputSchema: GraderOutputSchema,
  formatUserMessage: formatGraderMessage,
};

// ---------- Runner ----------

export interface RunEvalArgs {
  deps: AgentDeps;
  snapshot: string;
  questions: EvalQuestion[];
}

export async function runEval(args: RunEvalArgs): Promise<EvalReport> {
  const scores: EvalAnswerScore[] = [];

  for (const q of args.questions) {
    let actualAnswer: string;
    try {
      const answerResult = await runLLMAgent(
        answererSpec,
        { snapshot: args.snapshot, question: q.question },
        args.deps,
      );
      actualAnswer = answerResult.output.answer;
    } catch (exc) {
      scores.push({
        question_id: q.id,
        question: q.question,
        expected: q.expected_answer,
        actual: `(answerer failed: ${exc instanceof Error ? exc.message : String(exc)})`,
        score: 0,
        rationale: "Answerer LLM call failed; see actual field.",
      });
      continue;
    }

    try {
      const gradeResult = await runLLMAgent(
        graderSpec,
        { question: q.question, expected: q.expected_answer, actual: actualAnswer },
        args.deps,
      );
      scores.push({
        question_id: q.id,
        question: q.question,
        expected: q.expected_answer,
        actual: actualAnswer,
        score: gradeResult.output.score,
        rationale: gradeResult.output.rationale,
      });
    } catch (exc) {
      scores.push({
        question_id: q.id,
        question: q.question,
        expected: q.expected_answer,
        actual: actualAnswer,
        score: 0,
        rationale: `Grader failed: ${exc instanceof Error ? exc.message : String(exc)}`,
      });
    }
  }

  const passed = scores.filter((s) => s.score >= 0.7).length;
  const failed = scores.length - passed;
  const avg = scores.length === 0 ? 0 : scores.reduce((a, s) => a + s.score, 0) / scores.length;

  return {
    project: args.deps.config.project.name,
    total_questions: scores.length,
    passed,
    failed,
    avg_score: avg,
    scores,
    generated_at_iso: new Date().toISOString(),
  };
}
