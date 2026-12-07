import type { ToolCallCheck } from "@t3tools/provider-core/server/ToolCallPolicy";

/** The input title T3's Pi extension asks with to have a tool call checked before Pi runs it. */
export const PI_TOOL_CALL_CHECK_TITLE = "t3:tool-call-check";
export const T3_PI_TOOL_GUARDS_ENV = "T3_PI_TOOL_GUARDS";

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

// Pi's edit takes one oldText/newText pair or a list of them.
const editedText = (input: Record<string, unknown>): string => {
  const edits = Array.isArray(input.edits) ? input.edits.map(record) : [input];
  return edits.flatMap((edit) => text(edit.newText) ?? text(edit.new_string) ?? []).join("\n");
};

/**
 * A Pi tool call as T3 Code's tool call guards read it: Pi's built-in tools mapped to Claude
 * Code's names and inputs, so the same guards check every agent. Any other tool keeps Pi's name
 * and input.
 */
export function piToolCallCheck(
  call: {
    readonly toolName: string;
    readonly toolCallId?: string | undefined;
    readonly input: unknown;
  },
  thread: {
    readonly threadId: string;
    readonly provider: string;
    readonly sessionId: string;
    readonly cwd: string | undefined;
  },
): ToolCallCheck {
  const input = record(call.input);
  const path = text(input.path) ?? text(input.file_path);
  const base = {
    hook_event_name: "PreToolUse",
    thread_id: thread.threadId,
    provider: thread.provider,
    session_id: thread.sessionId,
    cwd: thread.cwd,
    ...(call.toolCallId === undefined ? {} : { tool_use_id: call.toolCallId }),
  };
  switch (call.toolName) {
    case "bash":
      return {
        ...base,
        tool_name: "Bash",
        tool_input: { ...input, command: text(input.command) ?? "" },
      };
    case "read":
      return { ...base, tool_name: "Read", tool_input: { ...input, file_path: path } };
    case "write":
      return {
        ...base,
        tool_name: "Write",
        tool_input: { ...input, file_path: path, content: text(input.content) ?? "" },
      };
    case "edit":
      return {
        ...base,
        tool_name: "Edit",
        tool_input: { ...input, file_path: path, new_string: editedText(input) },
      };
    default:
      return { ...base, tool_name: call.toolName, tool_input: call.input };
  }
}
