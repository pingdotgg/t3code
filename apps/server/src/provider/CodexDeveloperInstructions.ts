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
function buildCodexSideChatContext(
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
  const known = safeId.test(threadId) && safeId.test(parentThreadId);
  const identity = known
    ? `You are in side chat \`${threadId}\`. Its main thread is \`${parentThreadId}\`.`
    : "You are in a side chat.";
  const target = known ? "this side chat's threadId" : "currentThreadId from t3_thread_list";
  const recovery = hasT3Mcp
    ? ` If visible messages suffice, skip history lookup. If the request is missing or unclear, first call t3_thread_read with ${target}. Use view \`activity\` for missing progress. Read the main thread only when asked about it.`
    : "";
  return {
    kind: "application",
    value: `${identity} Follow the latest request here. Do not continue or redo the main thread's task, even from a summary.${recovery} Forks and subagents follow their own assignments.`,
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
  toolsAvailable: boolean | T3CodeToolAvailability | null = true,
  sideChat?: CodexSideChat,
): Record<string, V2AdditionalContextEntry> {
  const sideChatContext: Record<string, V2AdditionalContextEntry> = sideChat
    ? { t3_code_side_chat: buildCodexSideChatContext(sideChat, toolsAvailable !== null) }
    : {};
  // No T3 MCP server. Side-chat identity still applies, but tool instructions do not.
  if (toolsAvailable === null) return sideChatContext;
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
    ...sideChatContext,
    ...(tools ? { t3_code_tools: { kind: "application", value: tools } } : {}),
  };
}
