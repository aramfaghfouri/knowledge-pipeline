/**
 * Scenario: rename an existing file.
 *
 * Two operations in one commit: file deleted at old path, created at new
 * path with same content. Git detects this as a rename when similarity is
 * high. The pipeline's Sentinel should report it as such.
 */

import { renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import { git, gitCommit } from "../helpers.js";

export interface RenameFileOptions {
  oldPath: string;
  newPath: string;
  /** Optional content; if not provided we assume the file already exists. */
  content?: string;
  /** Commit message. Default: `rename <oldPath> -> <newPath>`. */
  message?: string;
}

/** Returns the resulting SHA. */
export function renameFile(repo: string, options: RenameFileOptions): string {
  const oldAbs = path.join(repo, options.oldPath);
  const newAbs = path.join(repo, options.newPath);

  if (options.content !== undefined) {
    writeFileSync(oldAbs, options.content, { encoding: "utf-8" });
    git(["add", options.oldPath], repo);
  }
  renameSync(oldAbs, newAbs);
  git(["add", "-A"], repo);
  const msg = options.message ?? `rename ${options.oldPath} -> ${options.newPath}`;
  return gitCommit(repo, msg);
}
