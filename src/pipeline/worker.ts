/**
 * Pipeline worker.
 *
 * Phase 1: synchronous, single-commit. Sentinel → Curator → vault git commit.
 * Phase 1.5: + Trail regeneration after the Commit-note vault commit.
 * Phase 2: + GitNexus Reader (Stage 2) + 3 LLM agents in parallel (Stage 3) +
 *          enriched Commit note + Component notes via `curateFromPhase2Inputs`.
 *
 * Phase 2 stages run only when both an LLM client AND a GitNexus adapter are
 * supplied via `phase2`. Without them, the worker degrades cleanly to
 * Phase 1.5 behavior — useful for local development without API access and
 * for tests that don't need agents.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { Config } from "../config.js";
import { failureNotesAbs, memoizationDbPath, metadataDbPath } from "../config.js";
import { applyTruncationIfNeeded } from "../agents/budget.js";
import { mergeImpactReports, partitionContext } from "../agents/context-partition.js";
import { runVaultAuditor, renderAuditReport } from "../agents/auditor.js";
import { runChangeNarrator } from "../agents/change-narrator.js";
import type { Narrative } from "../agents/change-narrator-types.js";
import { runDecisionArchaeologist } from "../agents/decision-archaeologist.js";
import { runGitNexusReader } from "../agents/gitnexus-reader.js";
import type { GitNexusAdapter, CommitContext } from "../agents/gitnexus-types.js";
import { runImpactMapper } from "../agents/impact-mapper.js";
import type { ImpactReport } from "../agents/impact-mapper-types.js";
import type { AnthropicLikeClient } from "../agents/sdk-types.js";
import { LLMError } from "../agents/sdk-types.js";
import type { LLMCallTelemetry, TelemetrySink } from "../agents/runner.js";
import { fileTelemetrySink } from "../agents/telemetry-log.js";
import { commitVaultChanges } from "../vault/git-auto-commit.js";
import { childLogger } from "../logger.js";
import { MetadataIndex } from "../vault/metadata-index.js";
import { Curator } from "./curator.js";
import { SqliteMemoBackend } from "./memoization.js";
import type { CommitMeta, CurationResult } from "./messages.js";
import { CommitMetaSchema, CurationResultSchema } from "./messages.js";
import type { PipelineQueue } from "./queue.js";
import { collectCommitMeta } from "./sentinel.js";

export const STAGE_SENTINEL = "sentinel";
export const STAGE_GITNEXUS_READER = "gitnexus_reader";
export const STAGE_IMPACT_MAPPER = "impact_mapper";
export const STAGE_CHANGE_NARRATOR = "change_narrator";
export const STAGE_DECISION_ARCHAEOLOGIST = "decision_archaeologist";
export const STAGE_CURATOR = "curator";
export const STAGE_VAULT_COMMIT = "vault_commit";
export const STAGE_DASHBOARD = "dashboard";
export const STAGE_AUDITOR = "auditor";
export const STAGE_TRAIL = "trail";
export const STAGE_VAULT_COMMIT_TRAIL = "vault_commit_trail";

/** Optional Phase 2 dependencies. When supplied, worker runs LLM stages. */
export interface Phase2Deps {
  client: AnthropicLikeClient;
  gitNexusAdapter: GitNexusAdapter;
  configDir?: string;
  telemetry?: TelemetrySink;
}

export interface WorkerResult {
  sha: string;
  ok: boolean;
  stages: Record<string, string>;
  notes_written?: string[];
  vault_sha?: string;
  /** Phase 2 telemetry, when LLM agents ran. Used by `kp status` for cost rollups. */
  telemetry?: LLMCallTelemetry[];
}

export interface RunOptions {
  /** Ignore memoization and re-run every stage. */
  force?: boolean;
}

export class PipelineWorker {
  private readonly metadataIndex: MetadataIndex;
  private readonly memo: SqliteMemoBackend;
  private readonly curator: Curator;

  constructor(
    private readonly config: Config,
    private readonly phase2?: Phase2Deps,
  ) {
    this.metadataIndex = new MetadataIndex(metadataDbPath(config));
    this.memo = new SqliteMemoBackend(memoizationDbPath(config));
    this.curator = new Curator(config, this.metadataIndex);
  }

  /**
   * Run the pipeline for one commit.
   *
   * Sync entry point — runs Phase 1.5 stages only (no LLM agents).
   * Use `runForShaAsync` when Phase 2 deps are configured.
   */
  runForSha(sha: string, repoPath: string, options: RunOptions = {}): WorkerResult {
    const force = options.force ?? false;
    const result: WorkerResult = { sha, ok: false, stages: {} };

    // Stage 1: Sentinel.
    let meta: CommitMeta;
    if (!force && this.memo.isDone(sha, STAGE_SENTINEL)) {
      const cached = this.memo.get(sha, STAGE_SENTINEL);
      meta = CommitMetaSchema.parse(cached);
      result.stages[STAGE_SENTINEL] = "skipped (cached)";
    } else {
      try {
        meta = collectCommitMeta(sha, repoPath);
        this.memo.set(sha, STAGE_SENTINEL, meta);
        result.stages[STAGE_SENTINEL] = "ok";
      } catch (exc) {
        this.writeFailureNote(sha, STAGE_SENTINEL, exc);
        result.stages[STAGE_SENTINEL] = `failed: ${formatErr(exc)}`;
        return result;
      }
    }

    // Stage 4: Curator (Phase 1 skips Stages 2, 3a/b/c — those need LLMs).
    let curation: CurationResult;
    if (!force && this.memo.isDone(sha, STAGE_CURATOR)) {
      curation = CurationResultSchema.parse(this.memo.get(sha, STAGE_CURATOR));
      result.stages[STAGE_CURATOR] = "skipped (cached)";
    } else {
      try {
        curation = this.curator.curateFromCommitMeta(meta);
        if (curation.failures.length > 0) {
          throw new Error(`Curator returned failures: ${JSON.stringify(curation.failures)}`);
        }
        this.memo.set(sha, STAGE_CURATOR, curation);
        result.stages[STAGE_CURATOR] = "ok";
      } catch (exc) {
        this.writeFailureNote(sha, STAGE_CURATOR, exc);
        result.stages[STAGE_CURATOR] = `failed: ${formatErr(exc)}`;
        return result;
      }
    }

    // Stage 6: Vault git auto-commit (Commit note).
    if (!force && this.memo.isDone(sha, STAGE_VAULT_COMMIT)) {
      result.stages[STAGE_VAULT_COMMIT] = "skipped (cached)";
    } else {
      try {
        const vaultSha = commitVaultChanges(
          this.config.vault.path,
          sha,
          meta.message_subject,
          meta.timestamp_iso,
        );
        if (vaultSha !== null) {
          this.memo.set(sha, STAGE_VAULT_COMMIT, { vault_sha: vaultSha });
          result.vault_sha = vaultSha;
          result.stages[STAGE_VAULT_COMMIT] = "ok";
        } else {
          result.stages[STAGE_VAULT_COMMIT] = "no-changes";
        }
      } catch (exc) {
        // Vault commit failure does not roll back the notes.
        result.stages[STAGE_VAULT_COMMIT] = `failed: ${formatErr(exc)}`;
      }
    }

    // Stage 7: Trail regeneration. Per architecture decision #4A, vault-git
    // is a documented narrative layer; the Trail surface exposes it. Must
    // run AFTER the Commit-note vault commit so the new commit is visible
    // in `git log` when the Trail builder reads vault history.
    let trailCuration: CurationResult | null = null;
    if (!force && this.memo.isDone(sha, STAGE_TRAIL)) {
      trailCuration = CurationResultSchema.parse(this.memo.get(sha, STAGE_TRAIL));
      result.stages[STAGE_TRAIL] = "skipped (cached)";
    } else {
      try {
        trailCuration = this.curator.curateTrail(meta);
        if (trailCuration.failures.length > 0) {
          throw new Error(`Trail curator returned failures: ${JSON.stringify(trailCuration.failures)}`);
        }
        this.memo.set(sha, STAGE_TRAIL, trailCuration);
        result.stages[STAGE_TRAIL] = "ok";
      } catch (exc) {
        // Trail failure is non-fatal — the Commit note is already in.
        // Surface as a stage failure but don't block.
        result.stages[STAGE_TRAIL] = `failed: ${formatErr(exc)}`;
      }
    }

    // Stage 8: Vault git auto-commit (Trail update). Separate commit so the
    // first commit's SHA is stable (the Trail builder references it; if we
    // amended, we'd churn the SHA the Trail just embedded).
    if (trailCuration !== null && trailCuration.notes_written.length > 0) {
      if (!force && this.memo.isDone(sha, STAGE_VAULT_COMMIT_TRAIL)) {
        result.stages[STAGE_VAULT_COMMIT_TRAIL] = "skipped (cached)";
      } else {
        try {
          const trailSubject = `trail update for ${meta.message_subject}`;
          const trailVaultSha = commitVaultChanges(
            this.config.vault.path,
            sha,
            trailSubject,
            meta.timestamp_iso,
          );
          if (trailVaultSha !== null) {
            this.memo.set(sha, STAGE_VAULT_COMMIT_TRAIL, { vault_sha: trailVaultSha });
            result.stages[STAGE_VAULT_COMMIT_TRAIL] = "ok";
          } else {
            result.stages[STAGE_VAULT_COMMIT_TRAIL] = "no-changes";
          }
        } catch (exc) {
          result.stages[STAGE_VAULT_COMMIT_TRAIL] = `failed: ${formatErr(exc)}`;
        }
      }
    } else {
      result.stages[STAGE_VAULT_COMMIT_TRAIL] = "skipped (no trail changes)";
    }

    result.ok = true;
    result.notes_written = curation.notes_written.map((n) => n.path);
    if (trailCuration !== null) {
      result.notes_written = result.notes_written.concat(
        trailCuration.notes_written.map((n) => n.path),
      );
    }
    return result;
  }

  /** Process every queued entry, oldest first, until empty or maxIterations. */
  async drainQueue(queue: PipelineQueue, maxIterations = 100): Promise<WorkerResult[]> {
    const results: WorkerResult[] = [];
    for (let i = 0; i < maxIterations; i++) {
      const entry = await queue.pop();
      if (entry === null) break;
      // Async path if Phase 2 deps present; otherwise sync.
      if (this.phase2) {
        results.push(await this.runForShaAsync(entry.sha, entry.repo_path));
      } else {
        results.push(this.runForSha(entry.sha, entry.repo_path));
      }
    }
    return results;
  }

  /**
   * Run the pipeline asynchronously for one commit, including Phase 2 LLM stages.
   *
   * Pipeline order (per locked decisions):
   *   1. Sentinel (sync)
   *   2. GitNexus Reader: blocking wait for index-ready
   *   3. Three LLM agents in parallel via Promise.allSettled (decision #16A):
   *      - Impact Mapper (Sonnet)
   *      - Change Narrator (Sonnet)
   *      - Decision Archaeologist (Haiku detect → Sonnet draft)
   *      Each agent is independently memoized; failed ones don't waste
   *      successful ones' work.
   *   4. Curator (Phase 2 entry): writes enriched Commit + Component notes.
   *   5. Vault git commit (deterministic timestamps)
   *   6. Trail regeneration
   *   7. Vault git commit (Trail update)
   *
   * On Phase 2 stage failures, we degrade rather than abort: if the agents
   * failed but we still have CommitMeta, we fall through to Phase 1.5
   * behavior so the Commit note still lands. This keeps "documented = stable"
   * while making LLM transient failures non-fatal for the basic note.
   */
  async runForShaAsync(
    sha: string,
    repoPath: string,
    options: RunOptions = {},
  ): Promise<WorkerResult> {
    const force = options.force ?? false;
    const result: WorkerResult = { sha, ok: false, stages: {}, telemetry: [] };
    const log = childLogger({ sha: sha.slice(0, 7), mode: "phase2" });
    log.info({ force, repoPath }, "pipeline started");

    if (!this.phase2) {
      // No Phase 2 deps — defer to sync path.
      log.warn("Phase 2 deps not provided; falling back to sync path");
      return this.runForSha(sha, repoPath, options);
    }

    // Stage 1: Sentinel (same as Phase 1.5).
    let meta: CommitMeta;
    if (!force && this.memo.isDone(sha, STAGE_SENTINEL)) {
      meta = CommitMetaSchema.parse(this.memo.get(sha, STAGE_SENTINEL));
      result.stages[STAGE_SENTINEL] = "skipped (cached)";
    } else {
      try {
        meta = collectCommitMeta(sha, repoPath);
        this.memo.set(sha, STAGE_SENTINEL, meta);
        result.stages[STAGE_SENTINEL] = "ok";
      } catch (exc) {
        this.writeFailureNote(sha, STAGE_SENTINEL, exc);
        result.stages[STAGE_SENTINEL] = `failed: ${formatErr(exc)}`;
        return result;
      }
    }

    // Stage 2: GitNexus Reader — blocking dependency from Phase 2.
    let context: CommitContext | null = null;
    if (!force && this.memo.isDone(sha, STAGE_GITNEXUS_READER)) {
      context = this.memo.get(sha, STAGE_GITNEXUS_READER) as CommitContext;
      result.stages[STAGE_GITNEXUS_READER] = "skipped (cached)";
    } else {
      try {
        context = await runGitNexusReader(sha, {
          config: this.config,
          adapter: this.phase2.gitNexusAdapter,
        });
        this.memo.set(sha, STAGE_GITNEXUS_READER, context);
        result.stages[STAGE_GITNEXUS_READER] = "ok";
      } catch (exc) {
        // Per locked decision: GitNexus is a blocking dependency; on timeout,
        // fail-loud and dead-letter on second attempt. We surface the failure
        // and continue with Phase 1.5 fallback.
        this.writeFailureNote(sha, STAGE_GITNEXUS_READER, exc);
        result.stages[STAGE_GITNEXUS_READER] = `failed: ${formatErr(exc)}`;
        // Fall through: try Phase 1.5 path so at least the Commit note lands.
        return this.fallbackToPhase1_5(meta, result);
      }
    }

    // Stage 2.5: Pre-flight token budget check (decision #15A).
    // Phase 2 strategy: drop raw_diff_compressed if context exceeds the
    // smallest agent's budget (the Impact Mapper, since it carries the most
    // structured payload). Phase 3 will replace this with full
    // summarize-then-hunk and per-component partitioning.
    const impactBudget = this.config.budgets.impact_mapper_tokens;
    const truncationResult = applyTruncationIfNeeded(context!, impactBudget);
    if (truncationResult.truncated) {
      context = truncationResult.context;
      result.stages["truncation"] = `applied: ${truncationResult.truncation_reason}`;
    } else {
      result.stages["truncation"] = "none";
    }

    // Stage 3: Three LLM agents in parallel (decision #16A).
    const phase2 = this.phase2;
    // Persist telemetry to disk so `kp status` can roll it up. Caller-supplied
    // sink runs in addition (chained) when present.
    const fileSink = fileTelemetrySink(this.config, sha);
    const captureTelemetry: TelemetrySink = (entry) => {
      result.telemetry?.push(entry);
      fileSink(entry);
      phase2.telemetry?.(entry);
    };
    const agentDeps = {
      config: this.config,
      configDir: this.phase2.configDir,
      client: this.phase2.client,
      telemetry: captureTelemetry,
    };

    // Build inputs for each agent. Existing components for Impact Mapper.
    const existingComponentSlugs = this.metadataIndex
      .listNotesByType("component", this.config.project.name)
      .map((row) => {
        const m = /\/Architecture\/Components\/([^/]+)\.md$/.exec(row.path);
        return m ? m[1]! : "";
      })
      .filter((s) => s.length > 0);

    // Recent prior commit subjects for Change Narrator.
    const recentPriorSubjects = this.metadataIndex
      .listNotesByType("commit", this.config.project.name, 5)
      .map((row) => row.path)
      // Index doesn't store subjects directly; passing paths is good enough
      // as a continuity hint. Phase 2.5 can add subject capture to the index.
      .slice(0, 5);

    // Existing decision slugs for Decision Archaeologist draft pass.
    const existingDecisionSlugs = this.metadataIndex
      .listNotesByType("decision", this.config.project.name)
      .map((row) => {
        const m = /\/Decisions\/([^/]+)\.md$/.exec(row.path);
        return m ? m[1]! : "";
      })
      .filter((s) => s.length > 0);

    // Run all three concurrently, collecting telemetry per agent.
    // Track which agents were memoized so we can report "skipped" status.
    const memoizedImpact = !force && this.memo.isDone(sha, STAGE_IMPACT_MAPPER);
    const memoizedNarrator = !force && this.memo.isDone(sha, STAGE_CHANGE_NARRATOR);
    const memoizedDecision = !force && this.memo.isDone(sha, STAGE_DECISION_ARCHAEOLOGIST);

    const [impactRes, narrativeRes, decisionRes] = await Promise.allSettled([
      this.runImpactStage(sha, force, context!, meta, existingComponentSlugs, agentDeps),
      this.runNarratorStage(sha, force, context!, meta, recentPriorSubjects, agentDeps),
      this.runDecisionStage(sha, force, context!, meta, existingDecisionSlugs, agentDeps),
    ]);

    let impact: ImpactReport | null = null;
    if (impactRes.status === "fulfilled") {
      impact = impactRes.value;
      result.stages[STAGE_IMPACT_MAPPER] = memoizedImpact ? "skipped (cached)" : "ok";
    } else {
      result.stages[STAGE_IMPACT_MAPPER] = `failed: ${formatErr(impactRes.reason)}`;
    }

    let narrative: Narrative | null = null;
    if (narrativeRes.status === "fulfilled") {
      narrative = narrativeRes.value;
      result.stages[STAGE_CHANGE_NARRATOR] = memoizedNarrator ? "skipped (cached)" : "ok";
    } else {
      result.stages[STAGE_CHANGE_NARRATOR] = `failed: ${formatErr(narrativeRes.reason)}`;
    }

    if (decisionRes.status === "fulfilled") {
      const draftMsg = decisionRes.value.draft !== null ? "ok (decision drafted)" : "ok (no decision)";
      result.stages[STAGE_DECISION_ARCHAEOLOGIST] = memoizedDecision ? "skipped (cached)" : draftMsg;
    } else {
      result.stages[STAGE_DECISION_ARCHAEOLOGIST] = `failed: ${formatErr(decisionRes.reason)}`;
    }

    // If Impact Mapper failed, we cannot run the Phase 2 Curator path
    // (it needs the impact report). Fall back to Phase 1.5 for this commit.
    if (impact === null) {
      return this.fallbackToPhase1_5(meta, result);
    }

    // Extract Decision draft + confidence from the resolved decision result.
    let decisionDraft: import("../agents/decision-archaeologist-types.js").DecisionDraft | null = null;
    let decisionConfidence = 0;
    if (decisionRes.status === "fulfilled") {
      decisionDraft = decisionRes.value.draft as
        | import("../agents/decision-archaeologist-types.js").DecisionDraft
        | null;
      // The detect output has confidence but we lose it through the wrapper;
      // 1.0 is fine for now since we only have a draft when detect.confidence
      // already passed the threshold.
      decisionConfidence = 1.0;
    }

    // Stage 4: Curator (Phase 3 entry — enriched Commit + Component + Decision + Risk + Dependency).
    let curation: CurationResult;
    if (!force && this.memo.isDone(sha, STAGE_CURATOR)) {
      curation = CurationResultSchema.parse(this.memo.get(sha, STAGE_CURATOR));
      result.stages[STAGE_CURATOR] = "skipped (cached)";
    } else {
      try {
        curation = this.curator.curateFromPhase2Inputs({
          meta,
          impact,
          narrative,
          decision: decisionDraft,
          decision_confidence: decisionConfidence,
          context,
          truncated: truncationResult.truncated,
          truncation_reason: truncationResult.truncation_reason,
        });
        if (curation.failures.length > 0) {
          throw new Error(`Curator returned failures: ${JSON.stringify(curation.failures)}`);
        }
        this.memo.set(sha, STAGE_CURATOR, curation);
        result.stages[STAGE_CURATOR] = "ok";
      } catch (exc) {
        this.writeFailureNote(sha, STAGE_CURATOR, exc);
        result.stages[STAGE_CURATOR] = `failed: ${formatErr(exc)}`;
        return result;
      }
    }

    // Stage 4.5: Dashboard regeneration (Phase 5).
    // Pure derived state; runs after Curator success so all the data is in
    // the metadata index. Lives at <vault>/04 Dashboards/<P>-state.md.
    let dashboardCuration: CurationResult | null = null;
    if (!force && this.memo.isDone(sha, STAGE_DASHBOARD)) {
      result.stages[STAGE_DASHBOARD] = "skipped (cached)";
    } else {
      try {
        dashboardCuration = this.curator.curateDashboard(meta);
        if (dashboardCuration.failures.length > 0) {
          throw new Error(`Dashboard curator returned failures: ${JSON.stringify(dashboardCuration.failures)}`);
        }
        this.memo.set(sha, STAGE_DASHBOARD, dashboardCuration);
        result.stages[STAGE_DASHBOARD] = "ok";
      } catch (exc) {
        // Dashboard failure is non-fatal — log and continue.
        result.stages[STAGE_DASHBOARD] = `failed: ${formatErr(exc)}`;
      }
    }

    // Stage 4.75: Vault Auditor (every N commits per config).
    // Notify-only — never modifies the vault. Writes a report to
    // 00 Inbox/Audit Reports/. Runs every `auditor_every_n_commits` commits
    // by counting Commit notes in the index.
    const auditorN = this.config.pipeline.auditor_every_n_commits;
    const allCommitNotes = this.metadataIndex.listNotesByType("commit", this.config.project.name);
    const shouldAudit = auditorN > 0 && allCommitNotes.length > 0 && allCommitNotes.length % auditorN === 0;
    if (shouldAudit) {
      if (!force && this.memo.isDone(sha, STAGE_AUDITOR)) {
        result.stages[STAGE_AUDITOR] = "skipped (cached)";
      } else {
        try {
          const report = runVaultAuditor({
            config: this.config,
            metadataIndex: this.metadataIndex,
            triggeringSha: sha,
          });
          this.writeAuditReport(report);
          this.memo.set(sha, STAGE_AUDITOR, { findings_count: report.findings.length });
          result.stages[STAGE_AUDITOR] = `ok (${report.findings.length} findings)`;
        } catch (exc) {
          result.stages[STAGE_AUDITOR] = `failed: ${formatErr(exc)}`;
        }
      }
    } else {
      result.stages[STAGE_AUDITOR] = `skipped (every ${auditorN} commits; current: ${allCommitNotes.length})`;
    }

    // Stages 5-7: vault commit + Trail regeneration + second vault commit.
    // (Same as Phase 1.5; we share the helper.)
    const tail = this.runVaultCommitAndTrail(sha, force, meta);
    Object.assign(result.stages, tail.stages);
    if (tail.vaultSha) result.vault_sha = tail.vaultSha;

    result.ok = true;
    result.notes_written = curation.notes_written.map((n) => n.path);
    if (dashboardCuration) {
      result.notes_written = result.notes_written.concat(
        dashboardCuration.notes_written.map((n) => n.path),
      );
    }
    if (tail.trailNotes) {
      result.notes_written = result.notes_written.concat(tail.trailNotes);
    }
    log.info(
      {
        stages: result.stages,
        notes_count: result.notes_written?.length,
        cost_usd: result.telemetry?.reduce((s, t) => s + t.cost_usd_estimate, 0).toFixed(4),
      },
      "pipeline finished",
    );
    return result;
  }

  // ---------- Phase 2 stage helpers ----------

  private async runImpactStage(
    sha: string,
    force: boolean,
    context: CommitContext,
    meta: CommitMeta,
    existingComponentSlugs: string[],
    deps: { config: Config; configDir?: string; client: AnthropicLikeClient; telemetry: TelemetrySink },
  ): Promise<ImpactReport> {
    if (!force && this.memo.isDone(sha, STAGE_IMPACT_MAPPER)) {
      return this.memo.get(sha, STAGE_IMPACT_MAPPER) as ImpactReport;
    }

    // Summarize-then-hunk: if the context has more symbols than the configured
    // per-partition target, partition and run Mapper N times, then merge.
    // The truncation pre-flight already ran upstream — at this point context
    // is either small enough to fit, or has had `raw_diff_compressed` dropped.
    // Partitioning kicks in when the *structured* payload alone is large.
    const totalSymbols =
      context.added_symbols.length +
      context.modified_symbols.length +
      context.removed_symbols.length;
    const partitionTarget = this.config.budgets.impact_mapper_partition_target ?? 50;

    if (totalSymbols > partitionTarget) {
      const partitions = partitionContext(context, {
        target_symbols_per_partition: partitionTarget,
      });
      const reports: ImpactReport[] = [];
      for (const partition of partitions) {
        const result = await runImpactMapper(
          { context: partition, existing_component_slugs: existingComponentSlugs, meta },
          deps,
        );
        reports.push(result.output);
      }
      const merged = mergeImpactReports(reports);
      if (merged === null) {
        // Empty partitions — fall back to single call with original context.
        const fallback = await runImpactMapper(
          { context, existing_component_slugs: existingComponentSlugs, meta },
          deps,
        );
        this.memo.set(sha, STAGE_IMPACT_MAPPER, fallback.output);
        return fallback.output;
      }
      this.memo.set(sha, STAGE_IMPACT_MAPPER, merged);
      return merged;
    }

    // Standard single-call path.
    const result = await runImpactMapper(
      { context, existing_component_slugs: existingComponentSlugs, meta },
      deps,
    );
    this.memo.set(sha, STAGE_IMPACT_MAPPER, result.output);
    return result.output;
  }

  private async runNarratorStage(
    sha: string,
    force: boolean,
    context: CommitContext,
    meta: CommitMeta,
    recentPriorSubjects: string[],
    deps: { config: Config; configDir?: string; client: AnthropicLikeClient; telemetry: TelemetrySink },
  ): Promise<Narrative> {
    if (!force && this.memo.isDone(sha, STAGE_CHANGE_NARRATOR)) {
      return this.memo.get(sha, STAGE_CHANGE_NARRATOR) as Narrative;
    }
    const result = await runChangeNarrator(
      { context, meta, recent_prior_subjects: recentPriorSubjects },
      deps,
    );
    this.memo.set(sha, STAGE_CHANGE_NARRATOR, result.output);
    return result.output;
  }

  private async runDecisionStage(
    sha: string,
    force: boolean,
    context: CommitContext,
    meta: CommitMeta,
    existingDecisionSlugs: string[],
    deps: { config: Config; configDir?: string; client: AnthropicLikeClient; telemetry: TelemetrySink },
  ): Promise<{ draft: ReturnType<typeof structuredClone> | null }> {
    // Decision Archaeologist is the two-pass agent. Memoize at the orchestrator
    // level (after both passes complete or detect rejected the commit).
    if (!force && this.memo.isDone(sha, STAGE_DECISION_ARCHAEOLOGIST)) {
      const cached = this.memo.get(sha, STAGE_DECISION_ARCHAEOLOGIST);
      return cached as { draft: ReturnType<typeof structuredClone> | null };
    }
    const result = await runDecisionArchaeologist(
      { context, meta },
      existingDecisionSlugs,
      deps,
    );
    const persistable = { draft: result.draft };
    this.memo.set(sha, STAGE_DECISION_ARCHAEOLOGIST, persistable);
    return persistable;
  }

  /**
   * When Phase 2 stages fail or are unavailable, fall back to Phase 1.5
   * behavior so the Commit note still lands. This preserves "documented =
   * stable" for the basic case while degrading LLM enrichment gracefully.
   */
  private fallbackToPhase1_5(meta: CommitMeta, result: WorkerResult): WorkerResult {
    try {
      const curation = this.curator.curateFromCommitMeta(meta);
      if (curation.failures.length > 0) {
        throw new Error(`Curator returned failures: ${JSON.stringify(curation.failures)}`);
      }
      this.memo.set(meta.sha, STAGE_CURATOR, curation);
      result.stages[STAGE_CURATOR] = "ok (phase 1.5 fallback)";
      const tail = this.runVaultCommitAndTrail(meta.sha, false, meta);
      Object.assign(result.stages, tail.stages);
      if (tail.vaultSha) result.vault_sha = tail.vaultSha;
      result.ok = true;
      result.notes_written = curation.notes_written.map((n) => n.path);
      if (tail.trailNotes) result.notes_written = result.notes_written.concat(tail.trailNotes);
    } catch (exc) {
      this.writeFailureNote(meta.sha, STAGE_CURATOR, exc);
      result.stages[STAGE_CURATOR] = `failed: ${formatErr(exc)}`;
    }
    return result;
  }

  /**
   * Stages 5-7 from the Phase 1.5 design — vault commit, Trail regen,
   * second vault commit. Extracted as a helper since both runForSha (sync)
   * and runForShaAsync (Phase 2) end with identical tail behavior.
   */
  private runVaultCommitAndTrail(
    sha: string,
    force: boolean,
    meta: CommitMeta,
  ): { stages: Record<string, string>; vaultSha?: string; trailNotes?: string[] } {
    const stages: Record<string, string> = {};
    let vaultSha: string | undefined;

    if (!force && this.memo.isDone(sha, STAGE_VAULT_COMMIT)) {
      stages[STAGE_VAULT_COMMIT] = "skipped (cached)";
    } else {
      try {
        const v = commitVaultChanges(this.config.vault.path, sha, meta.message_subject, meta.timestamp_iso);
        if (v !== null) {
          this.memo.set(sha, STAGE_VAULT_COMMIT, { vault_sha: v });
          vaultSha = v;
          stages[STAGE_VAULT_COMMIT] = "ok";
        } else {
          stages[STAGE_VAULT_COMMIT] = "no-changes";
        }
      } catch (exc) {
        stages[STAGE_VAULT_COMMIT] = `failed: ${formatErr(exc)}`;
      }
    }

    let trailCuration: CurationResult | null = null;
    if (!force && this.memo.isDone(sha, STAGE_TRAIL)) {
      trailCuration = CurationResultSchema.parse(this.memo.get(sha, STAGE_TRAIL));
      stages[STAGE_TRAIL] = "skipped (cached)";
    } else {
      try {
        trailCuration = this.curator.curateTrail(meta);
        if (trailCuration.failures.length > 0) {
          throw new Error(`Trail curator returned failures: ${JSON.stringify(trailCuration.failures)}`);
        }
        this.memo.set(sha, STAGE_TRAIL, trailCuration);
        stages[STAGE_TRAIL] = "ok";
      } catch (exc) {
        stages[STAGE_TRAIL] = `failed: ${formatErr(exc)}`;
      }
    }

    if (trailCuration !== null && trailCuration.notes_written.length > 0) {
      if (!force && this.memo.isDone(sha, STAGE_VAULT_COMMIT_TRAIL)) {
        stages[STAGE_VAULT_COMMIT_TRAIL] = "skipped (cached)";
      } else {
        try {
          const subject = `trail update for ${meta.message_subject}`;
          const v = commitVaultChanges(this.config.vault.path, sha, subject, meta.timestamp_iso);
          if (v !== null) {
            this.memo.set(sha, STAGE_VAULT_COMMIT_TRAIL, { vault_sha: v });
            stages[STAGE_VAULT_COMMIT_TRAIL] = "ok";
          } else {
            stages[STAGE_VAULT_COMMIT_TRAIL] = "no-changes";
          }
        } catch (exc) {
          stages[STAGE_VAULT_COMMIT_TRAIL] = `failed: ${formatErr(exc)}`;
        }
      }
    } else {
      stages[STAGE_VAULT_COMMIT_TRAIL] = "skipped (no trail changes)";
    }

    return {
      stages,
      vaultSha,
      trailNotes: trailCuration?.notes_written.map((n) => n.path),
    };
  }

  // ---------- Failure handling ----------

  /**
   * Write an audit report to `00 Inbox/Audit Reports/<YYYY-MM-DD>-<sha7>.md`.
   * Notify-only; never modifies the rest of the vault.
   */
  private writeAuditReport(report: import("../agents/auditor.js").AuditReport): void {
    const targetDir = path.join(this.config.vault.path, "00 Inbox", "Audit Reports");
    mkdirSync(targetDir, { recursive: true });
    const date = new Date().toISOString().slice(0, 10);
    const sha7 = report.generated_for_sha.slice(0, 7);
    const filename = `${date}-${sha7}.md`;
    const body = renderAuditReport(report);
    writeFileSync(path.join(targetDir, filename), body, { encoding: "utf-8" });
  }

  private writeFailureNote(sha: string, stage: string, exc: unknown): void {
    const targetDir = failureNotesAbs(this.config);
    mkdirSync(targetDir, { recursive: true });
    const ts = new Date().toISOString();
    const errName = exc instanceof Error ? exc.name : "Unknown";
    const errMsg = exc instanceof Error ? exc.message : String(exc);

    const body = `---
kp_type: pipeline-failure
sha: ${sha}
stage: ${stage}
timestamp: ${ts}
---
# Pipeline failure: \`${sha.slice(0, 7)}\` at stage \`${stage}\`

**Time:** ${ts}

**Error:**

\`\`\`
${errName}: ${errMsg}
\`\`\`

To replay manually:

\`\`\`
kp replay ${sha}
\`\`\`
`;
    writeFileSync(path.join(targetDir, `${sha.slice(0, 7)}-${stage}.md`), body, {
      encoding: "utf-8",
    });
  }
}

function formatErr(exc: unknown): string {
  if (exc instanceof Error) return `${exc.name}: ${exc.message}`;
  return String(exc);
}
