// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto digest is effectful; a sync hash keeps buildCodexAgentMessageContext pure.
import * as NodeCrypto from "node:crypto";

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

const AGENT_MESSAGE_KEY_PREFIX = "agent_message_";

export const isCodexAgentMessageKey = (key: string) => key.startsWith(AGENT_MESSAGE_KEY_PREFIX);

/**
 * Other agents' messages, whole, for one delivery. Codex sends an entry only when its key or value
 * changed since the last turn, so `deliveryId` must differ between deliveries of the same text.
 */
export function buildCodexAgentMessageContext(
  deliveryId: string,
  messages: ReadonlyArray<string>,
): Record<string, V2AdditionalContextEntry> {
  const values = messages.flatMap((message) => {
    const bytes = Buffer.from(message);
    const parts: Array<string> = [];
    for (let start = 0; start < bytes.length;) {
      let end = Math.min(start + CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES, bytes.length);
      if (end < bytes.length) {
        const lineEnd = bytes.subarray(start, end).lastIndexOf("\n") + 1;
        if (lineEnd > CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES / 2) end = start + lineEnd;
        // Never cut inside a UTF-8 character.
        else while ((bytes[end]! & 0xc0) === 0x80) end -= 1;
      }
      parts.push(bytes.toString("utf8", start, end));
      start = end;
    }
    return parts;
  });
  const delivery = NodeCrypto.createHash("sha256").update(deliveryId).digest("hex").slice(0, 16);
  return Object.fromEntries(
    values.map((value, index) => [
      `${AGENT_MESSAGE_KEY_PREFIX}${delivery}_${String(index + 1).padStart(4, "0")}`,
      { kind: "untrusted" as const, value },
    ]),
  );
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
