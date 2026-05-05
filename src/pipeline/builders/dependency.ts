/**
 * Dependency-note builder.
 *
 * Pure function from `CommitContext` (specifically `new_imports` and
 * `removed_imports`) to `DependencyNote`s.
 *
 * Behavior:
 *   - For each new_import: CREATE a Dependency note (or UPDATE existing
 *     one with a new version_history entry if it already exists).
 *   - For each removed_import: UPDATE existing Dependency to status="removed",
 *     OR no-op if we don't have a record (the import was a transitive that
 *     never got documented).
 *
 * Phase 3 limitation: we don't have version metadata in the CommitContext
 * yet — `current_version` defaults to "unknown". A future Sentinel
 * enhancement can parse `package.json` / `pyproject.toml` / `Cargo.toml` for
 * actual version strings. For now, the version_history records the SHA at
 * which the dependency was first observed.
 */

import type { CommitContext } from "../../agents/gitnexus-types.js";
import type { DependencyNote } from "../../models/dependency.js";
import type { CommitMeta } from "../messages.js";

export interface ExistingDependency {
  name: string;
  current_version: string;
  status: "active" | "removed" | "deprecated";
  version_history: DependencyNote["version_history"];
  used_by_components: string[];
}

export interface DependencyBuilderInputs {
  meta: CommitMeta;
  projectName: string;
  context: CommitContext;
  /** Existing dependencies in the vault, keyed by name. */
  existing: Map<string, ExistingDependency>;
  /** Component slugs touched by this commit, used to populate used_by_components. */
  built_component_slugs: string[];
}

export interface BuiltDependency {
  note: DependencyNote;
  action: "create" | "update";
}

export function buildDependencyNotes(inputs: DependencyBuilderInputs): BuiltDependency[] {
  const ts = (() => {
    const parsed = new Date(inputs.meta.timestamp_iso);
    return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
  })();

  const out: BuiltDependency[] = [];

  // CREATE / UPDATE for new_imports
  for (const dep of inputs.context.new_imports) {
    const existing = inputs.existing.get(dep);
    const versionEntry = {
      version: "unknown",
      introduced_at_sha: inputs.meta.sha,
      introduced_at_iso: ts,
      note: `Introduced in commit ${inputs.meta.sha_short}.`,
    };
    if (existing) {
      // Re-introduction or version bump. Append to history.
      const note: DependencyNote = {
        frontmatter: {
          kp_version: 1,
          kp_type: "dependency",
          kp_schema_version: 1,
          project: inputs.projectName,
          created: ts,
          updated: ts,
          generated_by: "knowledge-pipeline",
          generated_for_sha: inputs.meta.sha,
          tags: ["kp", "dependency"],
        },
        name: existing.name,
        current_version: "unknown",
        why_introduced: "",
        version_history: [versionEntry, ...existing.version_history],
        used_by_components: dedup([
          ...existing.used_by_components,
          ...inputs.built_component_slugs.map((s) => `Architecture/Components/${s}`),
        ]),
        status: "active", // re-add resurrects
      };
      out.push({ note, action: "update" });
    } else {
      const note: DependencyNote = {
        frontmatter: {
          kp_version: 1,
          kp_type: "dependency",
          kp_schema_version: 1,
          project: inputs.projectName,
          created: ts,
          updated: ts,
          generated_by: "knowledge-pipeline",
          generated_for_sha: inputs.meta.sha,
          tags: ["kp", "dependency"],
        },
        name: dep,
        current_version: "unknown",
        why_introduced: "",
        version_history: [versionEntry],
        used_by_components: inputs.built_component_slugs.map((s) => `Architecture/Components/${s}`),
        status: "active",
      };
      out.push({ note, action: "create" });
    }
  }

  // UPDATE-to-removed for removed_imports — only when the dependency is in the vault
  for (const dep of inputs.context.removed_imports) {
    const existing = inputs.existing.get(dep);
    if (!existing) continue; // no record to update; skip silently
    const note: DependencyNote = {
      frontmatter: {
        kp_version: 1,
        kp_type: "dependency",
        kp_schema_version: 1,
        project: inputs.projectName,
        created: ts,
        updated: ts,
        generated_by: "knowledge-pipeline",
        generated_for_sha: inputs.meta.sha,
        tags: ["kp", "dependency", "status-removed"],
      },
      name: existing.name,
      current_version: existing.current_version,
      why_introduced: "",
      version_history: existing.version_history,
      used_by_components: existing.used_by_components,
      status: "removed",
    };
    out.push({ note, action: "update" });
  }

  return out;
}

function dedup<T>(arr: T[]): T[] {
  return [...new Set(arr)];
}
