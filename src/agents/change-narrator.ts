/**
 * Change Narrator agent (Stage 3b).
 *
 * Sonnet 4.6 per decision #14A — narrative quality is the load-bearing
 * output here.
 */

import { z } from "zod";

import {
  type ChangeNarratorInput,
  type Narrative,
  NarrativeSchema,
} from "./change-narrator-types.js";
import type { AgentDeps, AgentResult } from "./runner.js";
import { runLLMAgent } from "./runner.js";

const InputSchema = z.object({
  context: z.unknown(),
  meta: z.unknown(),
  recent_prior_subjects: z.array(z.string()),
});

function formatUserMessage(input: ChangeNarratorInput): string {
  const ctx = input.context;
  const meta = input.meta;

  const messageBody = meta.message_body.trim() ? `\n\n${meta.message_body}` : "";
  const fileList =
    meta.changed_files
      .slice(0, 30)
      .map((f) => {
        const label = `${f.change_type} ${f.path}`;
        const renamed = f.rename_from ? ` (was ${f.rename_from})` : "";
        return `- ${label}${renamed} (+${f.additions} -${f.deletions})`;
      })
      .join("\n") || "_(none)_";
  const moreFiles = meta.changed_files.length > 30 ? `\n... and ${meta.changed_files.length - 30} more files` : "";

  const symbolSummary = (() => {
    const lines: string[] = [];
    if (ctx.modified_symbols.length > 0)
      lines.push(`Modified: ${ctx.modified_symbols.map((s) => s.name).slice(0, 8).join(", ")}`);
    if (ctx.added_symbols.length > 0)
      lines.push(`Added: ${ctx.added_symbols.map((s) => s.name).slice(0, 8).join(", ")}`);
    if (ctx.removed_symbols.length > 0)
      lines.push(`Removed: ${ctx.removed_symbols.map((s) => s.name).slice(0, 8).join(", ")}`);
    if (ctx.renames.length > 0)
      lines.push(
        `Renames: ${ctx.renames
          .map((r) => `${r.old.name} → ${r.new.name}`)
          .slice(0, 5)
          .join("; ")}`,
      );
    if (ctx.signature_changes.length > 0)
      lines.push(
        `Signature changes: ${ctx.signature_changes.map((s) => s.name).slice(0, 5).join(", ")}`,
      );
    return lines.length === 0 ? "_(no symbol-level changes detected)_" : lines.map((l) => `- ${l}`).join("\n");
  })();

  const priors =
    input.recent_prior_subjects.length === 0
      ? "_(none)_"
      : input.recent_prior_subjects.slice(0, 5).map((s, i) => `${i + 1}. ${s}`).join("\n");

  return `# Commit
SHA: ${meta.sha}
Subject: ${meta.message_subject}${messageBody}
Branch: ${meta.branch}
Author: ${meta.author_name}

## Files changed (${meta.changed_files.length})
${fileList}${moreFiles}

## Structural changes
${symbolSummary}

## Recent prior commits (for continuity)
${priors}

Now produce the Narrative.`;
}

export async function runChangeNarrator(
  input: ChangeNarratorInput,
  deps: AgentDeps,
): Promise<AgentResult<Narrative>> {
  return runLLMAgent(
    {
      name: "change_narrator",
      inputSchema: InputSchema,
      outputSchema: NarrativeSchema as unknown as z.ZodType<Narrative>,
      formatUserMessage,
    },
    input,
    deps,
  );
}
