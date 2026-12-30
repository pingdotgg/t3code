import type { V2AdditionalContextEntry } from "effect-codex-app-server/schema";
import { buildRuntimeInstructions } from "@dume/provider-core/server/runtimeInstructions";

import {
  DUME_CODE_BROWSER_TOOL_INSTRUCTIONS,
  dumeOrchestrationSections,
} from "@dume/provider-core/server/orchestrationInstructions";

/** Codex silently truncates additionalContext values over 1,000 tokens, counted as UTF-8 bytes / 4. */
export const CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES = 4_000;

export interface DumeToolAvailability {
  readonly browser: boolean;
  readonly nativeSubagents?: boolean;
}

const normalizeAvailability = (
  availability: boolean | DumeToolAvailability,
): DumeToolAvailability =>
  typeof availability === "boolean" ? { browser: availability } : availability;

/** Instructions for unavailable tools would steer the model away from its remaining automation. */
const toolInstructions = (tools: DumeToolAvailability): string =>
  tools.browser ? DUME_CODE_BROWSER_TOOL_INSTRUCTIONS : "";

export interface CodexRuntimeInfo {
  readonly model: string;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
}

/** Keep this outside collaboration mode; model-catalog mode text overrides client developer_instructions. */
export function buildCodexAdditionalContext(
  runtime: CodexRuntimeInfo,
  toolsAvailable: boolean | DumeToolAvailability = true,
): Record<string, V2AdditionalContextEntry> {
  const availability = normalizeAvailability(toolsAvailable);
  const tools = toolInstructions(availability);
  // Split values to fit per-entry caps; number keys because Codex emits them in key order.
  return {
    ...Object.fromEntries(
      dumeOrchestrationSections(availability.nativeSubagents, {
        themeRouting: true,
      }).map((section, index) => [
        `dume_orchestration_${String(index + 1).padStart(2, "0")}`,
        { kind: "application" as const, value: section },
      ]),
    ),
    dume_runtime: {
      kind: "application",
      value: buildRuntimeInstructions({ harness: "Codex", ...runtime }),
    },
    ...(tools ? { dume_tools: { kind: "application", value: tools } } : {}),
  };
}
