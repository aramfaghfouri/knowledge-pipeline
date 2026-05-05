/**
 * GitNexus integration types.
 *
 * GitNexus is a code-knowledge graph (per the design spec). The Reader
 * needs three operations from it:
 *
 *   1. wait_for_index_ready(sha, timeout)
 *      - Returns when GitNexus has fully indexed the given SHA, or throws
 *        on timeout. Per locked decision, we fail-loud after timeout and
 *        dead-letter on the second timeout.
 *   2. detect_changes(sha)
 *      - Returns the symbol-level rename and signature-change relations
 *        derived from indexing this commit's diff.
 *   3. query(commit_context_query, sha)
 *      - One consolidated Cypher query (decision #13A from Phase 1) that
 *        returns the pre-built CommitContext slice the agents need.
 *
 * We define the interface here. A real adapter implementing this against
 * the actual GitNexus MCP server lives in `gitnexus-mcp.ts` (built later
 * in Phase 2 once the GitNexus side is wired up). Tests use the in-memory
 * stub from `gitnexus-stub.ts`.
 */

import { z } from "zod";

/** Minimal symbol descriptor — function/class/module identified by GitNexus. */
export const GitNexusSymbolSchema = z
  .object({
    /** Stable canonical ID across renames. GitNexus tracks this. */
    canonical_id: z.string(),
    /** Human-readable name. */
    name: z.string(),
    /** Symbol kind. */
    kind: z.enum(["function", "method", "class", "module", "interface", "type", "other"]),
    /** Current path in the repo. */
    path: z.string(),
    /** Programming language. */
    language: z.string().default("unknown"),
  })
  .strict();
export type GitNexusSymbol = z.infer<typeof GitNexusSymbolSchema>;

/** A reference relation between two symbols. */
export const GitNexusEdgeSchema = z
  .object({
    from_canonical_id: z.string(),
    to_canonical_id: z.string(),
    /** "calls" | "imports" | "extends" | "implements" | etc. */
    kind: z.string(),
  })
  .strict();
export type GitNexusEdge = z.infer<typeof GitNexusEdgeSchema>;

/**
 * Output of the consolidated commit-context query (decision #13A).
 *
 * One round-trip per commit. Carries everything Phase 2 agents need:
 *   - symbols touched by this commit (as add/modify/delete/rename)
 *   - inbound callers / outbound callees of those symbols (for blast radius)
 *   - rename relations (for component-identity resolution)
 *   - import-graph deltas (for new dependency detection in Phase 3)
 */
export const CommitContextSchema = z
  .object({
    sha: z.string(),
    /** Symbols that this commit added. */
    added_symbols: z.array(GitNexusSymbolSchema).default([]),
    /** Symbols that this commit modified. */
    modified_symbols: z.array(GitNexusSymbolSchema).default([]),
    /** Symbols that this commit removed. */
    removed_symbols: z.array(GitNexusSymbolSchema).default([]),
    /** Renames detected across this commit, paired old→new. */
    renames: z
      .array(
        z.object({
          old: GitNexusSymbolSchema,
          new: GitNexusSymbolSchema,
        }),
      )
      .default([]),
    /** Symbols whose signature changed (decision #13A — signature-change relation). */
    signature_changes: z.array(GitNexusSymbolSchema).default([]),
    /** Inbound callers of any modified/removed symbol — for blast radius. */
    inbound_callers: z.array(GitNexusEdgeSchema).default([]),
    /** Outbound callees from any modified symbol. */
    outbound_callees: z.array(GitNexusEdgeSchema).default([]),
    /** New imports introduced (for Phase 3 dependency tracking). */
    new_imports: z.array(z.string()).default([]),
    /** Removed imports. */
    removed_imports: z.array(z.string()).default([]),
    /** Optional raw diff text, RTK-compressed if available. May be null
     *  for very large diffs (truncated by overflow strategy). */
    raw_diff_compressed: z.string().nullable().default(null),
  })
  .strict();
export type CommitContext = z.infer<typeof CommitContextSchema>;

/** Adapter interface implemented by both the real MCP adapter and the test stub. */
export interface GitNexusAdapter {
  /** Wait for GitNexus to finish indexing the given SHA. Throws on timeout. */
  waitForIndexReady(sha: string, timeoutMs: number): Promise<void>;
  /** Run the consolidated commit-context query for the given SHA. */
  fetchCommitContext(sha: string): Promise<CommitContext>;
}
