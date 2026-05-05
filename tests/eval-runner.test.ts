/**
 * Eval runner tests.
 *
 * Uses the SDK boundary mock to verify:
 *   1. The runner makes 2 calls per question (answerer + grader)
 *   2. Score thresholds correctly classify pass/fail
 *   3. Failures (LLM errors mid-question) become low-score entries, not exceptions
 *   4. Empty question list produces a zero report
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Config } from "../src/config.js";
import type { AgentDeps } from "../src/agents/runner.js";
import { runEval } from "../src/eval/runner.js";
import { makeCodeRepo, makeConfig, makeTmpDir, makeVaultRepo } from "./helpers.js";
import { MockAnthropicClient } from "./llm-mock.js";

let parent: string;
let codeRepo: string;
let vault: string;
let config: Config;
let deps: AgentDeps;
let client: MockAnthropicClient;

beforeEach(() => {
  parent = makeTmpDir("kp-eval-");
  codeRepo = makeCodeRepo(parent);
  vault = makeVaultRepo(parent);
  config = makeConfig(parent, codeRepo, vault);
  // The runner reads `[agents.eval_answerer]` and `[agents.eval_grader]` config.
  // The test config helper doesn't include these — set them up inline.
  Object.assign(config.agents as Record<string, unknown>, {
    eval_answerer: {
      model: "claude-sonnet-4-6",
      prompt: "eval_answerer.md",
      max_retries: 1,
      temperature: 0,
    },
    eval_grader: {
      model: "claude-sonnet-4-6",
      prompt: "eval_grader.md",
      max_retries: 1,
      temperature: 0,
    },
  });
  client = new MockAnthropicClient();
  deps = {
    config,
    configDir: codeRepo,
    client,
  };
});

afterEach(() => {
  // tmpdir cleanup is best-effort; skip explicit rm
});

describe("eval runner", () => {
  it("makes 2 LLM calls per question (answerer + grader)", async () => {
    client
      .pushToolUse("respond_with_structured_output", { answer: "PASETO with cryptography." })
      .pushToolUse("respond_with_structured_output", {
        score: 0.9,
        rationale: "Substantively matches the expected answer.",
      });

    const report = await runEval({
      deps,
      snapshot: "(snapshot)",
      questions: [
        {
          id: "q1",
          question: "What's the auth mechanism?",
          expected_answer: "PASETO",
          tags: [],
        },
      ],
    });

    expect(client.calls.length).toBe(2);
    expect(report.total_questions).toBe(1);
    expect(report.passed).toBe(1);
    expect(report.failed).toBe(0);
    expect(report.scores[0]!.score).toBe(0.9);
  });

  it("classifies score < 0.7 as failed", async () => {
    client
      .pushToolUse("respond_with_structured_output", { answer: "I don't know." })
      .pushToolUse("respond_with_structured_output", {
        score: 0.2,
        rationale: "Did not engage with the question content.",
      });

    const report = await runEval({
      deps,
      snapshot: "(snapshot)",
      questions: [{ id: "q1", question: "What?", expected_answer: "answer", tags: [] }],
    });

    expect(report.passed).toBe(0);
    expect(report.failed).toBe(1);
  });

  it("captures answerer failures as low-score entries (not exceptions)", async () => {
    client.pushHttpError(401, "auth failed");

    const report = await runEval({
      deps,
      snapshot: "(snapshot)",
      questions: [
        { id: "q1", question: "What's the auth?", expected_answer: "PASETO", tags: [] },
      ],
    });

    expect(report.total_questions).toBe(1);
    expect(report.failed).toBe(1);
    expect(report.scores[0]!.score).toBe(0);
    expect(report.scores[0]!.actual).toContain("answerer failed");
  });

  it("captures grader failures as low-score entries (not exceptions)", async () => {
    client
      .pushToolUse("respond_with_structured_output", { answer: "PASETO." })
      .pushHttpError(401, "auth failed");

    const report = await runEval({
      deps,
      snapshot: "(snapshot)",
      questions: [
        { id: "q1", question: "What's the auth?", expected_answer: "PASETO", tags: [] },
      ],
    });

    expect(report.total_questions).toBe(1);
    expect(report.failed).toBe(1);
    expect(report.scores[0]!.score).toBe(0);
    expect(report.scores[0]!.actual).toBe("PASETO.");
    expect(report.scores[0]!.rationale).toContain("Grader failed");
  });

  it("processes multiple questions in order, even when one fails", async () => {
    // Q1: answerer ok, grader ok (pass)
    client
      .pushToolUse("respond_with_structured_output", { answer: "answer 1" })
      .pushToolUse("respond_with_structured_output", {
        score: 0.9,
        rationale: "Captures the substance of the expected answer.",
      });
    // Q2: answerer fails with non-retryable auth error
    client.pushHttpError(401, "auth failed");
    // Q3: answerer ok, grader gives low score (fail)
    client
      .pushToolUse("respond_with_structured_output", { answer: "answer 3" })
      .pushToolUse("respond_with_structured_output", {
        score: 0.4,
        rationale: "Partially correct; missing key specifics from the expected answer.",
      });

    const report = await runEval({
      deps,
      snapshot: "(snapshot)",
      questions: [
        { id: "q1", question: "Q1?", expected_answer: "A1", tags: [] },
        { id: "q2", question: "Q2?", expected_answer: "A2", tags: [] },
        { id: "q3", question: "Q3?", expected_answer: "A3", tags: [] },
      ],
    });

    expect(report.total_questions).toBe(3);
    expect(report.passed).toBe(1);
    expect(report.failed).toBe(2);
    expect(report.scores.map((s) => s.question_id)).toEqual(["q1", "q2", "q3"]);
    expect(report.scores[0]!.score).toBe(0.9);
    expect(report.scores[1]!.score).toBe(0);
    expect(report.scores[2]!.score).toBe(0.4);
    expect(report.avg_score).toBeCloseTo(0.433, 2);
  });

  it("returns a zero report for an empty question list", async () => {
    const report = await runEval({
      deps,
      snapshot: "(snapshot)",
      questions: [],
    });

    expect(report.total_questions).toBe(0);
    expect(report.passed).toBe(0);
    expect(report.failed).toBe(0);
    expect(report.avg_score).toBe(0);
    expect(client.calls.length).toBe(0);
  });

  it("includes the snapshot in the answerer's user message", async () => {
    client
      .pushToolUse("respond_with_structured_output", { answer: "x" })
      .pushToolUse("respond_with_structured_output", {
        score: 0.9,
        rationale: "Captures the substance of the expected answer.",
      });

    const snapshot = "## Architecture/Components/auth.md\n\nUses PASETO tokens.";
    await runEval({
      deps,
      snapshot,
      questions: [{ id: "q1", question: "Auth?", expected_answer: "PASETO", tags: [] }],
    });

    const answererCall = client.calls[0]!;
    const userMessage = answererCall.messages.find((m) => m.role === "user")!;
    const userText =
      typeof userMessage.content === "string"
        ? userMessage.content
        : userMessage.content.map((c) => ("text" in c ? c.text : "")).join("");
    expect(userText).toContain("PASETO tokens");
  });

  it("does NOT include the expected_answer in the answerer's message", async () => {
    client
      .pushToolUse("respond_with_structured_output", { answer: "x" })
      .pushToolUse("respond_with_structured_output", {
        score: 0.9,
        rationale: "Captures the substance of the expected answer.",
      });

    await runEval({
      deps,
      snapshot: "(snapshot)",
      questions: [
        {
          id: "q1",
          question: "Auth?",
          expected_answer: "GROUND_TRUTH_DO_NOT_LEAK",
          tags: [],
        },
      ],
    });

    const answererCall = client.calls[0]!;
    const userMessage = answererCall.messages.find((m) => m.role === "user")!;
    const userText =
      typeof userMessage.content === "string"
        ? userMessage.content
        : userMessage.content.map((c) => ("text" in c ? c.text : "")).join("");
    expect(userText).not.toContain("GROUND_TRUTH_DO_NOT_LEAK");

    const graderCall = client.calls[1]!;
    const graderUser = graderCall.messages.find((m) => m.role === "user")!;
    const graderText =
      typeof graderUser.content === "string"
        ? graderUser.content
        : graderUser.content.map((c) => ("text" in c ? c.text : "")).join("");
    expect(graderText).toContain("GROUND_TRUTH_DO_NOT_LEAK");
  });
});
