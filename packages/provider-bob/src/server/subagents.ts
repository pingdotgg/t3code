import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { AcpAdapterSubagentUpdate } from "@t3tools/provider-acp/server/adapter";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";

const SUBAGENT_INPUT_KEYS: ReadonlySet<string> = new Set([
  "name",
  "description",
  "fork_context",
  "resume_id",
]);
const decodeSubagentInput = Schema.decodeUnknownOption(
  Schema.Struct({ name: Schema.String, description: Schema.String }),
);
const decodeToolResult = Schema.decodeUnknownOption(Schema.Struct({ result: Schema.String }));
const TASK_RESULT = /^\s*<task_result>\n?([\s\S]*?)\n?<\/task_result>\s*$/u;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Bob Shell 2.1.0 sends a subagent as one `spawn_subagent` tool call and none
 * of its inner frames, so the call becomes a child thread holding its task and
 * reply. ACP carries no tool name: the call is known by its arguments and by a
 * title that ends with the task ("Running subagent: <task>" in English).
 */
export function extractBobSubagentUpdate(
  tool: AcpToolCallState,
): AcpAdapterSubagentUpdate | undefined {
  const rawInput = tool.data.rawInput;
  if (tool.kind !== "other" || !isRecord(rawInput)) return undefined;
  if (!Object.keys(rawInput).every((key) => SUBAGENT_INPUT_KEYS.has(key))) return undefined;
  const input = Option.getOrUndefined(decodeSubagentInput(rawInput));
  const task = input?.description.trim();
  if (input === undefined || !task) return undefined;
  const title = tool.title?.trim();
  if (title === undefined || title === task || !title.endsWith(task)) return undefined;
  const output = Option.getOrUndefined(decodeToolResult(tool.data.rawOutput))?.result;
  const status =
    tool.status === "failed" ? "failed" : tool.status === "completed" ? "completed" : "running";
  return {
    nativeTaskId: tool.toolCallId,
    childSessionId: null,
    prompt: task,
    title: input.name.trim() || null,
    model: null,
    status,
    result:
      status === "running" || output === undefined
        ? null
        : (TASK_RESULT.exec(output)?.[1] ?? output),
  };
}
