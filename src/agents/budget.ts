/**
 * Token budget pre-flight (decision #15A).
 *
 * Bridge strategy: estimate input tokens, drop `raw_diff_compressed` when
 * budget would be exceeded, log a `truncated: true` flag on the resulting
 * Commit note.
 *
 * The full summarize-then-hunk strategy (partition by component, run Mapper
 * N times, merge) ships as a pure helper in `context-partition.ts`. Wiring
 * it into the worker is post-MVP.
 *
 * Token estimation: 4 chars/token heuristic. Not exact — actual usage comes
 * from the API response. We only need it for a cheap pre-flight check.
 */

import type { CommitContext } from "./gitnexus-types.js";

const CHARS_PER_TOKEN = 4;

/** Cheap input-token estimator for pre-flight checks. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

export interface TruncationResult {
  context: CommitContext;
  truncated: boolean;
  truncation_reason: string | null;
}

/**
 * Check whether a CommitContext fits the agent's input budget. If not,
 * return a truncated copy with `raw_diff_compressed` dropped and the
 * reason recorded.
 *
 * The budget is the agent's `max_tokens` minus a safety reserve for the
 * prompt and message scaffolding (we reserve ~30% by default).
 */
export function applyTruncationIfNeeded(
  context: CommitContext,
  budgetTokens: number,
  reservePct = 0.3,
): TruncationResult {
  const usableBudget = Math.floor(budgetTokens * (1 - reservePct));

  // Estimate the size of the optional `raw_diff_compressed` block.
  const diffTokens = context.raw_diff_compressed
    ? estimateTokens(context.raw_diff_compressed)
    : 0;

  // Estimate the size of the structured fields. Most agents serialize them
  // into the user message, so character count ≈ JSON size.
  const structuredTokens = estimateTokens(
    JSON.stringify({
      added: context.added_symbols,
      modified: context.modified_symbols,
      removed: context.removed_symbols,
      renames: context.renames,
      signature_changes: context.signature_changes,
      inbound_callers: context.inbound_callers,
      outbound_callees: context.outbound_callees,
      new_imports: context.new_imports,
      removed_imports: context.removed_imports,
    }),
  );

  const totalTokens = diffTokens + structuredTokens;

  if (totalTokens <= usableBudget) {
    return { context, truncated: false, truncation_reason: null };
  }

  // First action: drop the raw diff. That's almost always the largest input.
  if (diffTokens > 0 && structuredTokens <= usableBudget) {
    return {
      context: { ...context, raw_diff_compressed: null },
      truncated: true,
      truncation_reason: `diff-too-large (${diffTokens} estimated tokens dropped)`,
    };
  }

  // Second action (rare): structured fields alone exceed budget. Phase 3's
  // summarize-then-hunk will split by component; for Phase 2 we record the
  // overflow and let the agents proceed with the full structured payload.
  // The runner will return a token_budget error if the API rejects the call;
  // the worker's existing fail-loud + replay handling takes over.
  return {
    context: { ...context, raw_diff_compressed: null },
    truncated: true,
    truncation_reason: `over-budget (structured=${structuredTokens}, budget=${usableBudget}); Phase 3 will split by component`,
  };
}
