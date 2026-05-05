/**
 * Scenario: add a third-party dependency.
 *
 * One commit that mutates the project's manifest file (pyproject.toml,
 * package.json, requirements.txt, etc.) to add a new dependency. The
 * pipeline's Phase-3 dependency tracking should pick this up.
 *
 * Doesn't actually run a package manager — just edits the manifest text.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { git, gitCommit } from "../helpers.js";

export interface AddDependencyOptions {
  /** Manifest path relative to repo root. Default: `pyproject.toml`. */
  manifestPath?: string;
  /** Dependency string to append (manifest-format-specific). */
  dependencyEntry: string;
  /** Optional reason for changelog/commit body. */
  reason?: string;
}

export function addDependency(repo: string, options: AddDependencyOptions): string {
  const rel = options.manifestPath ?? "pyproject.toml";
  const abs = path.join(repo, rel);

  const existing = existsSync(abs) ? readFileSync(abs, "utf-8") : "";
  const next = existing + (existing.endsWith("\n") || existing === "" ? "" : "\n") + options.dependencyEntry + "\n";
  writeFileSync(abs, next, { encoding: "utf-8" });
  git(["add", rel], repo);

  const subject = `add dependency: ${options.dependencyEntry}`;
  const message = options.reason ? `${subject}\n\n${options.reason}` : subject;
  return gitCommit(repo, message);
}
