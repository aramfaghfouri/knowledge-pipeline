/**
 * SDK-boundary mock client (decision #9A).
 *
 * Test agents inject one of these where production code injects a real
 * Anthropic SDK instance. Two modes:
 *
 *   1. **Programmatic**: tests push responses or errors onto the stack;
 *      the mock returns them in order. Use for chaos tests and unit tests
 *      where the LLM behavior is the variable being tested.
 *
 *   2. **Fixture**: tests load a JSON fixture from `tests/fixtures/llm/`
 *      and the mock replays it. Use for E2E tests where the LLM is the
 *      OUTSIDE of the test, not the SUT. Re-record via a future
 *      `pnpm record:fixtures` command (Phase 2 ships the file format; the
 *      record script is in Day 5 polish).
 *
 * The mock records every call's request so tests can assert on prompts.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import type {
  AnthropicLikeClient,
  ContentBlock,
  MessageCreateRequest,
  MessageResponse,
} from "../../src/agents/sdk-types.js";

/** A canned response. Either a real MessageResponse or an error to throw. */
export type CannedResponse =
  | { kind: "ok"; response: MessageResponse }
  | { kind: "throw"; error: unknown };

/** Programmable mock — push responses, observe calls. */
export class MockAnthropicClient implements AnthropicLikeClient {
  private readonly stack: CannedResponse[] = [];
  /** Per-agent named queues. Used when parallelism makes order unreliable. */
  private readonly namedQueues = new Map<string, CannedResponse[]>();
  /** Function to identify which named queue a request belongs to. */
  private routeBy: ((req: MessageCreateRequest) => string | null) | null = null;
  public readonly calls: MessageCreateRequest[] = [];

  /** Push a successful response. Returned on the next call. */
  pushOk(partial: Partial<MessageResponse> & { content: ContentBlock[] }): this {
    const response: MessageResponse = {
      id: partial.id ?? `msg_${this.stack.length + 1}`,
      role: "assistant",
      model: partial.model ?? "claude-sonnet-4-6",
      content: partial.content,
      stop_reason: partial.stop_reason ?? "tool_use",
      usage: partial.usage ?? { input_tokens: 100, output_tokens: 50 },
    };
    this.stack.push({ kind: "ok", response });
    return this;
  }

  /** Push a tool_use response. Helper for the common case. */
  pushToolUse(toolName: string, input: Record<string, unknown>, opts?: Partial<MessageResponse>): this {
    return this.pushOk({
      ...opts,
      content: [{ type: "tool_use", id: `tu_${this.stack.length + 1}`, name: toolName, input }],
      stop_reason: "tool_use",
    });
  }

  /** Push a "model refused tool_use" response (text-only). */
  pushRefusal(text = "I cannot do that."): this {
    return this.pushOk({
      content: [{ type: "text", text }],
      stop_reason: "end_turn",
    });
  }

  /** Push an error to be thrown by the next call. */
  pushError(error: unknown): this {
    this.stack.push({ kind: "throw", error });
    return this;
  }

  /** Convenience: push an HTTP-style error with a status. */
  pushHttpError(status: number, message = `HTTP ${status}`): this {
    const err = Object.assign(new Error(message), { status, name: "APIError" });
    return this.pushError(err);
  }

  /** Convenience: push a transport-style error. */
  pushTransportError(message = "fetch failed"): this {
    const err = Object.assign(new Error(message), { name: "FetchError" });
    return this.pushError(err);
  }

  /**
   * Configure agent-aware response routing. When parallel agents make calls,
   * the default FIFO stack races; named queues fix that.
   *
   * `routeFn(req)` should return the queue name to dispatch from, or null
   * to fall through to the default FIFO stack.
   *
   * Use `pushForAgent(name, ...)` to push into a named queue.
   */
  enableAgentRouting(routeFn: (req: MessageCreateRequest) => string | null): this {
    this.routeBy = routeFn;
    return this;
  }

  /** Push a tool_use response into a named queue (use with enableAgentRouting). */
  pushForAgent(
    agentName: string,
    toolName: string,
    input: Record<string, unknown>,
  ): this {
    const queue = this.namedQueues.get(agentName) ?? [];
    const response: MessageResponse = {
      id: `msg_${agentName}_${queue.length + 1}`,
      role: "assistant",
      model: "claude-sonnet-4-6",
      content: [{ type: "tool_use", id: `tu_${queue.length + 1}`, name: toolName, input }],
      stop_reason: "tool_use",
      usage: { input_tokens: 100, output_tokens: 50 },
    };
    queue.push({ kind: "ok", response });
    this.namedQueues.set(agentName, queue);
    return this;
  }

  messages = {
    create: async (req: MessageCreateRequest): Promise<MessageResponse> => {
      this.calls.push(req);
      // Try routing first.
      if (this.routeBy) {
        const name = this.routeBy(req);
        if (name !== null) {
          const queue = this.namedQueues.get(name);
          if (queue && queue.length > 0) {
            const next = queue.shift()!;
            if (next.kind === "throw") throw next.error;
            return next.response;
          }
          throw new Error(
            `MockAnthropicClient: no canned response for agent "${name}" (call ${this.calls.length}). ` +
              `Push one with .pushForAgent("${name}", ...).`,
          );
        }
      }
      // Fall through to default FIFO stack.
      const next = this.stack.shift();
      if (!next) {
        throw new Error(
          `MockAnthropicClient: no canned response for call ${this.calls.length}. ` +
            `Push one with .pushToolUse() / .pushOk() / .pushError().`,
        );
      }
      if (next.kind === "throw") throw next.error;
      return next.response;
    },
  };

  /** True if every queued response was consumed. */
  get drained(): boolean {
    if (this.stack.length > 0) return false;
    for (const queue of this.namedQueues.values()) {
      if (queue.length > 0) return false;
    }
    return true;
  }
}

// ---------- Fixture-replay mode ----------

interface FixtureEntry {
  /** Optional: assert the request matches when replaying. Loose match on model and message count. */
  expect?: { model?: string; messages_count?: number };
  /** The recorded response, OR an error to throw. */
  response?: MessageResponse;
  error?: { name: string; message: string; status?: number };
}

interface Fixture {
  agent: string;
  test_name: string;
  recorded_at?: string;
  /** Sequence of canned responses for this test. */
  entries: FixtureEntry[];
}

/**
 * Load a JSON fixture and return a MockAnthropicClient pre-populated with
 * its recorded responses.
 *
 * Path convention: `tests/fixtures/llm/<agent>/<test-name>.json`.
 */
export function loadFixture(agent: string, testName: string, fixturesDir?: string): MockAnthropicClient {
  const root = fixturesDir ?? path.resolve(process.cwd(), "tests", "fixtures", "llm");
  const file = path.join(root, agent, `${testName}.json`);
  if (!existsSync(file)) {
    throw new Error(
      `Fixture not found: ${file}\n` +
        `Re-record with ANTHROPIC_API_KEY=... pnpm record:fixtures (Phase 2 day-5 task).`,
    );
  }
  const raw = readFileSync(file, "utf-8");
  const fixture = JSON.parse(raw) as Fixture;
  const mock = new MockAnthropicClient();
  for (const entry of fixture.entries) {
    if (entry.error) {
      const err = Object.assign(new Error(entry.error.message), {
        name: entry.error.name,
        status: entry.error.status,
      });
      mock.pushError(err);
    } else if (entry.response) {
      mock.pushOk(entry.response);
    }
  }
  return mock;
}
