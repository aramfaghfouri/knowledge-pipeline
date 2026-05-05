/**
 * CommitContext partitioner — pure function for summarize-then-hunk overflow.
 *
 * Phase 2's truncation pre-flight (`applyTruncationIfNeeded`) drops
 * `raw_diff_compressed` when context exceeds budget. That's the bridge
 * strategy. The full strategy from spec §12 partitions the symbols/imports
 * into chunks, runs the agent N times once per partition, and stitches
 * outputs.
 *
 * This module ships the pure partitioner. Wiring it into the worker is a
 * Phase 4-full task that involves:
 *   1. Detect oversized context (existing budget pre-flight does this).
 *   2. Call `partitionContext()` with a target chunk size.
 *   3. For each partition, run `runImpactMapper()` and collect outputs.
 *   4. Merge outputs by `purpose_label` (the simple strategy: same label →
 *      same component; different labels → separate components).
 *
 * What's pure:
 *   - The partitioning algorithm has no side effects.
 *   - Partitions cover all symbols/imports exactly once (no dups, no gaps).
 *   - The partition strategy preserves locality: symbols sharing a path go
 *     in the same partition when possible, so the Mapper sees coherent
 *     context for each component.
 *
 * Wired into `worker.runImpactStage` — when total symbols exceed
 * `budgets.impact_mapper_partition_target`, the worker partitions, runs
 * the Mapper once per partition, and merges via `mergeImpactReports`.
 */

import type {
  CommitContext,
  GitNexusEdge,
  GitNexusSymbol,
} from "../agents/gitnexus-types.js";

export interface PartitionOptions {
  /** Target number of symbols per partition. Soft limit; partitions may
   *  overshoot when locality matters. */
  target_symbols_per_partition: number;
}

/**
 * Partition a CommitContext into N coherent chunks for summarize-then-hunk.
 *
 * Strategy (path-locality-preserving):
 *   1. Group symbols by their `path` field (added + modified + removed).
 *   2. Sort path groups by total symbol count (ascending — smaller groups
 *      pack more efficiently).
 *   3. Greedily pack path groups into partitions, advancing to a new
 *      partition when the current one would exceed `target_symbols_per_partition`.
 *   4. New imports/removed imports go in partition 0 (all partitions get
 *      them — they're cross-cutting context).
 *   5. Inbound/outbound callers attached to a symbol go in the same
 *      partition as their symbol.
 *
 * Invariants (verified by tests):
 *   - Every input symbol appears in exactly one partition.
 *   - Each partition's `sha`, `new_imports`, `removed_imports` match the
 *     input (cross-cutting).
 *   - `raw_diff_compressed` is intentionally dropped — partitioning happens
 *     because the full diff was too big to fit, so a per-partition diff
 *     would defeat the purpose.
 */
export function partitionContext(
  ctx: CommitContext,
  opts: PartitionOptions,
): CommitContext[] {
  if (opts.target_symbols_per_partition <= 0) {
    throw new Error("target_symbols_per_partition must be > 0");
  }

  // 1. Group symbols by path. Track which "kind" (added/modified/removed)
  //    each symbol belongs to so we can reconstruct per partition.
  type SymbolWithKind = {
    sym: GitNexusSymbol;
    kind: "added" | "modified" | "removed";
  };
  const byPath = new Map<string, SymbolWithKind[]>();
  for (const sym of ctx.added_symbols) {
    if (!byPath.has(sym.path)) byPath.set(sym.path, []);
    byPath.get(sym.path)!.push({ sym, kind: "added" });
  }
  for (const sym of ctx.modified_symbols) {
    if (!byPath.has(sym.path)) byPath.set(sym.path, []);
    byPath.get(sym.path)!.push({ sym, kind: "modified" });
  }
  for (const sym of ctx.removed_symbols) {
    if (!byPath.has(sym.path)) byPath.set(sym.path, []);
    byPath.get(sym.path)!.push({ sym, kind: "removed" });
  }

  // 2. Sort path groups by size (ascending — smaller fits first improves packing)
  const pathGroups = [...byPath.entries()].sort(
    ([, a], [, b]) => a.length - b.length,
  );

  // 3. Greedy pack into partitions
  const partitionPaths: Array<Set<string>> = [];
  let currentSize = 0;
  let currentPaths = new Set<string>();
  for (const [pathName, syms] of pathGroups) {
    if (currentSize > 0 && currentSize + syms.length > opts.target_symbols_per_partition) {
      partitionPaths.push(currentPaths);
      currentPaths = new Set();
      currentSize = 0;
    }
    currentPaths.add(pathName);
    currentSize += syms.length;
  }
  if (currentSize > 0) {
    partitionPaths.push(currentPaths);
  }
  // Edge case: zero symbols → zero partitions. Caller should detect and skip.
  if (partitionPaths.length === 0) {
    return [];
  }

  // 4. For each partition, build a CommitContext containing:
  //    - symbols whose path is in this partition
  //    - edges (inbound_callers, outbound_callees, signature_changes, renames)
  //      whose `from`/`to` symbol path is in this partition
  //    - imports (new + removed) — included in EVERY partition (cross-cutting)
  //    - sha and metadata
  const partitions: CommitContext[] = [];
  for (let i = 0; i < partitionPaths.length; i++) {
    const paths = partitionPaths[i]!;
    const filterByPath = (symbols: readonly GitNexusSymbol[]): GitNexusSymbol[] =>
      symbols.filter((s) => paths.has(s.path));
    // Edges: include if either endpoint's canonical_id is in this partition.
    const idsInPartition = new Set<string>();
    for (const ks of byPath.entries()) {
      if (paths.has(ks[0])) {
        for (const sym of ks[1]) idsInPartition.add(sym.sym.canonical_id);
      }
    }
    const filterByEndpoint = (edges: readonly GitNexusEdge[]): GitNexusEdge[] =>
      edges.filter(
        (e) =>
          idsInPartition.has(e.from_canonical_id) ||
          idsInPartition.has(e.to_canonical_id),
      );

    partitions.push({
      sha: ctx.sha,
      added_symbols: filterByPath(ctx.added_symbols),
      modified_symbols: filterByPath(ctx.modified_symbols),
      removed_symbols: filterByPath(ctx.removed_symbols),
      // Renames: keep the pair if EITHER side's path is in this partition.
      renames: ctx.renames.filter(
        (r) => paths.has(r.old.path) || paths.has(r.new.path),
      ),
      // signature_changes are symbols (not edges); filter by path like other symbols.
      signature_changes: filterByPath(ctx.signature_changes),
      inbound_callers: filterByEndpoint(ctx.inbound_callers),
      outbound_callees: filterByEndpoint(ctx.outbound_callees),
      // Imports are cross-cutting — every partition gets them.
      new_imports: ctx.new_imports,
      removed_imports: ctx.removed_imports,
      // Per design: drop raw_diff for partitions.
      raw_diff_compressed: null,
    });
  }
  return partitions;
}

/**
 * Verify partitioning preserved every input symbol exactly once.
 * Used by tests as the canonical correctness check.
 */
export function verifyPartitionInvariants(
  original: CommitContext,
  partitions: CommitContext[],
): void {
  const allOriginalIds = new Set<string>();
  for (const s of [...original.added_symbols, ...original.modified_symbols, ...original.removed_symbols]) {
    allOriginalIds.add(s.canonical_id);
  }

  const seen = new Map<string, number>();
  for (const p of partitions) {
    for (const s of [...p.added_symbols, ...p.modified_symbols, ...p.removed_symbols]) {
      seen.set(s.canonical_id, (seen.get(s.canonical_id) ?? 0) + 1);
    }
  }

  for (const id of allOriginalIds) {
    const count = seen.get(id) ?? 0;
    if (count !== 1) {
      throw new Error(
        `Partition invariant violated: symbol ${id} appears in ${count} partitions (expected 1).`,
      );
    }
  }
  for (const id of seen.keys()) {
    if (!allOriginalIds.has(id)) {
      throw new Error(
        `Partition invariant violated: symbol ${id} not in original context.`,
      );
    }
  }
}

/**
 * Merge N ImpactReports (one per partition) into a single report.
 *
 * Strategy:
 *   - `affected_components`: dedupe by `purpose_label`. When two reports
 *     identify the same label, keep the entry with higher severity. Merge
 *     `touched_paths` (union, dedup). Concatenate summaries with " / ".
 *   - `blast_radius_score`: max across partitions (each partition saw a
 *     subset, so the true radius is at least as large as any partition's).
 *   - `risk_level`: take the highest-severity level seen.
 *   - `headline`: from the partition with the highest blast radius (most
 *     impactful slice). Falls back to first non-empty.
 *   - `notes`: concatenated when all partitions add detail.
 *
 * Returns null if reports is empty (caller should fall back to truncation).
 */
export function mergeImpactReports(
  reports: import("./impact-mapper-types.js").ImpactReport[],
): import("./impact-mapper-types.js").ImpactReport | null {
  if (reports.length === 0) return null;
  if (reports.length === 1) return reports[0]!;

  type AC = import("./impact-mapper-types.js").ImpactReport["affected_components"][number];
  const byLabel = new Map<string, AC>();
  for (const r of reports) {
    for (const c of r.affected_components) {
      const existing = byLabel.get(c.purpose_label);
      if (!existing) {
        byLabel.set(c.purpose_label, { ...c });
        continue;
      }
      // Merge: take max severity, union touched_paths, concat summaries.
      const mergedPaths = [...new Set([...existing.touched_paths, ...c.touched_paths])];
      const mergedSummary =
        existing.summary === c.summary
          ? existing.summary
          : `${existing.summary} / ${c.summary}`;
      byLabel.set(c.purpose_label, {
        purpose_label: c.purpose_label,
        existing_match: existing.existing_match ?? c.existing_match,
        summary: mergedSummary,
        touched_paths: mergedPaths,
        severity: Math.max(existing.severity, c.severity),
      });
    }
  }

  const riskLevels = ["low", "medium", "high", "critical"] as const;
  type RL = (typeof riskLevels)[number];
  const maxRiskLevel = (a: RL, b: RL): RL =>
    riskLevels.indexOf(a) >= riskLevels.indexOf(b) ? a : b;

  let mergedRisk: RL = "low";
  let maxBlast = 0;
  let headline = "";
  let headlineFromPartition = -1;
  const notesPieces: string[] = [];

  for (let i = 0; i < reports.length; i++) {
    const r = reports[i]!;
    mergedRisk = maxRiskLevel(mergedRisk, r.risk_level);
    if (r.blast_radius_score > maxBlast) {
      maxBlast = r.blast_radius_score;
      headline = r.headline;
      headlineFromPartition = i;
    } else if (headlineFromPartition === -1 && r.headline) {
      headline = r.headline;
      headlineFromPartition = i;
    }
    if (r.notes && r.notes.trim().length > 0) notesPieces.push(r.notes);
  }

  return {
    affected_components: [...byLabel.values()],
    blast_radius_score: maxBlast,
    risk_level: mergedRisk,
    headline: headline || "Merged from partitioned analysis",
    notes:
      notesPieces.length === 0
        ? `Partitioned across ${reports.length} chunks; outputs merged.`
        : notesPieces.join(" | ") + ` (Partitioned across ${reports.length} chunks.)`,
  };
}
