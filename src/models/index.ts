/**
 * Pydantic note models — the schema source of truth (decision #5A).
 *
 * Each note type has its own Zod schema and a `relativePath` helper that
 * Curator uses as the destination path inside the project folder.
 */

export * from "./base.js";
export * from "./call-graph.js";
export * from "./commit.js";
export * from "./component.js";
export * from "./dashboard.js";
export * from "./decision.js";
export * from "./dependency.js";
export * from "./risk.js";
export * from "./trail.js";

import type { CallGraphNote } from "./call-graph.js";
import { callGraphNoteRelativePath } from "./call-graph.js";
import type { CommitNote } from "./commit.js";
import { commitNoteRelativePath } from "./commit.js";
import type { ComponentNote } from "./component.js";
import { componentNoteRelativePath } from "./component.js";
import type { DashboardNote } from "./dashboard.js";
import { dashboardNoteRelativePath } from "./dashboard.js";
import type { DecisionNote } from "./decision.js";
import { decisionNoteRelativePath } from "./decision.js";
import type { DependencyNote } from "./dependency.js";
import { dependencyNoteRelativePath } from "./dependency.js";
import type { RiskNote } from "./risk.js";
import { riskNoteRelativePath } from "./risk.js";
import type { TrailNote } from "./trail.js";
import { trailNoteRelativePath } from "./trail.js";

/** Discriminated union over every note kind. The `kp_type` on the
 * frontmatter is the discriminant. */
export type AnyNote =
  | CommitNote
  | ComponentNote
  | DecisionNote
  | RiskNote
  | DependencyNote
  | DashboardNote
  | CallGraphNote
  | TrailNote;

/** Dispatch from `kp_type` → relative path helper. */
export function relativePathFor(note: AnyNote): string {
  switch (note.frontmatter.kp_type) {
    case "commit":
      return commitNoteRelativePath(note as CommitNote);
    case "component":
      return componentNoteRelativePath(note as ComponentNote);
    case "decision":
      return decisionNoteRelativePath(note as DecisionNote);
    case "risk":
      return riskNoteRelativePath(note as RiskNote);
    case "dependency":
      return dependencyNoteRelativePath(note as DependencyNote);
    case "dashboard":
      return dashboardNoteRelativePath(note as DashboardNote);
    case "call-graph":
      return callGraphNoteRelativePath(note as CallGraphNote);
    case "trail":
      return trailNoteRelativePath(note as TrailNote);
  }
}
