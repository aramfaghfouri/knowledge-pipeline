/**
 * Token budget pre-flight tests (decision #15A).
 */

import { describe, expect, it } from "vitest";

import { applyTruncationIfNeeded, estimateTokens } from "../src/agents/budget.js";
import type { CommitContext } from "../src/agents/gitnexus-types.js";

const baseContext: CommitContext = {
  sha: "abc123",
  added_symbols: [],
  modified_symbols: [],
  removed_symbols: [],
  renames: [],
  signature_changes: [],
  inbound_callers: [],
  outbound_callees: [],
  new_imports: [],
  removed_imports: [],
  raw_diff_compressed: null,
};

describe("estimateTokens", () => {
  it("uses the 4-chars-per-token heuristic", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcdefgh")).toBe(2);
    expect(estimateTokens("a".repeat(401))).toBe(101);
  });
});

describe("applyTruncationIfNeeded", () => {
  it("does not truncate when context fits the budget", () => {
    const result = applyTruncationIfNeeded(baseContext, 10000);
    expect(result.truncated).toBe(false);
    expect(result.context.raw_diff_compressed).toBe(null);
    expect(result.truncation_reason).toBe(null);
  });

  it("drops raw_diff_compressed when it pushes the context over budget", () => {
    const ctx: CommitContext = {
      ...baseContext,
      raw_diff_compressed: "x".repeat(40_000), // ≈10k tokens
    };
    const result = applyTruncationIfNeeded(ctx, 1000); // tight budget
    expect(result.truncated).toBe(true);
    expect(result.context.raw_diff_compressed).toBe(null);
    expect(result.truncation_reason).toContain("diff-too-large");
    // Structured fields preserved
    expect(result.context.added_symbols).toEqual([]);
  });

  it("flags overflow when even structured fields exceed budget", () => {
    // Build a synthetic context with many symbols — large structured payload.
    const manySymbols = Array.from({ length: 1000 }, (_, i) => ({
      canonical_id: `sym:module.func${i}`.repeat(10),
      name: `func${i}`,
      kind: "function" as const,
      path: `src/file${i}.py`,
      language: "python",
    }));
    const ctx: CommitContext = {
      ...baseContext,
      modified_symbols: manySymbols,
    };
    const result = applyTruncationIfNeeded(ctx, 1000);
    expect(result.truncated).toBe(true);
    expect(result.truncation_reason).toContain("over-budget");
  });

  it("preserves structured payload while dropping diff", () => {
    const ctx: CommitContext = {
      ...baseContext,
      added_symbols: [
        {
          canonical_id: "sym:auth.verify",
          name: "verify",
          kind: "function",
          path: "src/auth.py",
          language: "python",
        },
      ],
      raw_diff_compressed: "x".repeat(80_000),
    };
    const result = applyTruncationIfNeeded(ctx, 5000);
    expect(result.truncated).toBe(true);
    expect(result.context.raw_diff_compressed).toBe(null);
    expect(result.context.added_symbols.length).toBe(1);
    expect(result.context.added_symbols[0]!.name).toBe("verify");
  });

  it("respects the reservePct safety margin", () => {
    // With 1000 budget and 30% reserve, usable is 700.
    // Build a payload right at 700 tokens — should fit.
    // Build a payload at 800 — should not fit.
    const small: CommitContext = {
      ...baseContext,
      raw_diff_compressed: "x".repeat(2000), // 500 tokens, fits in 700
    };
    expect(applyTruncationIfNeeded(small, 1000).truncated).toBe(false);

    const large: CommitContext = {
      ...baseContext,
      raw_diff_compressed: "x".repeat(3500), // ≈875 tokens, exceeds 700
    };
    expect(applyTruncationIfNeeded(large, 1000).truncated).toBe(true);
  });
});
