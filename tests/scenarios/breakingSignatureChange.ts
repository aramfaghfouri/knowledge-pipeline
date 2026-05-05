/**
 * Scenario: breaking signature change.
 *
 * Modifies an existing function's signature within a file. This is the
 * archetypal "blast radius" event — Phase 2's Impact Mapper should flag
 * downstream callers as affected.
 */

import { writeFileSync } from "node:fs";
import path from "node:path";

import { git, gitCommit } from "../helpers.js";

export interface BreakingSignatureChangeOptions {
  /** File path relative to repo root. */
  filePath: string;
  /** Full new file content. The caller is expected to know what they're doing. */
  newContent: string;
  /** Commit message; defaults to "breaking: change signature in <filePath>". */
  message?: string;
}

export function breakingSignatureChange(
  repo: string,
  options: BreakingSignatureChangeOptions,
): string {
  const abs = path.join(repo, options.filePath);
  writeFileSync(abs, options.newContent, { encoding: "utf-8" });
  git(["add", options.filePath], repo);
  const msg = options.message ?? `breaking: change signature in ${options.filePath}`;
  return gitCommit(repo, msg);
}
