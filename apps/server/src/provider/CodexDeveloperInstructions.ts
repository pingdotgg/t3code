import type { AgentFeedbackMode } from "@t3tools/contracts";
import type { V2TurnStartParams__AdditionalContextEntry } from "effect-codex-app-server/schema";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";

import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  t3CodeOrchestrationSections,
} from "@t3tools/provider-core/server/orchestrationInstructions";

/** Codex silently truncates additionalContext values over 1,000 tokens, counted as UTF-8 bytes / 4. */
export const CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES = 4_000;

const utf8Encoder = new TextEncoder();

function chunkUtf8ByByteLimit(text: string, maxBytes: number): ReadonlyArray<string> {
  const trimmed = text.trim();
  if (trimmed.length === 0) return [];
  if (utf8Encoder.encode(trimmed).length <= maxBytes) return [trimmed];

  const chunks: Array<string> = [];
  let remaining = trimmed;
  while (remaining.length > 0) {
    if (utf8Encoder.encode(remaining).length <= maxBytes) {
      chunks.push(remaining);
      break;
    }
    let end = 0;
    let bytes = 0;
    let lastParagraphBreak = 0;
    let lastLineBreak = 0;
    let lastSpace = 0;
    for (const char of remaining) {
      const charBytes = utf8Encoder.encode(char).length;
      if (bytes + charBytes > maxBytes) break;
      bytes += charBytes;
      end += char.length;
      if (char === "\n") {
        lastLineBreak = end;
        if (end >= 2 && remaining.slice(end - 2, end) === "\n\n") {
          lastParagraphBreak = end;
        }
      } else if (char === " " || char === "\t") {
        lastSpace = end;
      }
    }
    const splitAt =
      lastParagraphBreak > 0
        ? lastParagraphBreak
        : lastLineBreak > 0
          ? lastLineBreak
          : lastSpace > 0
            ? lastSpace
            : Math.max(1, end);
    const piece = remaining.slice(0, splitAt).trim();
    if (piece.length > 0) chunks.push(piece);
    remaining = remaining.slice(splitAt).trim();
  }
  return chunks;
}

/** Split an extra server-injected system prompt into Codex's 4 KB per-entry additionalContext cap. */
export function buildExtraSystemPromptAdditionalContext(
  extraSystemPrompt: string | undefined,
): Record<string, V2TurnStartParams__AdditionalContextEntry> | undefined {
  if (extraSystemPrompt === undefined) return undefined;
  const chunks = chunkUtf8ByByteLimit(extraSystemPrompt, CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES);
  if (chunks.length === 0) return undefined;
  return Object.fromEntries(
    chunks.map((chunk, index) => [
      `t3_code_system_prompt_${String(index + 1).padStart(2, "0")}`,
      { kind: "application" as const, value: chunk },
    ]),
  );
}

export interface T3CodeToolAvailability {
  readonly browser: boolean;
  readonly device: boolean;
  readonly nativeSubagents?: boolean;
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
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  const availability = normalizeAvailability(toolsAvailable);
  const tools = toolInstructions(availability);
  // Split values to fit per-entry caps; number keys because Codex emits them in key order.
  return {
    ...Object.fromEntries(
      t3CodeOrchestrationSections(availability.nativeSubagents).map((section, index) => [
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
