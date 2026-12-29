import { resolveT3McpToolId, T3_MCP_TOOL_NAMES } from "@t3tools/shared/t3McpToolPresentation";

/**
 * Provider tools that reach T3 Code as a generic tool call. A tool with its own kind, such as a
 * shell command or a file edit, is counted by that kind. The list is closed, and ingest keeps
 * the same one.
 */
const BUILT_IN_TOOL_NAMES = [
  "Read",
  "Glob",
  "Grep",
  "LS",
  "Skill",
  "ToolSearch",
  "Task",
  "Agent",
  "TaskOutput",
  "TaskStop",
  "TodoWrite",
  "NotebookEdit",
  "WebFetch",
  "SendMessage",
  "StructuredOutput",
  "AskUserQuestion",
  "EnterPlanMode",
  "ExitPlanMode",
  "Monitor",
  "read_file",
  "list_dir",
  "grep_files",
  "search",
  "view_image",
  "update_plan",
  "apply_patch",
  "read_skill",
] as const;

/** Counts every tool outside the closed list: an MCP server's tool or a custom tool. */
const OTHER_TOOL = "other";
const MAX_TOOL_NAME_KEYS = 24;
const BUILT_IN: ReadonlySet<string> = new Set(BUILT_IN_TOOL_NAMES);

/** Every key `toolNameCounts` can hold. T3 Code's own MCP tools carry the `t3.` prefix. */
export const TOOL_NAME_KEYS: ReadonlySet<string> = new Set([
  ...BUILT_IN_TOOL_NAMES,
  ...Array.from(T3_MCP_TOOL_NAMES, (tool) => `t3.${tool}`),
  OTHER_TOOL,
]);

/** The key a generic tool call is counted under. Never an MCP server or a custom tool name. */
export function toolNameKey(toolName: string | null): string {
  if (toolName !== null && BUILT_IN.has(toolName)) return toolName;
  const t3Tool = resolveT3McpToolId(toolName);
  return t3Tool === null ? OTHER_TOOL : `t3.${t3Tool}`;
}

/** Counts by key for one turn. The most used keys stay, and the rest go to `other`. */
export function countToolNames(keys: Iterable<string>): Readonly<Record<string, number>> {
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  const ranked = [...counts].toSorted(([, left], [, right]) => right - left);
  const kept = new Map(ranked.slice(0, MAX_TOOL_NAME_KEYS - 1));
  const rest = ranked.slice(MAX_TOOL_NAME_KEYS - 1).reduce((sum, [, count]) => sum + count, 0);
  if (rest > 0) kept.set(OTHER_TOOL, (kept.get(OTHER_TOOL) ?? 0) + rest);
  return Object.fromEntries(kept);
}
