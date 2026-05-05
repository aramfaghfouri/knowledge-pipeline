/**
 * runLLMAgent — the HOF that every LLM agent in this pipeline uses.
 *
 * Centralizes the cross-cutting concerns from the locked decisions so each
 * agent file stays tiny and the policies are uniform:
 *
 *  - Decision #6A: tool_use API for structured output (no JSON-parse drama).
 *  - Decision #8A: aggressive layered retry + fail-loud after exhaustion.
 *      * 3 retries on transport/429/5xx with exponential backoff
 *      * 1 schema-repair attempt on Zod validation failure (re-prompt with error)
 *      * 1 retry on tool_use refusal with a stricter prompt suffix
 *      * Fail-loud after exhaustion; worker will write a failure note
 *  - Decision #10A: prompt-versioned memo keys via SHA1 of prompt content.
 *  - Decision #14A: cost telemetry — per-call structured log (agent, model,
 *    input_tokens, output_tokens, cost_usd_estimate).
 *
 * Each agent is a tiny wrapper:
 *
 *   export const runImpactMapper = (input, deps) => runLLMAgent({
 *     name: "impact_mapper",
 *     inputSchema: CommitContextSchema,
 *     outputSchema: ImpactReportSchema,
 *     formatUserMessage: (i) => formatContextForImpact(i),
 *   }, input, deps);
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import type { z } from "zod";
import { ZodError } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";

import type { Config } from "../config.js";
import {
  type AnthropicLikeClient,
  categorizeError,
  type LLMErrorCategory,
  LLMError,
  type MessageResponse,
  type ToolDef,
} from "./sdk-types.js";

// ---------- Pricing (decision #14A) ----------

/**
 * Per-million-token pricing for cost estimation. Approximate; actual billing
 * comes from Anthropic. Used only for telemetry rollups in `kp status`.
 *
 * Update these as Anthropic publishes new pricing. Unknown models default
 * to a conservative Sonnet-tier estimate.
 */
const MODEL_PRICING_PER_MTOK: Record<string, { input: number; output: number }> = {
  "claude-haiku-4-5": { input: 1.0, output: 5.0 },
  "claude-sonnet-4-6": { input: 3.0, output: 15.0 },
  "claude-opus-4-7": { input: 15.0, output: 75.0 },
};

function priceFor(model: string): { input: number; output: number } {
  if (model in MODEL_PRICING_PER_MTOK) return MODEL_PRICING_PER_MTOK[model]!;
  // Fall back to Sonnet tier for unknown models.
  return MODEL_PRICING_PER_MTOK["claude-sonnet-4-6"]!;
}

export function estimateCostUsd(
  model: string,
  inputTokens: number,
  outputTokens: number,
): number {
  const p = priceFor(model);
  return (inputTokens / 1_000_000) * p.input + (outputTokens / 1_000_000) * p.output;
}

// ---------- Prompt loading + version hashing (decision #10A) ----------

interface LoadedPrompt {
  text: string;
  /** First 12 hex chars of SHA1(content) — included in memo keys. */
  versionHash: string;
}

/** Cache of loaded prompts keyed by absolute path. Cleared between processes. */
const PROMPT_CACHE = new Map<string, LoadedPrompt>();

/**
 * Load a prompt file from disk. Path is resolved relative to:
 *   1. CWD (typical when `kp` is invoked from a code repo)
 *   2. The package root containing this file (fallback for built-in prompts)
 *
 * Throws LLMError(bad_request) if the file is missing — that's a config bug,
 * not a transient failure.
 */
export function loadPrompt(promptPath: string, configDir?: string): LoadedPrompt {
  const candidates = [
    path.isAbsolute(promptPath) ? promptPath : null,
    configDir ? path.resolve(configDir, promptPath) : null,
    path.resolve(process.cwd(), promptPath),
    // Built-in prompts ship with the package next to src/agents/prompts/
    path.resolve(new URL(".", import.meta.url).pathname, "prompts", promptPath.replace(/^agents\//, "")),
  ].filter((p): p is string => p !== null);

  for (const c of candidates) {
    if (existsSync(c)) {
      const cached = PROMPT_CACHE.get(c);
      if (cached) return cached;
      const text = readFileSync(c, "utf-8");
      const versionHash = createHash("sha1").update(text).digest("hex").slice(0, 12);
      const loaded = { text, versionHash };
      PROMPT_CACHE.set(c, loaded);
      return loaded;
    }
  }
  throw new LLMError(
    "bad_request",
    `Prompt file not found. Tried:\n  ${candidates.join("\n  ")}`,
  );
}

// ---------- Retry policy (decision #8A) ----------

/** Whether an error should be retried at the transport-retry layer. */
function isRetryableTransport(category: LLMErrorCategory): boolean {
  return category === "transport" || category === "rate_limit" || category === "server";
}

/** Compute exponential backoff with full jitter, capped at 30s. */
function backoffMs(attempt: number, baseMs = 500): number {
  const cap = 30_000;
  const exp = Math.min(cap, baseMs * 2 ** attempt);
  return Math.floor(Math.random() * exp);
}

/** Sleep helper. Always available; tests can mock via deps.now if needed. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------- Telemetry types ----------

/** Emitted for every successful (or fatal) LLM call. */
export interface LLMCallTelemetry {
  agent: string;
  model: string;
  prompt_version: string;
  input_tokens: number;
  output_tokens: number;
  cost_usd_estimate: number;
  /** Wall-clock duration including retries, milliseconds. */
  duration_ms: number;
  /** How many transport-level retries were used (0 = first attempt succeeded). */
  transport_retries: number;
  /** Whether a schema-repair attempt was made (decision #8A). */
  schema_repair_used: boolean;
  /** Whether a tool-refusal retry was made (decision #8A). */
  refusal_retry_used: boolean;
  /** Final outcome: "ok" or LLMError category on failure. */
  outcome: "ok" | LLMErrorCategory;
}

export type TelemetrySink = (entry: LLMCallTelemetry) => void;

// ---------- Runner ----------

/** Static spec for a single agent. */
export interface AgentSpec<I, O> {
  /** Stable agent name (used in config keys, memoization, telemetry). */
  name: keyof Config["agents"] | (string & {});
  /** Zod schema for the input. The runner does not call this directly — the
   *  agent's wrapper validates inputs before invoking the runner. We keep it
   *  here for documentation and for chaos tests that probe input shapes. */
  inputSchema: z.ZodTypeAny;
  /** Zod schema for the output. The runner uses this to:
   *    1. Build the JSON Schema for tool_use input
   *    2. Validate the model's tool_use response
   *    3. Drive the schema-repair retry on validation failure */
  outputSchema: z.ZodType<O>;
  /** Build the user message from the typed input. Pure function. */
  formatUserMessage: (input: I) => string;
  /** Optional system message prefix prepended to the prompt file text. */
  extraSystem?: string;
}

/** Runtime dependencies. Tests pass a mock client; production passes the real SDK. */
export interface AgentDeps {
  config: Config;
  /** Directory the config was loaded from (for resolving prompt paths). */
  configDir?: string;
  /** Anthropic SDK or compatible mock. */
  client: AnthropicLikeClient;
  /** Optional telemetry sink. Defaults to no-op. */
  telemetry?: TelemetrySink;
  /** Optional clock for deterministic tests. Defaults to Date.now. */
  now?: () => number;
}

/** What the runner returns to the agent's wrapper. */
export interface AgentResult<O> {
  output: O;
  telemetry: LLMCallTelemetry;
  /** Memo key (decision #10A). The caller stores `(sha, stage:<key>)`. */
  memoKey: string;
}

const TOOL_NAME = "respond_with_structured_output";

/**
 * Build the tool definition the model is instructed to call.
 *
 * We use a single tool with the name above; the model's `input` field IS the
 * structured response. This matches Anthropic's recommended pattern for
 * "force structured output via tool_use."
 */
function buildToolDef<O>(spec: AgentSpec<unknown, O>): ToolDef {
  const raw = zodToJsonSchema(spec.outputSchema, {
    name: TOOL_NAME,
    target: "openApi3", // closer to what Anthropic wants
  });
  // The shape from zod-to-json-schema with `name` is { definitions: { TOOL_NAME: <schema> } }
  // OR a direct schema if `name` isn't honored — handle both.
  const schema = (() => {
    if (
      raw &&
      typeof raw === "object" &&
      "definitions" in raw &&
      raw.definitions &&
      typeof raw.definitions === "object" &&
      TOOL_NAME in raw.definitions
    ) {
      return (raw.definitions as Record<string, unknown>)[TOOL_NAME] as Record<string, unknown>;
    }
    return raw as Record<string, unknown>;
  })();
  return {
    name: TOOL_NAME,
    description:
      "Respond to the user's request by calling this tool with the structured output. " +
      "Do not respond with plain text — only call this tool exactly once.",
    input_schema: schema,
  };
}

/** Pull the tool_use input out of a response, or null if the model didn't comply. */
function extractToolInput(resp: MessageResponse): Record<string, unknown> | null {
  for (const block of resp.content) {
    if (block.type === "tool_use" && block.name === TOOL_NAME) {
      return block.input;
    }
  }
  return null;
}

/** Format a Zod error as a short bullet list for the repair-attempt user message. */
function formatZodIssues(err: ZodError): string {
  return err.issues
    .slice(0, 10)
    .map((iss) => `  - ${iss.path.join(".") || "(root)"}: ${iss.message}`)
    .join("\n");
}

/**
 * Run an LLM agent. The single entry point for every agent in the pipeline.
 *
 * Implements the layered policy from decision #8A:
 *   1. Build messages (system + user).
 *   2. Call the model with tool_use.
 *   3. Transport-layer retry: exp backoff for transport/429/5xx (max 3).
 *   4. Tool-refusal retry: if the model didn't call the tool, retry once
 *      with a stricter system suffix.
 *   5. Schema-repair retry: if tool input fails Zod, retry once with the
 *      validation errors quoted to the model.
 *   6. Fail-loud after exhaustion.
 */
export async function runLLMAgent<I, O>(
  spec: AgentSpec<I, O>,
  input: I,
  deps: AgentDeps,
): Promise<AgentResult<O>> {
  const { config, client, configDir } = deps;
  const telemetry = deps.telemetry ?? (() => {});
  const now = deps.now ?? Date.now;

  // 1. Resolve agent config — model, prompt, retry budget, temperature.
  const agentName = String(spec.name);
  const agentCfg = (config.agents as Record<string, unknown>)[agentName] as
    | { model: string; prompt: string; max_retries?: number; temperature?: number; max_tokens?: number }
    | undefined;
  if (!agentCfg) {
    throw new LLMError("bad_request", `No [agents.${agentName}] section in vault-pipeline.toml`);
  }
  const maxRetries = agentCfg.max_retries ?? 3;
  const temperature = agentCfg.temperature ?? 0;
  const budgetTokens =
    agentCfg.max_tokens ??
    ((config.budgets as unknown as Record<string, number>)[`${agentName}_tokens`] ?? 8000);

  // 2. Load and version-hash the prompt (decision #10A).
  const prompt = loadPrompt(agentCfg.prompt, configDir);

  // 3. Build the tool definition from the output schema.
  const tool = buildToolDef<O>(spec as unknown as AgentSpec<unknown, O>);

  // 4. Build messages.
  const systemText = (spec.extraSystem ? spec.extraSystem + "\n\n" : "") + prompt.text;
  const userText = spec.formatUserMessage(input);

  const startedAt = now();
  let transportRetries = 0;
  let schemaRepairUsed = false;
  let refusalRetryUsed = false;
  let lastResponse: MessageResponse | null = null;

  /** Build the messages array, optionally appending a repair turn. */
  type AssistantTurn = { role: "assistant"; content: MessageResponse["content"] };
  type UserTurn = { role: "user"; content: string };
  const buildMessages = (
    repairUserText?: string,
    priorAssistant?: MessageResponse,
  ): Array<UserTurn | AssistantTurn> => {
    const msgs: Array<UserTurn | AssistantTurn> = [{ role: "user", content: userText }];
    if (priorAssistant && repairUserText) {
      msgs.push({ role: "assistant", content: priorAssistant.content });
      msgs.push({ role: "user", content: repairUserText });
    }
    return msgs;
  };

  // ---- Transport-retry loop with refusal/repair sublogic ----

  let repairUserText: string | undefined;
  let priorAssistant: MessageResponse | undefined;

  // We run the call up to 3 transport retries × (initial + 1 refusal + 1 repair)
  // attempts. The refusal/repair retries are bounded to 1 each; transport
  // retries don't consume the refusal/repair budget.

  for (let transportAttempt = 0; transportAttempt <= maxRetries; transportAttempt++) {
    // Call model.
    let response: MessageResponse;
    try {
      response = await client.messages.create({
        model: agentCfg.model,
        max_tokens: budgetTokens,
        system: systemText,
        messages: buildMessages(repairUserText, priorAssistant),
        tools: [tool],
        tool_choice: { type: "tool", name: TOOL_NAME },
        temperature,
      });
    } catch (rawErr) {
      const err = categorizeError(rawErr);
      if (isRetryableTransport(err.category) && transportAttempt < maxRetries) {
        transportRetries++;
        const delay = err.retryAfterMs ?? backoffMs(transportAttempt);
        await sleep(delay);
        continue;
      }
      // Fail-loud.
      const tel: LLMCallTelemetry = {
        agent: agentName,
        model: agentCfg.model,
        prompt_version: prompt.versionHash,
        input_tokens: 0,
        output_tokens: 0,
        cost_usd_estimate: 0,
        duration_ms: now() - startedAt,
        transport_retries: transportRetries,
        schema_repair_used: schemaRepairUsed,
        refusal_retry_used: refusalRetryUsed,
        outcome: err.category,
      };
      telemetry(tel);
      throw err;
    }

    lastResponse = response;

    // --- Refusal handling ---
    const toolInput = extractToolInput(response);
    if (toolInput === null) {
      // Model didn't call the tool. One refusal retry per the policy.
      if (!refusalRetryUsed) {
        refusalRetryUsed = true;
        repairUserText =
          `You did not call the ${TOOL_NAME} tool. ` +
          `You MUST respond by calling that tool exactly once. ` +
          `Do not output text. Call the tool now with the structured output.`;
        priorAssistant = response;
        // Reset transport attempt counter so the retry has a full budget.
        transportAttempt = -1; // ++ in for-loop makes it 0
        continue;
      }
      // Already retried once. Fail-loud.
      const err = new LLMError(
        "tool_refusal",
        `Model refused tool_use after retry (stop_reason=${response.stop_reason})`,
      );
      const tel = makeTelemetry(
        agentName,
        agentCfg.model,
        prompt.versionHash,
        response,
        now() - startedAt,
        transportRetries,
        schemaRepairUsed,
        refusalRetryUsed,
        err.category,
      );
      telemetry(tel);
      throw err;
    }

    // --- Schema validation ---
    const parsed = spec.outputSchema.safeParse(toolInput);
    if (!parsed.success) {
      if (!schemaRepairUsed) {
        schemaRepairUsed = true;
        repairUserText =
          `Your tool_use input failed validation against the schema. Errors:\n` +
          `${formatZodIssues(parsed.error)}\n\n` +
          `Call the ${TOOL_NAME} tool again with valid input.`;
        priorAssistant = response;
        transportAttempt = -1; // give repair attempt a full transport budget
        continue;
      }
      const err = new LLMError(
        "validation",
        `Tool input failed Zod validation after repair attempt: ${parsed.error.message}`,
        parsed.error,
      );
      const tel = makeTelemetry(
        agentName,
        agentCfg.model,
        prompt.versionHash,
        response,
        now() - startedAt,
        transportRetries,
        schemaRepairUsed,
        refusalRetryUsed,
        err.category,
      );
      telemetry(tel);
      throw err;
    }

    // --- Success ---
    const tel = makeTelemetry(
      agentName,
      agentCfg.model,
      prompt.versionHash,
      response,
      now() - startedAt,
      transportRetries,
      schemaRepairUsed,
      refusalRetryUsed,
      "ok",
    );
    telemetry(tel);

    return {
      output: parsed.data,
      telemetry: tel,
      memoKey: `${agentName}:${prompt.versionHash}`,
    };
  }

  // We only reach here if the for-loop exhausted without returning. That
  // means transport retries ran out without a successful call.
  const err = new LLMError("unknown", "runLLMAgent exhausted retries without resolution");
  void lastResponse;
  throw err;
}

// ---------- Telemetry helper ----------

function makeTelemetry(
  agentName: string,
  model: string,
  promptVersion: string,
  response: MessageResponse,
  durationMs: number,
  transportRetries: number,
  schemaRepairUsed: boolean,
  refusalRetryUsed: boolean,
  outcome: "ok" | LLMErrorCategory,
): LLMCallTelemetry {
  const inputTokens = response.usage.input_tokens;
  const outputTokens = response.usage.output_tokens;
  return {
    agent: agentName,
    model,
    prompt_version: promptVersion,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cost_usd_estimate: estimateCostUsd(model, inputTokens, outputTokens),
    duration_ms: durationMs,
    transport_retries: transportRetries,
    schema_repair_used: schemaRepairUsed,
    refusal_retry_used: refusalRetryUsed,
    outcome,
  };
}
