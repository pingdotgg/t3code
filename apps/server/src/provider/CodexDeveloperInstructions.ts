import {
  chunkSectionsByUtf8Bytes,
  type AgentFeedbackMode,
  type AgentRulesSettings,
} from "@t3tools/contracts";
import type { V2TurnStartParams__AdditionalContextEntry } from "effect-codex-app-server/schema";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";

import {
  buildBrowserToolInstructions,
  buildDeviceToolInstructions,
  t3CodeOrchestrationSections,
} from "@t3tools/provider-core/server/orchestrationInstructions";

/** Codex silently truncates additionalContext values over 1,000 tokens, counted as UTF-8 bytes / 4. */
export const CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES = 4_000;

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
const toolInstructions = (
  tools: T3CodeToolAvailability,
  agentRules?: AgentRulesSettings,
): ReadonlyArray<string> =>
  chunkSectionsByUtf8Bytes(
    [
      tools.browser ? buildBrowserToolInstructions(agentRules) : "",
      tools.device ? buildDeviceToolInstructions("", agentRules) : "",
    ].filter(Boolean),
    3_800,
  );

export interface CodexRuntimeInfo {
  readonly agentFeedback?: AgentFeedbackMode;
  readonly agentRules?: AgentRulesSettings | undefined;
  readonly model: string;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
}

/** Keep this outside collaboration mode; model-catalog mode text overrides client developer_instructions. */
export function buildCodexAdditionalContext(
  runtime: CodexRuntimeInfo,
  toolsAvailable: boolean | T3CodeToolAvailability = true,
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  const availability = normalizeAvailability(toolsAvailable);
  const tools = toolInstructions(availability, runtime.agentRules);
  const runtimeInstructions = buildRuntimeInstructions({ harness: "Codex", ...runtime });
  const toolEntries =
    tools.length === 0
      ? {}
      : tools.length === 1
        ? { t3_code_tools: { kind: "application" as const, value: tools[0]! } }
        : Object.fromEntries(
            tools.map((value, index) => [
              `t3_code_tools_${String(index + 1).padStart(2, "0")}`,
              { kind: "application" as const, value },
            ]),
          );
  // Split values to fit per-entry caps; number keys because Codex emits them in key order.
  return {
    ...Object.fromEntries(
      t3CodeOrchestrationSections(availability.nativeSubagents, runtime.agentRules, {
        themeRouting: true,
        widgetRouting: availability.homeWidgets === true,
      }).map((section, index) => [
        `t3_code_orchestration_${String(index + 1).padStart(2, "0")}`,
        { kind: "application" as const, value: section },
      ]),
    ),
    ...(runtimeInstructions
      ? {
          t3_code_runtime: {
            kind: "application" as const,
            value: runtimeInstructions,
          },
        }
      : {}),
    ...toolEntries,
  };
}
