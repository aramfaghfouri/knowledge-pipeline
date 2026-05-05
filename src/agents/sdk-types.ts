/**
 * SDK boundary types.
 *
 * Per decision #9A, tests mock this layer (not HTTP). The runner takes an
 * `AnthropicLikeClient` dependency; production code passes a real
 * `Anthropic` instance, tests pass a recorded-fixture-replaying mock.
 *
 * We deliberately don't re-export Anthropic's full type surface — only
 * what the runner actually uses. This keeps the mock minimal and decouples
 * us from SDK internals.
 */

/** Tool definition for tool_use (decision #6A) — JSON Schema shape. */
export interface ToolDef {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

/** A single content block in a message, narrowed to what we use. */
export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> };

/** The message-create response, narrowed to what we use. */
export interface MessageResponse {
  id: string;
  role: "assistant";
  model: string;
  content: ContentBlock[];
  /** When set to "tool_use", the model called the tool we requested. */
  stop_reason:
    | "end_turn"
    | "tool_use"
    | "max_tokens"
    | "stop_sequence"
    | "pause_turn"
    | "refusal"
    | string;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
  };
}

/** Subset of `messages.create` args we use. */
export interface MessageCreateRequest {
  model: string;
  max_tokens: number;
  system?: string;
  messages: Array<{
    role: "user" | "assistant";
    content: string | ContentBlock[];
  }>;
  tools?: ToolDef[];
  tool_choice?:
    | { type: "auto" }
    | { type: "any" }
    | { type: "tool"; name: string };
  temperature?: number;
}

/** Anything that quacks like `client.messages.create`. */
export interface AnthropicLikeClient {
  messages: {
    create(req: MessageCreateRequest): Promise<MessageResponse>;
  };
}

/** Error categories from decision #8A — drives the retry policy. */
export type LLMErrorCategory =
  | "transport" // network/DNS/TCP — retry with backoff
  | "rate_limit" // 429 — retry, respect Retry-After
  | "server" // 5xx — retry with backoff
  | "auth" // 401/403 — fail loud
  | "bad_request" // 400 — fail loud (our prompt bug)
  | "token_budget" // self-imposed; runner triggers overflow strategy
  | "tool_refusal" // model declined tool_use
  | "validation" // tool input was JSON but failed Zod
  | "unknown"; // anything else — fail loud

export class LLMError extends Error {
  constructor(
    public readonly category: LLMErrorCategory,
    message: string,
    public override readonly cause?: unknown,
    /** HTTP-style status, when applicable. */
    public readonly status?: number,
    /** Server-suggested retry delay in ms, when applicable. */
    public readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "LLMError";
  }
}

/** Categorize an SDK error into one of our buckets. */
export function categorizeError(err: unknown): LLMError {
  if (err instanceof LLMError) return err;
  // Anthropic SDK errors have .status and .name fields; we duck-type them.
  const e = err as { status?: number; name?: string; message?: string; headers?: Record<string, string> };
  const status = typeof e?.status === "number" ? e.status : undefined;
  const message = typeof e?.message === "string" ? e.message : String(err);

  if (status === 401 || status === 403) {
    return new LLMError("auth", `Auth failure (${status}): ${message}`, err, status);
  }
  if (status === 400) {
    return new LLMError("bad_request", `Bad request (400): ${message}`, err, status);
  }
  if (status === 429) {
    const retryAfterRaw = e?.headers?.["retry-after"];
    const retryAfterMs = retryAfterRaw ? Number.parseFloat(retryAfterRaw) * 1000 : undefined;
    return new LLMError("rate_limit", `Rate limited (429)`, err, status, retryAfterMs);
  }
  if (status !== undefined && status >= 500 && status < 600) {
    return new LLMError("server", `Server error (${status}): ${message}`, err, status);
  }
  // Network/transport errors don't have a status. Heuristic: name like
  // "FetchError", "TypeError" with "fetch" in message, or ECONNRESET-style.
  const name = e?.name ?? "";
  if (
    /Fetch|Network|TimeoutError/i.test(name) ||
    /fetch|ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED/i.test(message)
  ) {
    return new LLMError("transport", `Transport error: ${message}`, err);
  }
  return new LLMError("unknown", message, err, status);
}
