/**
 * Scenario: add a new top-level module to the code repo.
 *
 * One commit, one new file. Useful for testing how the pipeline handles
 * "fresh" content that has no priors in the vault.
 */

import { gitCommitFile } from "../helpers.js";

export interface AddNewModuleOptions {
  /** Repo-relative path. Default: `src/<name>.py`. */
  pathHint?: string;
  /** Module name used in pathHint default and commit message. */
  name: string;
  /** Optional file body. Default: a minimal empty module. */
  body?: string;
}

/**
 * Add a new module file in a single commit. Returns the resulting SHA.
 */
export function addNewModule(repo: string, options: AddNewModuleOptions): string {
  const path = options.pathHint ?? `src/${options.name}.py`;
  const body = options.body ?? `"""${options.name}: placeholder."""\n`;
  return gitCommitFile(repo, path, body, `add ${options.name} module`);
}
