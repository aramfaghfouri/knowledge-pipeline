/**
 * `kp session-summary` — SessionEnd hook handler.
 *
 * Reads JSON from stdin (per the kit's SessionEnd hook protocol) and
 * writes a timestamped session-summary note to `00 Inbox/Session Summaries/`.
 *
 * Hook protocol (from Claude Code SessionEnd event):
 *   {
 *     "session_id":       "<uuid>",
 *     "cwd":              "<repo path>",
 *     "hook_event_name":  "SessionEnd",
 *     "reason":           "user_quit" | "context_limit" | "other",
 *     "transcript_path":  "/tmp/<session-transcript>.jsonl"
 *   }
 *
 * Captures interactive sessions that didn't end in a commit — those are
 * invisible to the Curator's commit-driven flow, so without this hook
 * whole categories of work would be missing from the vault.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { z } from "zod";

import type { Config } from "../config.js";

export const SessionSummaryInputSchema = z
  .object({
    session_id: z.string().default("unknown"),
    cwd: z.string().default(""),
    hook_event_name: z.string().default("SessionEnd"),
    // Empty default lets the body-formatting fallback ("(unspecified)") fire
    // when the hook didn't include a reason. Don't pretend "other" was chosen.
    reason: z.string().default(""),
    transcript_path: z.string().default(""),
  })
  .passthrough(); // allow extra fields the hook may add in future versions
export type SessionSummaryInput = z.infer<typeof SessionSummaryInputSchema>;

export interface SessionSummaryResult {
  path: string;
  vaultRel: string;
}

export function writeSessionSummary(
  raw: unknown,
  config: Config,
  nowIso?: string,
): SessionSummaryResult {
  const input = SessionSummaryInputSchema.parse(raw);
  const ts = nowIso ?? new Date().toISOString();
  // Filename: <YYYY-MM-DD-HHmmss>-<session-id-prefix>.md
  const tsForName = ts.replace(/[:.]/g, "-").replace(/Z$/, "");
  const sidPrefix = input.session_id.slice(0, 8) || "unknown";
  const filename = `${tsForName}-${sidPrefix}.md`;

  const folderRel = "00 Inbox/Session Summaries";
  const folderAbs = path.join(config.vault.path, folderRel);
  mkdirSync(folderAbs, { recursive: true });

  const fileAbs = path.join(folderAbs, filename);
  const vaultRel = `${folderRel}/${filename}`;

  const cwd = input.cwd || "(unknown)";
  const reason = input.reason || "(unspecified)";

  // Prose body. Stays minimal — the goal is "stub for the human to flesh
  // out later or for an AI agent to pull into context," not a complete
  // session record.
  const frontmatter = [
    "---",
    `created: '${ts}'`,
    `session_id: ${input.session_id}`,
    `reason: ${reason}`,
    `cwd: '${cwd}'`,
    `tags: [kp-session, claude-code]`,
    `source: claude-code-hook`,
    "---",
    "",
  ].join("\n");

  const body = `# Session summary — ${ts.slice(0, 10)}

> **Session:** \`${input.session_id}\`
> **Reason:** ${reason}
> **CWD:** \`${cwd}\`

## What was the session about?

_(Fill in or let an AI agent expand this from the transcript.)_

## Decisions / artifacts

_(Anything durable to promote into Research/, Decisions/, or Snippets/?)_

## Loose ends

_(What's not yet committed but matters?)_

## Transcript

\`${input.transcript_path || "(not provided)"}\`
`;

  writeFileSync(fileAbs, frontmatter + body, { encoding: "utf-8" });
  return { path: fileAbs, vaultRel };
}
