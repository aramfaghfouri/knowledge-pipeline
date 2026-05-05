/**
 * GitNexus Reader tests — adapter integration with the timeout policy.
 */

import { rmSync } from "node:fs";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Config } from "../src/config.js";
import { runGitNexusReader } from "../src/agents/gitnexus-reader.js";
import { GitNexusStub } from "../src/agents/gitnexus-stub.js";
import type { CommitContext } from "../src/agents/gitnexus-types.js";
import { makeCodeRepo, makeConfig, makeTmpDir, makeVaultRepo } from "./helpers.js";

let parent: string;
let config: Config;

beforeEach(() => {
  parent = makeTmpDir("kp-gnr-");
  const code = makeCodeRepo(parent);
  const vault = makeVaultRepo(parent);
  config = makeConfig(parent, code, vault);
  // Test-tight timeout so timeout assertions are fast.
  (config.gitnexus as { index_ready_timeout_seconds: number }).index_ready_timeout_seconds = 1;
});

afterEach(() => {
  rmSync(parent, { recursive: true, force: true });
});

const sampleContext = (sha: string): CommitContext => ({
  sha,
  added_symbols: [],
  modified_symbols: [
    {
      canonical_id: "sym:auth.verify",
      name: "verify",
      kind: "function",
      path: "src/auth.py",
      language: "python",
    },
  ],
  removed_symbols: [],
  renames: [],
  signature_changes: [],
  inbound_callers: [],
  outbound_callees: [],
  new_imports: [],
  removed_imports: [],
  raw_diff_compressed: null,
});

describe("GitNexus Reader", () => {
  it("waits for index-ready and returns the CommitContext", async () => {
    const adapter = new GitNexusStub().registerReady("abc123", sampleContext("abc123"));
    const ctx = await runGitNexusReader("abc123", { config, adapter });
    expect(ctx.sha).toBe("abc123");
    expect(ctx.modified_symbols[0]?.name).toBe("verify");
  });

  it("propagates timeout errors with TimeoutError name", async () => {
    const adapter = new GitNexusStub().registerTimeout("abc123");
    await expect(runGitNexusReader("abc123", { config, adapter })).rejects.toMatchObject({
      name: "TimeoutError",
    });
  });

  it("propagates adapter errors", async () => {
    const adapter = new GitNexusStub().registerError("abc123");
    await expect(runGitNexusReader("abc123", { config, adapter })).rejects.toThrow(
      /registered error/,
    );
  });
});
