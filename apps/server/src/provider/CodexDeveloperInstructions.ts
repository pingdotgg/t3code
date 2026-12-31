import type { AgentFeedbackMode } from "@t3tools/contracts/settings";
import type { V2AdditionalContextEntry } from "effect-codex-app-server/schema";
import type { ProviderAdapterTurnMessage } from "@t3tools/provider-core/server/ProviderAdapter";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";

import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  t3CodeOrchestrationSections,
} from "@t3tools/provider-core/server/orchestrationInstructions";

/**
 * Codex silently truncates additionalContext values over 1,000 tokens, counted as UTF-8 bytes / 4.
 * Later versions allow more, by an amount that depends on the version and the model.
 */
export const CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES = 4_000;

/** Longer agent text stays a reference, which the agent can read in pages. */
export const CODEX_ATTACHED_TEXT_MAX_BYTES = 40_000;

/** Untrusted entries, because another agent wrote the text; split to fit the per-entry cap. */
export function buildCodexAttachedTextContext(
  attachedTexts: ProviderAdapterTurnMessage["attachedTexts"] = [],
): Record<string, V2AdditionalContextEntry> {
  const context: Record<string, V2AdditionalContextEntry> = {};
  for (const { key, text } of attachedTexts) {
    const bytes = Buffer.from(text);
    let part = 0;
    for (let start = 0; start < bytes.length;) {
      let end = Math.min(start + CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES, bytes.length);
      // Never cut a character: UTF-8 continuation bytes start with 0b10.
      while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
      part++;
      context[`${key}_${String(part).padStart(2, "0")}`] = {
        kind: "untrusted",
        value: bytes.toString("utf8", start, end),
      };
      start = end;
    }
  }
  return context;
}

export interface T3CodeToolAvailability {
  readonly browser: boolean;
  readonly device: boolean;
  readonly nativeSubagents?: boolean;
  readonly homeWidgets?: boolean;
}

const normalizeAvailability = (
  availability: boolean | T3CodeToolAvailability,
): T3CodeToolAvailability =>
  typeof availability === "boolean" ? { browser: availability, device: false } : availability;

/** Instructions for unavailable tools would steer the model away from its remaining automation. */
const toolInstructions = (tools: T3CodeToolAvailability): string =>
  [
    tools.browser ? T3_CODE_BROWSER_TOOL_INSTRUCTIONS : "",
    tools.device ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS : "",
  ]
    .filter(Boolean)
    .join("\n\n");

export interface CodexRuntimeInfo {
  readonly agentFeedback?: AgentFeedbackMode;
  readonly model: string;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
}

/** Keep this outside collaboration mode; model-catalog mode text overrides client developer_instructions. */
export function buildCodexAdditionalContext(
  runtime: CodexRuntimeInfo,
  toolsAvailable: boolean | T3CodeToolAvailability = true,
): Record<string, V2AdditionalContextEntry> {
  const availability = normalizeAvailability(toolsAvailable);
  const tools = toolInstructions(availability);
  // Split values to fit per-entry caps; number keys because Codex emits them in key order.
  return {
    ...Object.fromEntries(
      t3CodeOrchestrationSections(availability.nativeSubagents, {
        themeRouting: true,
        widgetRouting: availability.homeWidgets === true,
      }).map((section, index) => [
        `t3_code_orchestration_${String(index + 1).padStart(2, "0")}`,
        { kind: "application" as const, value: section },
      ]),
    ),
    t3_code_runtime: {
      kind: "application",
      value: buildRuntimeInstructions({ harness: "Codex", ...runtime }),
    },
    ...(tools ? { t3_code_tools: { kind: "application", value: tools } } : {}),
  };
}
