/**
 * Configuration loader.
 *
 * Reads vault-pipeline.toml from the code-repo root and validates it
 * against Zod schemas. Fails fast on a missing or malformed file.
 *
 * Phase 1 fields are fully wired. Phase 2+ fields (agents, budgets, testing)
 * are validated for shape but not yet consumed by code.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import process from "node:process";

import { parse as parseToml } from "smol-toml";
import { z } from "zod";

/** Expand `~` and resolve to an absolute path. */
function expandPath(p: string): string {
  if (p.startsWith("~")) {
    return path.resolve(path.join(homedir(), p.slice(1)));
  }
  return path.resolve(p);
}

const ProjectSchema = z
  .object({
    name: z.string(),
    slug: z.string(),
  })
  .strict();

const VaultSchema = z
  .object({
    path: z.string().transform(expandPath),
    project_folder: z.string(),
    vault_repo_remote: z.string().default(""),
  })
  .strict();

const IndexingSchema = z
  .object({
    gitnexus_index_ready_timeout_seconds: z.number().int().default(30),
  })
  .strict();

const IdempotencySchema = z
  .object({
    memoization_backend: z.enum(["sqlite", "ruflo"]).default("sqlite"),
    memoization_ttl_days: z.number().int().default(365),
  })
  .strict();

const FailureSchema = z
  .object({
    staging_dir: z.string().transform(expandPath),
    failure_notes_path: z.string().default("00 Inbox/Pipeline Failures"),
  })
  .strict();

const PipelineSchema = z
  .object({
    queue_path: z.string().transform(expandPath),
    queue_max_depth: z.number().int().default(20),
    worker_timeout_seconds: z.number().int().default(300),
    auditor_every_n_commits: z.number().int().default(10),
    indexing: IndexingSchema.default({}),
    idempotency: IdempotencySchema.default({}),
    failure: FailureSchema,
  })
  .strict();

const BudgetsSchema = z
  .object({
    sentinel_tokens: z.number().int().default(10000),
    gitnexus_reader_tokens: z.number().int().default(8000),
    impact_mapper_tokens: z.number().int().default(12000),
    change_narrator_tokens: z.number().int().default(30000),
    decision_archaeologist_tokens: z.number().int().default(15000),
    overflow_strategy: z.enum(["summarize-then-hunk", "hard-reject"]).default("summarize-then-hunk"),
    /** Summarize-then-hunk threshold: if Impact Mapper input has more than
     * this many symbols (added + modified + removed), partition into chunks
     * of this size, run Mapper once per chunk, and merge outputs. */
    impact_mapper_partition_target: z.number().int().default(50),
  })
  .strict();

/** Specific agents may add fields; we accept any extra keys here so user
 * configs can carry agent-specific overrides we haven't typed yet. */
const AgentSchema = z
  .object({
    model: z.string(),
    prompt: z.string(),
    /** Phase 2+: optional per-agent token budget override. Falls back to budgets.<agent>_tokens. */
    max_tokens: z.number().int().optional(),
    /** Phase 2+: optional retry overrides per agent. */
    max_retries: z.number().int().min(0).max(10).default(3),
    /** Phase 2+: temperature for the agent. Default low for consistency. */
    temperature: z.number().min(0).max(1).default(0),
    /** Decision Archaeologist only: minimum confidence (0..1) before promoting
     *  a draft into Decisions/. Below threshold, the agent reports "no decision found." */
    draft_confidence_threshold: z.number().min(0).max(1).optional(),
  })
  .passthrough();

const AgentsSchema = z
  .object({
    sentinel: AgentSchema.optional(),
    gitnexus_reader: AgentSchema.optional(),
    impact_mapper: AgentSchema.optional(),
    change_narrator: AgentSchema.optional(),
    decision_archaeologist: AgentSchema.optional(),
    curator: AgentSchema.optional(),
    graph_linker: AgentSchema.optional(),
    vault_auditor: AgentSchema.optional(),
  })
  .passthrough();

/** GitNexus integration settings (decision: blocking dependency from Phase 2). */
const GitNexusSchema = z
  .object({
    /** Endpoint or path used by the Reader. Adapter-specific; the default is a
     *  stub that the test suite uses when no real GitNexus is wired up. */
    endpoint: z.string().default("stub"),
    /** Hard timeout waiting for index-ready signal for the current SHA. */
    index_ready_timeout_seconds: z.number().int().default(30),
    /** Number of times Reader will retry the wait before dead-lettering. */
    max_wait_retries: z.number().int().default(2),
  })
  .strict();

const TestingSchema = z
  .object({
    fixtures_path: z.string().default("tests/fixtures"),
    eval_cron: z.string().default("0 2 * * *"),
    eval_grader_model: z.string().default("claude-sonnet-4-6"),
  })
  .strict();

export const ConfigSchema = z
  .object({
    project: ProjectSchema,
    vault: VaultSchema,
    pipeline: PipelineSchema,
    gitnexus: GitNexusSchema.default({}),
    budgets: BudgetsSchema.default({}),
    agents: AgentsSchema.default({}),
    testing: TestingSchema.default({}),
  })
  .strict();

export type Config = z.infer<typeof ConfigSchema>;

/** Computed paths. Kept as plain functions rather than getters so the
 * `Config` type is still a plain Zod-derived object. */
export const projectPath = (c: Config): string =>
  path.join(c.vault.path, c.vault.project_folder);

export const failureNotesAbs = (c: Config): string =>
  path.join(c.vault.path, c.pipeline.failure.failure_notes_path);

export const metadataDbPath = (c: Config): string =>
  path.join(c.vault.path, ".kp", "metadata.sqlite");

export const memoizationDbPath = (c: Config): string =>
  path.join(c.vault.path, ".kp", "memoization.sqlite");

/**
 * Load and validate the config file.
 *
 * @throws if path doesn't exist or the file fails Zod validation.
 */
export function loadConfig(filepath: string): Config {
  if (!existsSync(filepath)) {
    throw new Error(`Config file not found: ${filepath}`);
  }
  const text = readFileSync(filepath, "utf-8");
  const raw = parseToml(text);
  return ConfigSchema.parse(raw);
}

/** Walk up from `start` (or cwd) looking for vault-pipeline.toml. */
export function findConfig(start?: string): string {
  let cur = path.resolve(start ?? process.cwd());
  // Loop until we hit the filesystem root.
  while (true) {
    const candidate = path.join(cur, "vault-pipeline.toml");
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  throw new Error(
    "vault-pipeline.toml not found in current dir or any parent. Run `kp init` to create one.",
  );
}
