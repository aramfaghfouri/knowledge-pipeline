/**
 * Impact Mapper agent.
 *
 * Per decision #6A, this is a thin wrapper over runLLMAgent. The cross-
 * cutting concerns (retry, cost, memo keys, tool_use) live in the runner.
 *
 * Per decision #14A, this agent uses Sonnet 4.6 — it does meaningful
 * reasoning over symbol relationships and component identity.
 */

import type { AgentDeps, AgentResult } from "./runner.js";
import { runLLMAgent } from "./runner.js";
import {
  type ImpactMapperInput,
  type ImpactReport,
  ImpactReportSchema,
} from "./impact-mapper-types.js";
import { z } from "zod";

const InputSchema = z.object({
  context: z.unknown(),
  existing_component_slugs: z.array(z.string()),
  meta: z.unknown(),
});

/** Format the structured input as a user message for the model. */
function formatUserMessage(input: ImpactMapperInput): string {
  const ctx = input.context;
  const symbols = (label: string, list: typeof ctx.modified_symbols): string =>
    list.length === 0
      ? ""
      : `\n## ${label}\n` +
        list
          .map((s) => `- \`${s.canonical_id}\` (${s.kind}) at ${s.path}`)
          .join("\n");

  const renames =
    ctx.renames.length === 0
      ? ""
      : "\n## Renames\n" +
        ctx.renames
          .map(
            (r) =>
              `- \`${r.old.canonical_id}\` → \`${r.new.canonical_id}\` (${r.old.path} → ${r.new.path})`,
          )
          .join("\n");

  const sigChanges =
    ctx.signature_changes.length === 0
      ? ""
      : "\n## Signature changes\n" +
        ctx.signature_changes.map((s) => `- \`${s.canonical_id}\``).join("\n");

  const inbound =
    ctx.inbound_callers.length === 0
      ? ""
      : `\n## Inbound callers (${ctx.inbound_callers.length})\n` +
        ctx.inbound_callers
          .slice(0, 30)
          .map((e) => `- \`${e.from_canonical_id}\` --${e.kind}--> \`${e.to_canonical_id}\``)
          .join("\n");

  const newImports =
    ctx.new_imports.length === 0 ? "" : `\n## New imports\n${ctx.new_imports.map((i) => `- ${i}`).join("\n")}`;

  const existing =
    input.existing_component_slugs.length === 0
      ? "\n## Existing components in vault\n_(none — this is the first commit)_"
      : `\n## Existing components in vault (${input.existing_component_slugs.length})\n` +
        input.existing_component_slugs.map((s) => `- ${s}`).join("\n");

  return `# Commit
SHA: ${input.meta.sha}
Subject: ${input.meta.message_subject}
Branch: ${input.meta.branch}
Files changed: ${input.meta.changed_files.length}

# CommitContext from GitNexus
${symbols("Modified symbols", ctx.modified_symbols)}${symbols("Added symbols", ctx.added_symbols)}${symbols("Removed symbols", ctx.removed_symbols)}${renames}${sigChanges}${inbound}${newImports}
${existing}

Now produce the ImpactReport.`;
}

export async function runImpactMapper(
  input: ImpactMapperInput,
  deps: AgentDeps,
): Promise<AgentResult<ImpactReport>> {
  // Cast through `unknown` because Zod schemas with `.default()` have
  // distinct input vs output types; the runner's generic infers the
  // input type, but we want the parsed-output type to flow to callers.
  const result = await runLLMAgent(
    {
      name: "impact_mapper",
      inputSchema: InputSchema,
      outputSchema: ImpactReportSchema as unknown as z.ZodType<ImpactReport>,
      formatUserMessage,
    },
    input,
    deps,
  );
  return result;
}
