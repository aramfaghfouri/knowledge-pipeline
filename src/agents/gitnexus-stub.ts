/**
 * In-memory GitNexus stub.
 *
 * Used by tests and by the `endpoint = "stub"` path in production config.
 * Programmable: tests register a `CommitContext` for a given SHA and the
 * stub returns it; tests can also configure the stub to time out, throw,
 * or delay to exercise the Reader's retry policy.
 *
 * The stub is deterministic by construction. No network, no SQLite, no
 * external state.
 */

import type { CommitContext, GitNexusAdapter } from "./gitnexus-types.js";

interface StubBehavior {
  /** What the wait_for_index_ready call does. */
  waitMode: "ready" | "timeout" | "error";
  /** Recorded CommitContext to return for the SHA. */
  context?: CommitContext;
  /** Optional artificial delay before resolving wait. */
  delayMs?: number;
}

export class GitNexusStub implements GitNexusAdapter {
  private readonly behaviors = new Map<string, StubBehavior>();

  /** Register a successful response for a SHA. */
  registerReady(sha: string, context: CommitContext, delayMs = 0): this {
    this.behaviors.set(sha, { waitMode: "ready", context, delayMs });
    return this;
  }

  /** Register a timeout for a SHA — wait_for_index_ready will reject with TimeoutError. */
  registerTimeout(sha: string): this {
    this.behaviors.set(sha, { waitMode: "timeout" });
    return this;
  }

  /** Register an error for a SHA. */
  registerError(sha: string): this {
    this.behaviors.set(sha, { waitMode: "error" });
    return this;
  }

  async waitForIndexReady(sha: string, timeoutMs: number): Promise<void> {
    const beh = this.behaviors.get(sha);
    if (!beh) {
      // Unknown SHA — default to timeout so missing fixtures fail loudly in tests.
      await new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`GitNexus stub: unknown SHA ${sha}`)), timeoutMs),
      );
      return;
    }
    if (beh.waitMode === "timeout") {
      await new Promise((_, reject) =>
        setTimeout(() => {
          const err = Object.assign(new Error("GitNexus index-ready timeout"), {
            name: "TimeoutError",
          });
          reject(err);
        }, Math.min(timeoutMs, 50)),
      );
      return;
    }
    if (beh.waitMode === "error") {
      throw Object.assign(new Error("GitNexus stub: registered error"), { name: "GitNexusError" });
    }
    if (beh.delayMs && beh.delayMs > 0) {
      await new Promise((r) => setTimeout(r, beh.delayMs));
    }
    return;
  }

  async fetchCommitContext(sha: string): Promise<CommitContext> {
    const beh = this.behaviors.get(sha);
    if (!beh || !beh.context) {
      throw new Error(`GitNexus stub: no context registered for SHA ${sha}`);
    }
    return beh.context;
  }
}
