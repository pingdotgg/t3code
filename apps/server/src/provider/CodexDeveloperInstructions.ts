import type { AgentFeedbackMode } from "@t3tools/contracts";
import type { V2TurnStartParams__AdditionalContextEntry } from "effect-codex-app-server/schema";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import { currentUserInstructionsBlock } from "@t3tools/provider-core/server/userInstructions";

import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  t3CodeOrchestrationSections,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import type { ToolCallHint } from "./ToolCallHints.ts";

/** The name Codex gets the T3 MCP server under in its `mcp_servers` config. */
export const CODEX_T3_MCP_SERVER = "t3-code";

/**
 * How Codex code mode names a T3 MCP tool in exec: the server name with
 * characters other than letters, digits and `_` replaced by `_`.
 */
const codexCodeModeToolName = (tool: string) =>
  `tools.mcp__${CODEX_T3_MCP_SERVER.replace(/[^A-Za-z0-9_]/g, "_")}__${tool}`;

const toolCallHintInstructions = (hints: ReadonlyArray<ToolCallHint>) =>
  `In Codex code mode, call these Cue tools in exec directly, without an ALL_TOOLS lookup: ${hints
    .map(({ name, args }) => `\`${codexCodeModeToolName(name)}(${args})\``)
    .join(", ")}.`;

/** Codex silently truncates additionalContext values over 1,000 tokens, counted as UTF-8 bytes / 4. */
export const CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES = 4_000;

export interface T3CodeToolAvailability {
  readonly browser: boolean;
  readonly device: boolean;
  /** False omits the orchestration block; see `orchestrationInstructionsFor`. */
  readonly orchestration?: boolean;
  /** Tools to name with their exec call shape; see `toolCallHintsFor`. */
  readonly toolCallHints?: ReadonlyArray<ToolCallHint>;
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

/** Splits UTF-8 text into chunks <= maxBytes without splitting surrogate pairs or mid-line when possible. */
function splitUtf8Chunks(text: string, maxBytes: number): ReadonlyArray<string> {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return [text];
  const chunks: string[] = [];
  let current = "";
  let currentBytes = 0;
  const flush = () => {
    if (current.length > 0) {
      chunks.push(current);
      current = "";
      currentBytes = 0;
    }
  };
  const pushPiece = (piece: string) => {
    const pieceBytes = Buffer.byteLength(piece, "utf8");
    if (pieceBytes <= maxBytes) {
      if (currentBytes + pieceBytes > maxBytes) flush();
      current += piece;
      currentBytes += pieceBytes;
      return;
    }
    flush();
    let part = "";
    let partBytes = 0;
    for (const ch of piece) {
      const chBytes = Buffer.byteLength(ch, "utf8");
      if (partBytes + chBytes > maxBytes) {
        chunks.push(part);
        part = ch;
        partBytes = chBytes;
      } else {
        part += ch;
        partBytes += chBytes;
      }
    }
    if (part.length > 0) {
      current = part;
      currentBytes = partBytes;
    }
  };
  const lines = text.split(/(?<=\n)/);
  for (const line of lines) pushPiece(line);
  flush();
  return chunks;
}

/** Keep this outside collaboration mode; model-catalog mode text overrides client developer_instructions. */
export function buildCodexAdditionalContext(
  runtime: CodexRuntimeInfo,
  toolsAvailable: boolean | T3CodeToolAvailability = true,
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  const availability = normalizeAvailability(toolsAvailable);
  const tools = toolInstructions(availability);
  const orchestration = availability.orchestration !== false;
  const toolCallHints = availability.toolCallHints ?? [];
  const userInstructions = currentUserInstructionsBlock();
  const userInstructionEntries = (() => {
    if (!userInstructions) return {};
    const chunks = splitUtf8Chunks(userInstructions, CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES);
    if (chunks.length === 1) {
      return { user_instructions: { kind: "application" as const, value: chunks[0]! } };
    }
    return Object.fromEntries(
      chunks.map((chunk, index) => [
        `user_instructions_${String(index + 1).padStart(2, "0")}`,
        { kind: "application" as const, value: chunk },
      ]),
    );
  })();
  // Split values to fit per-entry caps; number keys because Codex emits them in key order.
  return {
    ...(orchestration
      ? Object.fromEntries(
          t3CodeOrchestrationSections(availability.nativeSubagents, {
            themeRouting: true,
            widgetRouting: availability.homeWidgets === true,
          }).map((section, index) => [
            `t3_code_orchestration_${String(index + 1).padStart(2, "0")}`,
            { kind: "application" as const, value: section },
          ]),
        )
      : {}),
    t3_code_runtime: {
      kind: "application",
      value: buildRuntimeInstructions({ harness: "Codex", ...runtime, omitUserInstructions: true }),
    },
    ...(tools ? { t3_code_tools: { kind: "application", value: tools } } : {}),
    ...(toolCallHints.length > 0
      ? {
          t3_code_tool_calls: {
            kind: "application",
            value: toolCallHintInstructions(toolCallHints),
          },
        }
      : {}),
    ...userInstructionEntries,
  };
}
