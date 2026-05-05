/**
 * Tests for the CommitContext partitioner.
 *
 * Verifies the partition invariants:
 *   - Every input symbol appears in exactly one partition.
 *   - Cross-cutting imports are present in every partition.
 *   - Edges (inbound_callers, signature_changes, etc) follow their endpoint
 *     symbols.
 *   - Path-locality: symbols sharing a path go in the same partition.
 *   - raw_diff_compressed is dropped per design.
 */

import { describe, expect, it } from "vitest";

import {
  partitionContext,
  verifyPartitionInvariants,
} from "../src/agents/context-partition.js";
import type { CommitContext, GitNexusSymbol } from "../src/agents/gitnexus-types.js";

function makeSym(id: string, path: string, name?: string): GitNexusSymbol {
  return {
    canonical_id: id,
    name: name ?? id.split(":")[1] ?? id,
    kind: "function",
    path,
    language: "python",
  };
}

describe("partitionContext", () => {
  const ctx: CommitContext = {
    sha: "abc1234",
    added_symbols: [
      makeSym("sym:auth.verify", "src/auth/token.py"),
      makeSym("sym:auth.refresh", "src/auth/token.py"),
      makeSym("sym:store.save", "src/store.py"),
    ],
    modified_symbols: [
      makeSym("sym:store.load", "src/store.py"),
    ],
    removed_symbols: [
      makeSym("sym:legacy.foo", "src/legacy.py"),
    ],
    renames: [],
    signature_changes: [
      makeSym("sym:auth.verify", "src/auth/token.py"),
    ],
    inbound_callers: [
      { from_canonical_id: "sym:api.handler", to_canonical_id: "sym:auth.verify", kind: "calls" },
    ],
    outbound_callees: [
      { from_canonical_id: "sym:store.save", to_canonical_id: "sym:db.write", kind: "calls" },
    ],
    new_imports: ["jwt", "cryptography"],
    removed_imports: ["legacy_lib"],
    raw_diff_compressed: "(some compressed diff)",
  };

  it("returns one partition when all symbols fit under target", () => {
    const parts = partitionContext(ctx, { target_symbols_per_partition: 100 });
    expect(parts.length).toBe(1);
    expect(parts[0]!.added_symbols.length).toBe(3);
    expect(parts[0]!.modified_symbols.length).toBe(1);
    expect(parts[0]!.removed_symbols.length).toBe(1);
  });

  it("splits across multiple partitions when over target", () => {
    // 5 total symbols, target 2 per partition → expect at least 2 partitions
    const parts = partitionContext(ctx, { target_symbols_per_partition: 2 });
    expect(parts.length).toBeGreaterThanOrEqual(2);
    verifyPartitionInvariants(ctx, parts);
  });

  it("preserves path locality (same-path symbols stay together when possible)", () => {
    const parts = partitionContext(ctx, { target_symbols_per_partition: 2 });
    // Find which partition contains src/auth/token.py symbols
    const authPartitions = parts.filter((p) =>
      [...p.added_symbols, ...p.modified_symbols, ...p.removed_symbols].some(
        (s) => s.path === "src/auth/token.py",
      ),
    );
    // The two auth symbols (verify, refresh) should be in ONE partition
    // because they share a path; greedy packing keeps them together.
    expect(authPartitions.length).toBe(1);
  });

  it("includes imports in every partition (cross-cutting)", () => {
    const parts = partitionContext(ctx, { target_symbols_per_partition: 1 });
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) {
      expect(p.new_imports).toEqual(["jwt", "cryptography"]);
      expect(p.removed_imports).toEqual(["legacy_lib"]);
    }
  });

  it("drops raw_diff_compressed in all partitions", () => {
    const parts = partitionContext(ctx, { target_symbols_per_partition: 1 });
    for (const p of parts) {
      expect(p.raw_diff_compressed).toBeNull();
    }
  });

  it("attaches signature_changes to the partition containing their symbol", () => {
    const parts = partitionContext(ctx, { target_symbols_per_partition: 2 });
    let found = false;
    for (const p of parts) {
      const hasSym = [...p.added_symbols, ...p.modified_symbols].some(
        (s) => s.canonical_id === "sym:auth.verify",
      );
      if (hasSym) {
        // The signature_change for sym:auth.verify should be in this partition
        expect(p.signature_changes.length).toBeGreaterThanOrEqual(1);
        expect(p.signature_changes[0]!.canonical_id).toBe("sym:auth.verify");
        found = true;
      }
    }
    expect(found).toBe(true);
  });

  it("attaches edges to the partition containing their endpoints", () => {
    const parts = partitionContext(ctx, { target_symbols_per_partition: 2 });
    // inbound_caller for sym:auth.verify should follow that symbol's partition
    let found = false;
    for (const p of parts) {
      const hasSym = [...p.added_symbols, ...p.modified_symbols].some(
        (s) => s.canonical_id === "sym:auth.verify",
      );
      if (hasSym) {
        expect(p.inbound_callers.length).toBeGreaterThanOrEqual(1);
        expect(p.inbound_callers[0]!.to_canonical_id).toBe("sym:auth.verify");
        found = true;
      }
    }
    expect(found).toBe(true);
  });

  it("returns zero partitions for an empty context", () => {
    const empty: CommitContext = {
      sha: "abc1234",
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
    const parts = partitionContext(empty, { target_symbols_per_partition: 10 });
    expect(parts.length).toBe(0);
  });

  it("rejects target <= 0", () => {
    expect(() => partitionContext(ctx, { target_symbols_per_partition: 0 })).toThrow();
    expect(() => partitionContext(ctx, { target_symbols_per_partition: -1 })).toThrow();
  });

  it("preserves sha across all partitions", () => {
    const parts = partitionContext(ctx, { target_symbols_per_partition: 1 });
    for (const p of parts) {
      expect(p.sha).toBe(ctx.sha);
    }
  });
});

describe("verifyPartitionInvariants", () => {
  const ctx: CommitContext = {
    sha: "abc1234",
    added_symbols: [makeSym("sym:a", "f.py"), makeSym("sym:b", "f.py")],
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

  it("passes for valid partitioning", () => {
    const parts = partitionContext(ctx, { target_symbols_per_partition: 100 });
    expect(() => verifyPartitionInvariants(ctx, parts)).not.toThrow();
  });

  it("fails when a symbol appears twice", () => {
    const parts = partitionContext(ctx, { target_symbols_per_partition: 100 });
    // Duplicate the first partition
    const broken = [parts[0]!, parts[0]!];
    expect(() => verifyPartitionInvariants(ctx, broken)).toThrow(/appears in 2 partitions/);
  });

  it("fails when a partition has an unknown symbol", () => {
    const parts = partitionContext(ctx, { target_symbols_per_partition: 100 });
    const broken: CommitContext[] = [
      { ...parts[0]!, added_symbols: [...parts[0]!.added_symbols, makeSym("sym:ghost", "f.py")] },
    ];
    expect(() => verifyPartitionInvariants(ctx, broken)).toThrow(/not in original context/);
  });
});
