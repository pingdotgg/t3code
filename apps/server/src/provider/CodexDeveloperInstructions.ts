import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { AgentFeedbackMode } from "@t3tools/contracts/settings";
import type { V2AdditionalContextEntry } from "effect-codex-app-server/schema";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";

import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  t3CodeOrchestrationSections,
} from "@t3tools/provider-core/server/orchestrationInstructions";

/** Codex silently truncates additionalContext values over 1,000 tokens, counted as UTF-8 bytes / 4. */
export const CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES = 4_000;

export type CodexSideChat =
  | { readonly threadId: ThreadId; readonly parentThreadId: ThreadId }
  | { readonly regularForkThreadId: ThreadId };

/** Keep the side chat's identity through mid-turn compaction without replaying parent activity. */
export function buildCodexSideChatContext(
  sideChat: CodexSideChat,
  hasT3Mcp: boolean,
): V2AdditionalContextEntry {
  const safeId = /^[a-zA-Z0-9._:-]{1,256}$/u;
  if ("regularForkThreadId" in sideChat) {
    const id = sideChat.regularForkThreadId;
    return {
      kind: "application",
      value: `You are in a regular thread${safeId.test(id) ? ` \`${id}\`` : ""} forked from a side chat. Earlier side-chat instructions and IDs apply only to the source conversation. Subagents follow their own assignments.`,
    };
  }
  const { threadId, parentThreadId } = sideChat;
  const identity =
    safeId.test(threadId) && safeId.test(parentThreadId)
      ? `You are in side chat \`${threadId}\`. Its main thread is \`${parentThreadId}\`.`
      : "You are in a side chat.";
  const recovery = hasT3Mcp
    ? " A compaction summary may describe the main thread's work. If the local request is unclear, check this side chat's messages and activity with t3_thread_read before acting. Its ID is the currentThreadId returned by t3_thread_list."
    : "";
  return {
    kind: "application",
    value: `${identity} Follow the user's latest request in this side chat. Do not continue or redo the main thread's task.${recovery} Forks and subagents follow their own assignments.`,
  };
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
