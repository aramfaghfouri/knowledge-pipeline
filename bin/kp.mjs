#!/usr/bin/env node
/**
 * `kp` command entry point.
 *
 * The pipeline ships as TypeScript source rather than a compiled bundle;
 * this entry forwards to tsx with the user's argv. That way:
 *   - `pnpm install` is sufficient — no separate build step.
 *   - The source you read in `src/` is the source that runs.
 *   - Stack traces point at original line numbers.
 *
 * Resolves tsx from the package's own node_modules (not the user's cwd),
 * so global linking works regardless of where the user invokes `kp`.
 */

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { existsSync } from "node:fs";

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(here, "..");
const cliEntry = path.join(packageRoot, "src", "cli.ts");

// Find tsx in this package's node_modules — survives global linking.
const tsxBin = path.join(packageRoot, "node_modules", ".bin", "tsx");
if (!existsSync(tsxBin)) {
  console.error(
    `kp: tsx not found at ${tsxBin}.\n` +
      `Run \`pnpm install\` from ${packageRoot} to install dependencies.`,
  );
  process.exit(2);
}
if (!existsSync(cliEntry)) {
  console.error(`kp: CLI entry not found at ${cliEntry}.`);
  process.exit(2);
}

const result = spawnSync(tsxBin, [cliEntry, ...process.argv.slice(2)], {
  stdio: "inherit",
});
process.exit(result.status ?? 1);
