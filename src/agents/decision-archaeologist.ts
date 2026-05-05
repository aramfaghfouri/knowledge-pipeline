/**
 * Decision Archaeologist agent (Stage 3c).
 *
 * Two-pass design per decision #14A:
 *   1. Haiku detect-pass over every commit. Cheap.
 *   2. Sonnet draft-pass on commits that pass detect. Full reasoning.
 *
 * Confidence threshold from `agents.decision_archaeologist.draft_confidence_threshold`
 * gates which detected decisions actually get drafted.
 */

import { z } from "zod";

import {
  type DecisionDetect,
  type DecisionDetectInput,
  DecisionDetectSchema,
  type DecisionDraft,
  type DecisionDraftInput,
  DecisionDraftSchema,
} from "./decision-archaeologist-types.js";
import type { AgentDeps, AgentResult } from "./runner.js";
import { runLLMAgent } from "./runner.js";

const DetectInputSchema = z.object({ context: z.unknown(), meta: z.unknown() });
const DraftInputSchema = z.object({
  context: z.unknown(),
  meta: z.unknown(),
  detect_rationale: z.string(),
  existing_decision_slugs: z.array(z.string()),
});

// ---------- Detect pass ----------

function formatDetectMessage(input: DecisionDetectInput): string {
  const m = input.meta;
  const c = input.context;
  return `# Commit
SHA: ${m.sha}
Subject: ${m.message_subject}
${m.message_body.trim() ? `\nBody:\n${m.message_body}\n` : ""}
Files changed: ${m.changed_files.length}
Symbol changes: modified=${c.modified_symbols.length}, added=${c.added_symbols.length}, removed=${c.removed_symbols.length}, renames=${c.renames.length}, signature_changes=${c.signature_changes.length}

Now decide whether this commit is ADR-worthy.`;
}

export async function runDecisionDetect(
  input: DecisionDetectInput,
  deps: AgentDeps,
): Promise<AgentResult<DecisionDetect>> {
  // The detect pass uses its own [agents.decision_archaeologist_detect] section.
  // If the user's config doesn't define it, we fall back to inline overrides.
  const cfgAgents = deps.config.agents as Record<string, unknown>;
  const hasDetectAgent = "decision_archaeologist_detect" in cfgAgents;
  if (!hasDetectAgent) {
    cfgAgents.decision_archaeologist_detect = {
      model: "claude-haiku-4-5",
      prompt: "decision_archaeologist_detect.md",
      max_retries: 3,
      temperature: 0,
      max_tokens: 1500,
    };
  }
  return runLLMAgent(
    {
      name: "decision_archaeologist_detect",
      inputSchema: DetectInputSchema,
      outputSchema: DecisionDetectSchema as unknown as z.ZodType<DecisionDetect>,
      formatUserMessage: formatDetectMessage,
    },
    input,
    deps,
  );
}

// ---------- Draft pass ----------

function formatDraftMessage(input: DecisionDraftInput): string {
  const m = input.meta;
  const c = input.context;
  const existing =
    input.existing_decision_slugs.length === 0
      ? "_(none)_"
      : input.existing_decision_slugs.map((s) => `- ${s}`).join("\n");
  return `# Detected decision

**Detector rationale:** ${input.detect_rationale}

# Commit
SHA: ${m.sha}
Subject: ${m.message_subject}
${m.message_body.trim() ? `\nBody:\n${m.message_body}\n` : ""}
Files: ${m.changed_files.map((f) => f.path).slice(0, 20).join(", ")}${m.changed_files.length > 20 ? ", ..." : ""}

# Symbol changes
- Modified: ${c.modified_symbols.map((s) => s.name).slice(0, 10).join(", ") || "(none)"}
- Added: ${c.added_symbols.map((s) => s.name).slice(0, 10).join(", ") || "(none)"}
- Removed: ${c.removed_symbols.map((s) => s.name).slice(0, 10).join(", ") || "(none)"}

# Existing decisions in vault
${existing}

Now produce the ADR draft.`;
}

export async function runDecisionDraft(
  input: DecisionDraftInput,
  deps: AgentDeps,
): Promise<AgentResult<DecisionDraft>> {
  return runLLMAgent(
    {
      name: "decision_archaeologist",
      inputSchema: DraftInputSchema,
      outputSchema: DecisionDraftSchema as unknown as z.ZodType<DecisionDraft>,
      formatUserMessage: formatDraftMessage,
    },
    input,
    deps,
  );
}

// ---------- Orchestrator: detect → optional draft ----------

export interface DecisionResult {
  detect: DecisionDetect;
  draft: DecisionDraft | null;
  /** Telemetry for both passes (or just detect if draft was skipped). */
  telemetry: {
    detect: AgentResult<DecisionDetect>["telemetry"];
    draft?: AgentResult<DecisionDraft>["telemetry"];
  };
}

/**
 * Run the full Decision Archaeologist pipeline.
 *
 * Returns `draft: null` when:
 *   - detect.is_decision === false
 *   - detect.confidence < threshold
 *
 * Promotes to draft pass otherwise.
 */
export async function runDecisionArchaeologist(
  detectInput: DecisionDetectInput,
  existingDecisionSlugs: string[],
  deps: AgentDeps,
): Promise<DecisionResult> {
  const detectResult = await runDecisionDetect(detectInput, deps);
  const detect = detectResult.output;

  // Confidence threshold gating.
  const cfgAgents = deps.config.agents as Record<string, unknown>;
  const draftAgent = (cfgAgents.decision_archaeologist as { draft_confidence_threshold?: number }) ?? {};
  const threshold = draftAgent.draft_confidence_threshold ?? 0.7;

  if (!detect.is_decision || detect.confidence < threshold) {
    return {
      detect,
      draft: null,
      telemetry: { detect: detectResult.telemetry },
    };
  }

  // Promote to draft pass.
  const draftResult = await runDecisionDraft(
    {
      ...detectInput,
      detect_rationale: detect.rationale,
      existing_decision_slugs: existingDecisionSlugs,
    },
    deps,
  );
  return {
    detect,
    draft: draftResult.output,
    telemetry: { detect: detectResult.telemetry, draft: draftResult.telemetry },
  };
}
