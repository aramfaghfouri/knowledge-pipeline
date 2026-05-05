/**
 * `kp save-note` — manual save path for Claude Code sessions.
 *
 * Per architecture decision #1A (Phase 1.5 review), the Curator is the
 * single writer for *commit-driven* notes. save-note is a separate writer
 * for *session-driven* notes. They write to disjoint folders, which is
 * how the "single writer" rule survives both mechanisms coexisting.
 *
 * Folder ownership (also documented in vault/CLAUDE.md):
 *   - research   → 01 Projects/<P>/Research/
 *   - meeting    → 01 Projects/<P>/Meetings/
 *   - snippet    → 01 Projects/<P>/Snippets/
 *   - decision   → 01 Projects/<P>/Decisions/Manual/   (subfolder so it
 *                  doesn't collide with auto-generated ADRs from Phase 3)
 *   - writing    → 05 Writing/Drafts/                  (vault root, not
 *                  project-scoped: drafts are meta-content)
 *
 * save-note never touches Curator-owned folders (Commits/, Architecture/,
 * Decisions/ADR-*.md, Risks/, Dependencies/).
 */

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { Config } from "../config.js";

export type SaveNoteType = "research" | "meeting" | "snippet" | "decision" | "writing";

export interface SaveNoteInput {
  type: SaveNoteType;
  title: string;
  body: string;
  /** Optional ISO timestamp; defaults to now. Mostly for testing. */
  timestampIso?: string;
}

export interface SaveNoteResult {
  path: string;
  vaultRel: string;
}

/** Slug rules: lowercase, alphanum + dash, max 60 chars. */
function slugify(title: string): string {
  const lower = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
  return lower.slice(0, 60) || "untitled";
}

/** Map note type → vault-root-relative folder. */
function targetFolder(type: SaveNoteType, projectFolder: string): string {
  switch (type) {
    case "research":
      return `${projectFolder}/Research`;
    case "meeting":
      return `${projectFolder}/Meetings`;
    case "snippet":
      return `${projectFolder}/Snippets`;
    case "decision":
      return `${projectFolder}/Decisions/Manual`;
    case "writing":
      return `05 Writing/Drafts`;
  }
}

export function saveNote(input: SaveNoteInput, config: Config): SaveNoteResult {
  const ts = input.timestampIso ?? new Date().toISOString();
  const datePrefix = ts.slice(0, 10);
  const slug = slugify(input.title);
  const filename = `${datePrefix}-${slug}.md`;

  const folderRel = targetFolder(input.type, config.vault.project_folder);
  const folderAbs = path.join(config.vault.path, folderRel);
  mkdirSync(folderAbs, { recursive: true });

  const fileAbs = path.join(folderAbs, filename);
  const vaultRel = `${folderRel}/${filename}`;

  // Frontmatter is intentionally lighter than auto-generated notes — these
  // are human-authored drafts, not pipeline-tracked artifacts. We keep them
  // out of the metadata index too (no `kp_type` field).
  const frontmatter = [
    "---",
    `created: '${ts}'`,
    `updated: '${ts}'`,
    `project: ${config.project.name}`,
    `type: ${input.type}`,
    `tags: [kp-manual, ${input.type}]`,
    `source: claude-code-session`,
    "---",
    "",
  ].join("\n");

  const content = `${frontmatter}# ${input.title}\n\n${input.body}\n`;
  writeFileSync(fileAbs, content, { encoding: "utf-8" });

  return { path: fileAbs, vaultRel };
}
