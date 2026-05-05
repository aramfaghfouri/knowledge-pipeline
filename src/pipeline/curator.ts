/**
 * Stage 4: Curator.
 *
 * The single writer to the vault (decision #1A). Uses the stage-and-promote
 * transactional pattern (decision #7A): all writes go to a per-SHA staging
 * directory; on full success, atomic-renames into the vault and updates
 * the metadata index in the same critical section.
 *
 * Per architecture decision #2A, per-note-type construction lives in pure
 * functions under `src/pipeline/builders/`. Curator stays focused on
 * staging + atomic promote + index update.
 *
 * Phase 1: produces only Commit notes from CommitMeta. Phase 1.5 adds the
 * Trail surface (vault-git derived narrative). Phases 2 and 3 extend by
 * passing additional inputs to additional curate* entry points.
 */

import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { Config } from "../config.js";
import { metadataDbPath } from "../config.js";
import type { AnyNote, CommitNote, ComponentNote, TrailNote } from "../models/index.js";
import { relativePathFor } from "../models/index.js";
import { render } from "../renderers/markdown.js";
import { MetadataIndex } from "../vault/metadata-index.js";
import { buildCommitNote } from "./builders/commit.js";
import {
  buildComponentNotes,
  buildEnrichedCommitNote,
  type ExistingComponent,
} from "./builders/component.js";
import { buildDashboardNote } from "./builders/dashboard.js";
import { buildDecisionNote, type BuiltDecision } from "./builders/decision.js";
import { buildDependencyNotes, type ExistingDependency } from "./builders/dependency.js";
import { buildRiskNotes } from "./builders/risk.js";
import { buildTrailNote } from "./builders/trail.js";
import type { CommitMeta, CurationResult, NoteWriteEntry } from "./messages.js";
import type { ImpactReport } from "../agents/impact-mapper-types.js";
import type { Narrative } from "../agents/change-narrator-types.js";
import type { DecisionDraft } from "../agents/decision-archaeologist-types.js";
import type { CommitContext } from "../agents/gitnexus-types.js";

interface StagedNote {
  /** Where the note is currently sitting under the staging dir. */
  stagedAbs: string;
  /** Absolute destination path in the vault. */
  destAbs: string;
  /** Vault-root-relative path (the metadata index key). */
  vaultRel: string;
  kpType: string;
  kpSchemaVersion: number;
  project: string;
  created: string;
  updated: string;
  tags: string[];
  outboundLinks: string[];
}

export class Curator {
  private readonly metadataIndex: MetadataIndex;

  constructor(private readonly config: Config, metadataIndex?: MetadataIndex) {
    this.metadataIndex = metadataIndex ?? new MetadataIndex(metadataDbPath(config));
  }

  /**
   * Phase-1 entry point: produce notes derivable from CommitMeta alone.
   *
   * For idempotency (decision #6A), the note's `created`/`updated`
   * timestamps are derived from the commit's authored date, not from
   * wall-clock time. Force-replay of the same SHA produces byte-identical
   * output.
   */
  curateFromCommitMeta(meta: CommitMeta): CurationResult {
    const staged: StagedNote[] = [];
    const commitNote = buildCommitNote({ meta, projectName: this.config.project.name });
    staged.push(this.stageProjectNote(commitNote, meta.sha));
    return this.promote(staged, meta.sha);
  }

  /**
   * Phase-1.5 entry point: regenerate the Trail.md for this project.
   *
   * Reads the vault's git history (which must already include the just-
   * promoted Commit note's vault-commit) and produces a derived narrative
   * surface at `01 Projects/<P>/Trail.md`.
   *
   * Called by the worker AFTER `curateFromCommitMeta` and the first
   * `commitVaultChanges` succeed. Produces its own staging + promote pass
   * which the worker will follow with a second vault-git commit.
   */
  curateTrail(meta: CommitMeta): CurationResult {
    const staged: StagedNote[] = [];
    const trailNote = buildTrailNote({
      vaultRoot: this.config.vault.path,
      projectFolder: this.config.vault.project_folder,
      projectName: this.config.project.name,
      triggeringCodeSha: meta.sha,
      triggeringTimestampIso: meta.timestamp_iso,
    });
    staged.push(this.stageProjectNote(trailNote, meta.sha));
    return this.promote(staged, meta.sha);
  }

  /**
   * Phase-2 entry point: write the enriched Commit note + Component notes
   * for this commit, given the Phase 2 agent outputs.
   *
   * Replaces the Phase-1 Commit note that `curateFromCommitMeta` would have
   * produced — same path, richer fields. The Component notes are written
   * to `Architecture/Components/`.
   *
   * The Trail and Decision notes are handled by their own entry points
   * (`curateTrail`, `curateDecision`) so each phase's output is written by
   * its own promote-batch — this keeps failures localized.
   */
  curateFromPhase2Inputs(args: {
    meta: CommitMeta;
    impact: ImpactReport;
    narrative: Narrative | null;
    /** Phase 3: Decision Archaeologist's draft (only present when detect-pass said yes). */
    decision: DecisionDraft | null;
    /** Phase 3: confidence from the detect pass (used as DecisionNote.confidence). */
    decision_confidence?: number;
    /** Phase 3: GitNexus context — needed for Dependency builder. */
    context?: CommitContext | null;
    truncated?: boolean;
    truncation_reason?: string | null;
  }): CurationResult {
    const staged: StagedNote[] = [];

    // Look up existing components for slug-resolution continuity.
    const existing = this.loadExistingComponents();

    // Build component notes (create + update).
    const componentBuilds = buildComponentNotes({
      meta: args.meta,
      projectName: this.config.project.name,
      affected: args.impact.affected_components,
      existing,
    });
    for (const cb of componentBuilds) {
      staged.push(this.stageProjectNote(cb.note, args.meta.sha));
    }
    const builtComponentSlugs = componentBuilds.map((cb) => cb.note.slug);

    // Build the Decision note if Decision Archaeologist drafted one.
    let decisionBuilt: BuiltDecision | null = null;
    if (args.decision !== null) {
      const existingDecisionSlugs = this.loadExistingDecisionSlugs();
      const nextNumber = this.computeNextDecisionNumber(existingDecisionSlugs);
      decisionBuilt = buildDecisionNote({
        meta: args.meta,
        projectName: this.config.project.name,
        draft: args.decision,
        next_number: nextNumber,
        confidence: args.decision_confidence ?? 1.0,
        existing_decision_slugs: existingDecisionSlugs,
      });
      staged.push(this.stageProjectNote(decisionBuilt.note, args.meta.sha));

      // Supersession side-effect: when the new decision supersedes an existing
      // one, patch the predecessor's `superseded_by` field. We re-render the
      // predecessor and stage it for the same atomic promote — no half-states.
      const newDecisionSlugWithNumber = `${String(decisionBuilt.note.number).padStart(4, "0")}-${decisionBuilt.note.slug}`;
      for (const predecessorSlug of decisionBuilt.supersedes_existing) {
        const patched = this.patchPredecessorDecision(
          predecessorSlug,
          newDecisionSlugWithNumber,
          args.meta,
        );
        if (patched !== null) {
          staged.push(this.stageProjectNote(patched, args.meta.sha));
        }
      }
    }

    // Build Risk notes (per-component severity + project-level blast radius).
    const riskBuilds = buildRiskNotes({
      meta: args.meta,
      projectName: this.config.project.name,
      impact: args.impact,
      built_component_slugs: builtComponentSlugs,
    });
    for (const rb of riskBuilds) {
      staged.push(this.stageProjectNote(rb.note, args.meta.sha));
    }

    // Build Dependency notes from CommitContext.
    if (args.context !== undefined && args.context !== null) {
      const existingDeps = this.loadExistingDependencies();
      const depBuilds = buildDependencyNotes({
        meta: args.meta,
        projectName: this.config.project.name,
        context: args.context,
        existing: existingDeps,
        built_component_slugs: builtComponentSlugs,
      });
      for (const db of depBuilds) {
        staged.push(this.stageProjectNote(db.note, args.meta.sha));
      }
    }

    // Build the enriched Commit note (replaces Phase 1's bare Commit note).
    const commitNote = buildEnrichedCommitNote({
      meta: args.meta,
      projectName: this.config.project.name,
      impact: args.impact,
      narrative: args.narrative,
      components: componentBuilds,
      decisionSlug: decisionBuilt
        ? `${String(decisionBuilt.note.number).padStart(4, "0")}-${decisionBuilt.note.slug}`
        : null,
      truncated: args.truncated ?? false,
      truncation_reason: args.truncation_reason ?? null,
    });
    staged.push(this.stageProjectNote(commitNote, args.meta.sha));

    return this.promote(staged, args.meta.sha);
  }

  /**
   * Patch a predecessor Decision to mark it superseded by the new one.
   *
   * Reads the existing decision file, parses its frontmatter and content,
   * sets `status: superseded` and `superseded_by: <new-slug>`, returns the
   * modified `DecisionNote` for the caller to stage and promote alongside
   * the new decision in the same atomic batch.
   *
   * Returns null if the predecessor file can't be located or parsed; the
   * caller continues without the side-effect (the auditor will flag this
   * as a missing supersession reference on the next audit run).
   */
  private patchPredecessorDecision(
    predecessorSlugWithNumber: string,
    newDecisionSlugWithNumber: string,
    meta: CommitMeta,
  ): import("../models/decision.js").DecisionNote | null {
    const fs = require("node:fs") as typeof import("node:fs");
    const yaml = require("js-yaml") as typeof import("js-yaml");

    const decisionPath = `${this.config.vault.project_folder}/Decisions/${predecessorSlugWithNumber}.md`;
    const absPath = path.join(this.config.vault.path, decisionPath);
    if (!fs.existsSync(absPath)) return null;

    let raw: string;
    try {
      raw = fs.readFileSync(absPath, "utf-8");
    } catch {
      return null;
    }

    // Parse frontmatter
    const fmMatch = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(raw);
    if (!fmMatch) return null;
    let parsedFm: Record<string, unknown>;
    try {
      parsedFm = yaml.load(fmMatch[1]!) as Record<string, unknown>;
    } catch {
      return null;
    }

    // Parse number from the filename
    const numMatch = /^(\d{1,4})-(.+)$/.exec(predecessorSlugWithNumber);
    if (!numMatch) return null;
    const number = Number.parseInt(numMatch[1]!, 10);
    const slug = numMatch[2]!;

    // Extract body sections — we need to preserve the prose. Cheap approach:
    // re-parse the rendered markdown back into Decision fields. Since the
    // renderer's output structure is stable, we extract by section heading.
    const body = fmMatch[2]!;
    const extractSection = (heading: string): string => {
      const re = new RegExp(`## ${heading}\\s*\\n\\n([\\s\\S]*?)(?:\\n## |$)`);
      const m = re.exec(body);
      return m ? m[1]!.trim() : "";
    };

    const ts = (() => {
      const parsed = new Date(meta.timestamp_iso);
      return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
    })();

    const note: import("../models/decision.js").DecisionNote = {
      frontmatter: {
        kp_version: 1,
        kp_type: "decision",
        kp_schema_version: 1,
        project: this.config.project.name,
        // Preserve original creation date; only update `updated`.
        created: typeof parsedFm.created === "string" ? parsedFm.created : ts,
        updated: ts,
        generated_by: "knowledge-pipeline",
        generated_for_sha: meta.sha,
        tags: ["kp", "decision", "status-superseded"],
      },
      number,
      slug,
      title: typeof parsedFm.title === "string" ? parsedFm.title : slug,
      status: "superseded",
      context: extractSection("Context") || "",
      decision: extractSection("Decision") || "",
      consequences: extractSection("Consequences") || "",
      superseded_by: `Decisions/${newDecisionSlugWithNumber}`,
      // Preserve any existing `supersedes` from the predecessor's frontmatter.
      supersedes:
        Array.isArray(parsedFm.supersedes) && parsedFm.supersedes.every((x) => typeof x === "string")
          ? (parsedFm.supersedes as string[])
          : [],
      origin_commit: typeof parsedFm.origin_commit === "string" ? parsedFm.origin_commit : meta.sha,
      confidence: typeof parsedFm.confidence === "number" ? parsedFm.confidence : 1.0,
    };

    return note;
  }

  /** Read existing decision slugs from the metadata index. Format: "0001-some-slug". */
  private loadExistingDecisionSlugs(): string[] {
    const projectName = this.config.project.name;
    const rows = this.metadataIndex.listNotesByType("decision", projectName);
    const out: string[] = [];
    for (const row of rows) {
      const m = /\/Decisions\/([^/]+)\.md$/.exec(row.path);
      if (m) out.push(m[1]!);
    }
    return out;
  }

  /** Compute next decision number from existing slugs (e.g. "0003-foo" → 4). */
  private computeNextDecisionNumber(existing: string[]): number {
    let max = 0;
    for (const slug of existing) {
      const m = /^(\d{1,4})-/.exec(slug);
      if (m) {
        const n = Number.parseInt(m[1]!, 10);
        if (Number.isFinite(n) && n > max) max = n;
      }
    }
    return max + 1;
  }

  /** Read existing dependencies from metadata index. */
  private loadExistingDependencies(): Map<string, ExistingDependency> {
    const projectName = this.config.project.name;
    const rows = this.metadataIndex.listNotesByType("dependency", projectName);
    const out = new Map<string, ExistingDependency>();
    for (const row of rows) {
      const m = /\/Dependencies\/([^/]+)\.md$/.exec(row.path);
      if (!m) continue;
      const safeName = m[1]!;
      // Reverse the slugification done in dependencyNoteRelativePath
      const name = safeName.replace(/__/g, "/").replace(/-/g, " ").trim() || safeName;
      out.set(name, {
        name,
        current_version: "unknown",
        status: "active",
        version_history: [],
        used_by_components: [],
      });
      // Also accept under the safe name so direct hits work
      out.set(safeName, {
        name: safeName,
        current_version: "unknown",
        status: "active",
        version_history: [],
        used_by_components: [],
      });
    }
    return out;
  }

  /**
   * Phase-5 entry point: regenerate the project Dashboard.
   *
   * Pure derived state from the metadata index — no LLM calls. Lives at
   * `04 Dashboards/<ProjectName>-state.md` (vault-root-relative). Safe to
   * delete; the Curator regenerates it.
   */
  curateDashboard(meta: CommitMeta): CurationResult {
    const staged: StagedNote[] = [];
    const projectName = this.config.project.name;

    // Aggregate counts from index
    const commits = this.metadataIndex.listNotesByType("commit", projectName);
    const components = this.metadataIndex.listNotesByType("component", projectName);
    const risks = this.metadataIndex.listNotesByType("risk", projectName);
    const decisions = this.metadataIndex.listNotesByType("decision", projectName);

    // For draft decisions, we'd need to read files. Cheap approximation:
    // count those whose name doesn't end in "-accepted" — but file content
    // is the truth. Skip for now; just count all decisions.
    const draftCount = decisions.length; // approx; refined when needed

    // Recent commits — derive from index sort order. The index doesn't
    // currently store sha_short or headline, so we synthesize from path.
    const recent_commits = commits.slice(0, 10).map((row) => {
      const m = /Commits\/([0-9-]+)-([a-f0-9]+)\.md$/.exec(row.path);
      const sha_short = m ? m[2]! : "unknown";
      const date = m ? m[1]! : "";
      return {
        sha_short,
        headline: row.path.split("/").pop()!.replace(/\.md$/, ""),
        timestamp_iso: date ? `${date}T00:00:00Z` : meta.timestamp_iso,
        link: `${row.path.replace(/^[^/]+\//, "").replace(/\.md$/, "")}`,
      };
    });

    // Highest-risk components: rank by recent commit-link count, top 5.
    // We read each component file once to count commit-link wikilinks. This
    // is cheap (≤ a few KB per file, bounded by component_count which is
    // typically <20).
    const fs = require("node:fs") as typeof import("node:fs");
    const componentRanking: Array<{
      slug: string;
      link: string;
      count: number;
    }> = [];
    for (const compRow of components) {
      const compAbs = path.join(this.config.vault.path, compRow.path);
      if (!fs.existsSync(compAbs)) continue;
      const slugMatch = /\/Architecture\/Components\/([^/]+)\.md$/.exec(compRow.path);
      if (!slugMatch) continue;
      try {
        const raw = fs.readFileSync(compAbs, "utf-8");
        const commitLinks = [...raw.matchAll(/\[\[Commits\/[^\]]+\]\]/g)].length;
        componentRanking.push({
          slug: slugMatch[1]!,
          link: `Architecture/Components/${slugMatch[1]!}`,
          count: commitLinks,
        });
      } catch {
        // skip unreadable files
      }
    }
    componentRanking.sort((a, b) => b.count - a.count);
    const highest_risk_components = componentRanking.slice(0, 5).map((c) => ({
      component_slug: c.slug,
      component_link: c.link,
      recent_change_count: c.count,
      avg_blast_radius: 0, // we don't track this in the index; future enhancement
    }));

    const note = buildDashboardNote({
      meta,
      projectName,
      commit_count: commits.length,
      component_count: components.length,
      open_risk_count: risks.length, // refined: filter status=open by reading files
      draft_decision_count: draftCount,
      recent_commits,
      highest_risk_components,
      draft_decision_links: [],
      last_audit_summary: "No audit run yet.",
    });

    // Dashboard lives at vault root, not project folder
    const vaultRel = `04 Dashboards/${projectName}-state.md`;
    staged.push(this.stageAt(note, meta.sha, vaultRel));

    return this.promote(staged, meta.sha);
  }

  /**
   * Read existing components from the metadata index for the current project.
   * Used by `curateFromPhase2Inputs` to drive slug-resolution continuity.
   */
  private loadExistingComponents(): Map<string, ExistingComponent> {
    const out = new Map<string, ExistingComponent>();
    const projectName = this.config.project.name;
    const rows = this.metadataIndex.listNotesByType("component", projectName);
    for (const row of rows) {
      // The metadata index doesn't store every Component field, but it does
      // track path → kp_schema_version + project. We extract the slug from
      // the path; richer data would need the actual file read, which the
      // Curator deliberately avoids in the hot path.
      // Path is "01 Projects/<P>/Architecture/Components/<slug>.md".
      const m = /\/Architecture\/Components\/([^/]+)\.md$/.exec(row.path);
      if (!m) continue;
      const slug = m[1]!;
      out.set(slug, {
        slug,
        // We don't have display_name from the index; the builder will use
        // the existing slug as a fallback when updating.
        display_name: humanizeSlug(slug),
        purpose: "",
        // first_seen_sha is encoded as the trailing -<sha7> suffix of the slug.
        first_seen_sha: extractShaFromSlug(slug),
        recent_commit_links: [],
        human_override_slug: false,
      });
    }
    return out;
  }

  // ---------- Staging ----------

  private stageProjectNote(note: AnyNote, sha: string): StagedNote {
    // Builders return project-folder-relative paths via relativePathFor();
    // we prefix the project folder to get the vault-root-relative key.
    const relInsideProject = relativePathFor(note);
    const vaultRel = `${this.config.vault.project_folder}/${relInsideProject}`;
    return this.stageAt(note, sha, vaultRel);
  }

  private stageAt(note: AnyNote, sha: string, vaultRel: string): StagedNote {
    const stagingRoot = path.join(this.config.pipeline.failure.staging_dir, sha);
    const stagedAbs = path.join(stagingRoot, vaultRel);
    mkdirSync(path.dirname(stagedAbs), { recursive: true });

    const rendered = render(note);
    writeFileSync(stagedAbs, rendered, { encoding: "utf-8" });

    const outbound = Curator.extractOutboundLinks(note);

    return {
      stagedAbs,
      destAbs: path.join(this.config.vault.path, vaultRel),
      vaultRel,
      kpType: note.frontmatter.kp_type,
      kpSchemaVersion: note.frontmatter.kp_schema_version,
      project: note.frontmatter.project,
      created: note.frontmatter.created,
      updated: note.frontmatter.updated,
      tags: note.frontmatter.tags,
      outboundLinks: outbound,
    };
  }

  /**
   * Pull wikilink targets out of a note's known link-bearing fields.
   * Operating on the typed model — not the rendered Markdown — keeps the
   * index precise even if rendering changes.
   */
  static extractOutboundLinks(note: AnyNote): string[] {
    const links: string[] = [];

    const add = (items: unknown): void => {
      if (!Array.isArray(items)) return;
      for (const item of items) {
        let target = String(item).trim();
        if (target.startsWith("[[") && target.endsWith("]]")) {
          target = target.slice(2, -2).split("|")[0] ?? "";
        }
        if (target && !links.includes(target)) {
          links.push(target);
        }
      }
    };

    // Treat the note as a record so we can probe link-bearing fields.
    const r = note as unknown as Record<string, unknown>;
    const arrayFields = [
      "affected_components",
      "decision_links",
      "risk_links",
      "related_commit_links",
      "internal_dependencies",
      "external_dependencies",
      "recent_commit_links",
      "open_risk_links",
      "supersedes",
      "draft_decision_links",
      "referenced_components",
      "used_by_components",
    ];
    for (const f of arrayFields) {
      add(r[f]);
    }

    for (const f of ["origin_commit", "superseded_by"]) {
      const value = r[f];
      if (value !== null && value !== undefined && value !== "") {
        add([value]);
      }
    }

    return links;
  }

  // ---------- Promote ----------

  private promote(staged: StagedNote[], sha: string): CurationResult {
    const moved: { dest: string; original: string }[] = [];
    const written: NoteWriteEntry[] = [];

    try {
      for (const s of staged) {
        mkdirSync(path.dirname(s.destAbs), { recursive: true });
        const action: NoteWriteEntry["action"] = existsSync(s.destAbs) ? "updated" : "created";
        renameSync(s.stagedAbs, s.destAbs);
        moved.push({ dest: s.destAbs, original: s.stagedAbs });

        this.metadataIndex.upsertNote({
          path: s.vaultRel,
          kp_type: s.kpType,
          kp_schema_version: s.kpSchemaVersion,
          project: s.project,
          created: s.created,
          updated: s.updated,
          tags: s.tags,
          outbound_links: s.outboundLinks,
        });

        written.push({
          path: s.vaultRel,
          note_type: s.kpType,
          action,
        });
      }

      this.cleanupStaging(sha);
      return { notes_written: written, failures: [] };
    } catch (exc) {
      // Roll back successful moves: best-effort.
      for (const m of moved) {
        try {
          if (existsSync(m.dest)) {
            mkdirSync(path.dirname(m.original), { recursive: true });
            renameSync(m.dest, m.original);
          }
        } catch {
          // swallow — staging dir is preserved for the failure note
        }
      }
      const reason = exc instanceof Error ? exc.message : String(exc);
      return {
        notes_written: [],
        failures: [`promote-failed: ${reason}`],
      };
    }
  }

  private cleanupStaging(sha: string): void {
    const stagingRoot = path.join(this.config.pipeline.failure.staging_dir, sha);
    if (existsSync(stagingRoot)) {
      rmSync(stagingRoot, { recursive: true, force: true });
    }
  }
}

// ---------- Slug helpers (used by loadExistingComponents) ----------

/** Best-effort: extract the leading SHA-suffix from a component slug. */
function extractShaFromSlug(slug: string): string {
  const m = /-([0-9a-f]{7,40})$/.exec(slug);
  return m ? m[1]! : "";
}

/** "auth-token-refresh-01abcde" → "Auth Token Refresh". */
function humanizeSlug(slug: string): string {
  // Strip the trailing -<sha> suffix.
  const stripped = slug.replace(/-[0-9a-f]{7,40}$/, "");
  return stripped
    .split("-")
    .filter((w) => w.length > 0)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}
