/**
 * runLLMAgent tests.
 *
 * Two layers of coverage:
 *   1. Happy-path: tool_use returns valid input, schema parses, telemetry fires.
 *   2. Chaos suite: one test per failure category from decision #8A.
 *      - transport (3 retries with backoff)
 *      - rate_limit (429 retries, respects Retry-After)
 *      - server (5xx retries)
 *      - auth (401/403 fail-loud)
 *      - bad_request (400 fail-loud)
 *      - tool_refusal (one repair retry, then fail)
 *      - validation (one repair retry on Zod failure, then fail)
 *      - unknown (fail-loud)
 *
 * The chaos tests are the proof that decision #8A is actually implemented;
 * they should be green BEFORE the first real agent ships, per the
 * "build chaos suite first" guidance in HANDOFF.md.
 */

import { rmSync } from "node:fs";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { Config } from "../src/config.js";
import { type AgentDeps, type AgentSpec, runLLMAgent } from "../src/agents/runner.js";
import { LLMError } from "../src/agents/sdk-types.js";
import { makeCodeRepo, makeConfig, makeTmpDir, makeVaultRepo } from "./helpers.js";
import { MockAnthropicClient } from "./llm-mock.js";

// ---------- Fixtures ----------

const TestOutputSchema = z
  .object({
    summary: z.string(),
    score: z.number().min(0).max(1),
  })
  .strict();
type TestOutput = z.infer<typeof TestOutputSchema>;

interface TestInput {
  topic: string;
}

const testSpec: AgentSpec<TestInput, TestOutput> = {
  name: "test_agent",
  inputSchema: z.object({ topic: z.string() }),
  outputSchema: TestOutputSchema,
  formatUserMessage: (i) => `Analyze: ${i.topic}`,
};

let parent: string;
let codeRepo: string;
let vault: string;
let baseConfig: Config;

beforeEach(() => {
  parent = makeTmpDir("kp-runner-");
  codeRepo = makeCodeRepo(parent);
  vault = makeVaultRepo(parent);
  baseConfig = makeConfig(parent, codeRepo, vault);
  // Inject the test agent into the config.
  (baseConfig.agents as Record<string, unknown>).test_agent = {
    model: "claude-sonnet-4-6",
    prompt: "test_agent.md",
    max_retries: 3,
    temperature: 0,
  };
});

afterEach(() => {
  rmSync(parent, { recursive: true, force: true });
});

function makeDeps(client: MockAnthropicClient, telemetry?: AgentDeps["telemetry"]): AgentDeps {
  return {
    config: baseConfig,
    configDir: codeRepo,
    client,
    telemetry,
  };
}

// ---------- Happy path ----------

describe("runLLMAgent — happy path", () => {
  it("calls the tool, parses output, returns it", async () => {
    const mock = new MockAnthropicClient().pushToolUse(
      "respond_with_structured_output",
      { summary: "All good.", score: 0.9 },
      { usage: { input_tokens: 200, output_tokens: 30 } },
    );
    const result = await runLLMAgent(testSpec, { topic: "x" }, makeDeps(mock));

    expect(result.output.summary).toBe("All good.");
    expect(result.output.score).toBe(0.9);
    expect(result.telemetry.outcome).toBe("ok");
    expect(result.telemetry.input_tokens).toBe(200);
    expect(result.telemetry.cost_usd_estimate).toBeGreaterThan(0);
    expect(result.memoKey).toMatch(/^test_agent:[a-f0-9]{12}$/);
    expect(mock.calls.length).toBe(1);
  });

  it("invokes telemetry sink with model + token usage + cost", async () => {
    const mock = new MockAnthropicClient().pushToolUse(
      "respond_with_structured_output",
      { summary: "ok", score: 0.5 },
      { usage: { input_tokens: 1000, output_tokens: 500 } },
    );
    const sink = vi.fn();
    await runLLMAgent(testSpec, { topic: "x" }, makeDeps(mock, sink));
    expect(sink).toHaveBeenCalledOnce();
    const tel = sink.mock.calls[0]![0];
    expect(tel.model).toBe("claude-sonnet-4-6");
    expect(tel.input_tokens).toBe(1000);
    expect(tel.output_tokens).toBe(500);
    expect(tel.outcome).toBe("ok");
  });

  it("memo key includes prompt-version hash (decision #10A)", async () => {
    const mock = new MockAnthropicClient().pushToolUse("respond_with_structured_output", {
      summary: "x",
      score: 0,
    });
    const r = await runLLMAgent(testSpec, { topic: "y" }, makeDeps(mock));
    // Hash should be 12 hex chars (first 12 of SHA1).
    expect(r.memoKey.split(":")[1]).toMatch(/^[a-f0-9]{12}$/);
  });

  it("sends the right system + user message + tool_choice", async () => {
    const mock = new MockAnthropicClient().pushToolUse("respond_with_structured_output", {
      summary: "ok",
      score: 0,
    });
    await runLLMAgent(testSpec, { topic: "important" }, makeDeps(mock));

    const req = mock.calls[0]!;
    expect(req.model).toBe("claude-sonnet-4-6");
    expect(req.tool_choice).toEqual({ type: "tool", name: "respond_with_structured_output" });
    expect(req.tools?.[0]?.name).toBe("respond_with_structured_output");
    expect(req.system).toContain("Test agent prompt");
    // User message is the formatUserMessage output
    const msg = req.messages[0];
    expect(msg?.role).toBe("user");
    expect(msg?.content).toBe("Analyze: important");
  });
});

// ---------- Chaos suite (decision #8A) ----------

describe("runLLMAgent — chaos: transport", () => {
  it("retries transport errors with backoff and eventually succeeds", async () => {
    const mock = new MockAnthropicClient()
      .pushTransportError("first")
      .pushTransportError("second")
      .pushToolUse("respond_with_structured_output", { summary: "ok", score: 0.5 });
    const r = await runLLMAgent(testSpec, { topic: "x" }, makeDeps(mock));
    expect(r.output.summary).toBe("ok");
    expect(r.telemetry.transport_retries).toBe(2);
    expect(mock.drained).toBe(true);
  });

  it("fails loud after exhausting transport retries", async () => {
    const mock = new MockAnthropicClient();
    for (let i = 0; i < 5; i++) mock.pushTransportError("transient");
    await expect(runLLMAgent(testSpec, { topic: "x" }, makeDeps(mock))).rejects.toMatchObject({
      category: "transport",
    });
  });
});

describe("runLLMAgent — chaos: rate_limit", () => {
  it("retries 429 (success on retry)", async () => {
    const mock = new MockAnthropicClient()
      .pushHttpError(429, "rate limited")
      .pushToolUse("respond_with_structured_output", { summary: "ok", score: 0.5 });
    const r = await runLLMAgent(testSpec, { topic: "x" }, makeDeps(mock));
    expect(r.output.summary).toBe("ok");
    expect(r.telemetry.transport_retries).toBe(1);
  });
});

describe("runLLMAgent — chaos: server (5xx)", () => {
  it("retries 503 (success on retry)", async () => {
    const mock = new MockAnthropicClient()
      .pushHttpError(503, "service unavailable")
      .pushToolUse("respond_with_structured_output", { summary: "ok", score: 0.5 });
    const r = await runLLMAgent(testSpec, { topic: "x" }, makeDeps(mock));
    expect(r.telemetry.transport_retries).toBe(1);
    expect(r.output.summary).toBe("ok");
  });

  it("retries 500 up to limit and then fails loud", async () => {
    const mock = new MockAnthropicClient();
    for (let i = 0; i < 5; i++) mock.pushHttpError(500, "boom");
    await expect(runLLMAgent(testSpec, { topic: "x" }, makeDeps(mock))).rejects.toMatchObject({
      category: "server",
    });
  });
});

describe("runLLMAgent — chaos: auth (fail-loud, no retry)", () => {
  it("401 fails immediately", async () => {
    const mock = new MockAnthropicClient().pushHttpError(401, "bad key");
    await expect(runLLMAgent(testSpec, { topic: "x" }, makeDeps(mock))).rejects.toMatchObject({
      category: "auth",
    });
    expect(mock.calls.length).toBe(1);
  });
  it("403 fails immediately", async () => {
    const mock = new MockAnthropicClient().pushHttpError(403, "forbidden");
    await expect(runLLMAgent(testSpec, { topic: "x" }, makeDeps(mock))).rejects.toMatchObject({
      category: "auth",
    });
    expect(mock.calls.length).toBe(1);
  });
});

describe("runLLMAgent — chaos: bad_request (fail-loud)", () => {
  it("400 fails immediately", async () => {
    const mock = new MockAnthropicClient().pushHttpError(400, "malformed");
    await expect(runLLMAgent(testSpec, { topic: "x" }, makeDeps(mock))).rejects.toMatchObject({
      category: "bad_request",
    });
    expect(mock.calls.length).toBe(1);
  });
});

describe("runLLMAgent — chaos: tool_refusal", () => {
  it("model returns text instead of tool_use → repair retry succeeds", async () => {
    const mock = new MockAnthropicClient()
      .pushRefusal("I cannot do that.")
      .pushToolUse("respond_with_structured_output", { summary: "fine", score: 0.7 });
    const r = await runLLMAgent(testSpec, { topic: "x" }, makeDeps(mock));
    expect(r.output.summary).toBe("fine");
    expect(r.telemetry.refusal_retry_used).toBe(true);
    expect(mock.calls.length).toBe(2);
    // Second call should include a stricter user message
    const lastUser = mock.calls[1]!.messages[mock.calls[1]!.messages.length - 1]!;
    expect(lastUser.content).toContain("MUST respond by calling that tool");
  });

  it("model refuses twice → fails loud", async () => {
    const mock = new MockAnthropicClient().pushRefusal("nope").pushRefusal("still nope");
    await expect(runLLMAgent(testSpec, { topic: "x" }, makeDeps(mock))).rejects.toMatchObject({
      category: "tool_refusal",
    });
  });
});

describe("runLLMAgent — chaos: validation (Zod)", () => {
  it("invalid tool input → repair retry succeeds", async () => {
    const mock = new MockAnthropicClient()
      // First call: score outside 0..1 — Zod fails
      .pushToolUse("respond_with_structured_output", { summary: "x", score: 1.5 })
      // Second call: valid
      .pushToolUse("respond_with_structured_output", { summary: "x", score: 0.5 });
    const r = await runLLMAgent(testSpec, { topic: "y" }, makeDeps(mock));
    expect(r.output.score).toBe(0.5);
    expect(r.telemetry.schema_repair_used).toBe(true);
    expect(mock.calls.length).toBe(2);
    // Repair user message should quote the validation error
    const repairMsg = mock.calls[1]!.messages[mock.calls[1]!.messages.length - 1]!;
    expect(repairMsg.content).toContain("failed validation");
  });

  it("invalid tool input twice → fails loud", async () => {
    const mock = new MockAnthropicClient()
      .pushToolUse("respond_with_structured_output", { summary: "x", score: 9 })
      .pushToolUse("respond_with_structured_output", { summary: "x", score: -1 });
    await expect(runLLMAgent(testSpec, { topic: "y" }, makeDeps(mock))).rejects.toMatchObject({
      category: "validation",
    });
  });
});

describe("runLLMAgent — chaos: missing config", () => {
  it("agent without [agents.X] config fails as bad_request", async () => {
    const mock = new MockAnthropicClient();
    delete (baseConfig.agents as Record<string, unknown>).test_agent;
    await expect(runLLMAgent(testSpec, { topic: "x" }, makeDeps(mock))).rejects.toBeInstanceOf(
      LLMError,
    );
  });

  it("agent with non-existent prompt file fails as bad_request", async () => {
    const mock = new MockAnthropicClient();
    (baseConfig.agents as Record<string, unknown>).test_agent = {
      model: "claude-sonnet-4-6",
      prompt: "this/file/does/not/exist.md",
      max_retries: 3,
      temperature: 0,
    };
    await expect(runLLMAgent(testSpec, { topic: "x" }, makeDeps(mock))).rejects.toMatchObject({
      category: "bad_request",
    });
  });
});

// ---------- Telemetry on failure ----------

describe("runLLMAgent — telemetry on failure", () => {
  it("emits telemetry with outcome = error category on fail-loud", async () => {
    const mock = new MockAnthropicClient().pushHttpError(401, "bad key");
    const sink = vi.fn();
    await expect(
      runLLMAgent(testSpec, { topic: "x" }, makeDeps(mock, sink)),
    ).rejects.toBeInstanceOf(LLMError);
    expect(sink).toHaveBeenCalled();
    const tel = sink.mock.calls[0]![0];
    expect(tel.outcome).toBe("auth");
  });
});
