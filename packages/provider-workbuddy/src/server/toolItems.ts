import type {
  OrchestrationV2TurnItem,
  ToolActivityIcon,
  ToolActivitySource,
} from "@t3tools/contracts";
import { parseGrepOutput } from "@t3tools/shared/grepOutput";
import { formatReadToolLabel, formatSearchToolLabel } from "@t3tools/shared/toolActivity";
import { mcpToolPresentation } from "@t3tools/provider-core/server/mcpToolPresentation";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";

const SEARCH_PREVIEW_MAX_CHARS = 8_000;

export type WorkBuddyToolItemBase = Omit<
  Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>,
  "type" | "toolName" | "input" | "output"
>;

export type WorkBuddyToolProjectionKind =
  | "command_execution"
  | "file_change"
  | "file_search"
  | "web_search"
  | "dynamic_tool";

export function workBuddyToolProjectionKind(toolName: string): WorkBuddyToolProjectionKind {
  if (toolName.startsWith("mcp__") || resolveT3McpToolId(toolName) !== null) {
    return "dynamic_tool";
  }
  const normalized = toolName.toLowerCase();
  if (
    normalized === "bash" ||
    normalized === "shell" ||
    normalized === "execute_command" ||
    normalized === "run_command"
  ) {
    return "command_execution";
  }
  if (
    normalized === "edit" ||
    normalized === "multiedit" ||
    normalized === "write" ||
    normalized === "notebookedit" ||
    normalized === "replace_file_content" ||
    normalized === "write_to_file"
  ) {
    return "file_change";
  }
  if (normalized === "glob" || normalized === "grep" || normalized === "find_by_name") {
    return "file_search";
  }
  if (normalized === "websearch" || normalized === "webfetch" || normalized === "web_search") {
    return "web_search";
  }
  return "dynamic_tool";
}

function recordString(
  input: Record<string, unknown>,
  ...keys: ReadonlyArray<string>
): string | undefined {
  for (const key of keys) {
    const value = input[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}

function recordText(
  input: Record<string, unknown>,
  ...keys: ReadonlyArray<string>
): string | undefined {
  for (const key of keys) {
    const value = input[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

function stableJson(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function extractWorkBuddyToolResultText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) {
    return content === undefined || content === null ? undefined : stableJson(content);
  }
  const parts: Array<string> = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
      continue;
    }
    if (typeof block === "object" && block !== null) {
      const record = block as Record<string, unknown>;
      if (record.type === "text" && typeof record.text === "string") {
        parts.push(record.text);
      } else {
        parts.push(stableJson(record));
      }
    }
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

export function workBuddyToolTitle(
  toolName: string,
  input: Record<string, unknown>,
): {
  readonly title: string | null;
  readonly toolIcon?: ToolActivityIcon;
  readonly toolSource?: ToolActivitySource;
} {
  if (toolName.startsWith("mcp__") || resolveT3McpToolId(toolName) !== null) {
    const presentation = mcpToolPresentation({ toolName });
    return {
      title: presentation.title ?? toolName,
      ...(presentation.toolIcon ? { toolIcon: presentation.toolIcon } : {}),
      ...(presentation.toolSource ? { toolSource: presentation.toolSource } : {}),
    };
  }
  const normalized = toolName.toLowerCase();
  if (normalized === "read" || normalized === "read_file") {
    const path = recordString(input, "file_path", "filePath", "path", "file");
    return { title: path ? (formatReadToolLabel(path) ?? "Read") : "Read" };
  }
  if (normalized === "bash" || normalized === "shell") {
    const description = recordString(input, "description");
    return { title: description ?? "Run command" };
  }
  if (normalized === "edit" || normalized === "multiedit" || normalized === "write") {
    const path = recordString(input, "file_path", "filePath", "path");
    return { title: path ?? toolName };
  }
  if (normalized === "glob" || normalized === "grep") {
    const pattern = recordString(input, "pattern", "query", "path", "file_path");
    return {
      title:
        formatSearchToolLabel({ input, ...(pattern ? { pattern } : {}) }) ?? pattern ?? toolName,
    };
  }
  return { title: toolName };
}

export function workBuddyToolTurnItem(
  base: WorkBuddyToolItemBase,
  tool: {
    readonly name: string;
    readonly input: Record<string, unknown>;
    readonly output?: string | undefined;
    readonly exitCode?: number | undefined;
  },
): OrchestrationV2TurnItem {
  const { name, input, output } = tool;
  const presentation = workBuddyToolTitle(name, input);
  const itemBase: WorkBuddyToolItemBase = {
    ...base,
    title: presentation.title ?? base.title,
    ...(presentation.toolIcon ? { toolIcon: presentation.toolIcon } : {}),
    ...(presentation.toolSource ? { toolSource: presentation.toolSource } : {}),
  };

  switch (workBuddyToolProjectionKind(name)) {
    case "command_execution":
      return {
        ...itemBase,
        type: "command_execution",
        input: recordString(input, "command", "cmd") ?? stableJson(input),
        ...(output !== undefined ? { output } : {}),
        ...(tool.exitCode !== undefined ? { exitCode: tool.exitCode } : {}),
      };

    case "file_change": {
      const oldStr = recordText(input, "old_string", "oldString", "oldText");
      const newStr = recordText(input, "new_string", "newString", "content", "newText");
      return {
        ...itemBase,
        type: "file_change",
        fileName: recordString(input, "file_path", "filePath", "path", "file") ?? name,
        ...(oldStr !== undefined ? { oldStr } : {}),
        ...(newStr !== undefined ? { newStr } : {}),
        ...(base.status === "failed" && output?.trim() ? { diffStr: output } : {}),
      };
    }

    case "file_search": {
      const pattern = recordString(input, "pattern", "query", "path", "file_path");
      const searchRoot = (recordString(input, "path", "file_path", "filePath") ?? pattern)?.trim();
      return {
        ...itemBase,
        type: "file_search",
        ...(pattern !== undefined ? { pattern } : {}),
        ...(output?.trim() && searchRoot
          ? {
              results: [
                ...(parseGrepOutput(output, searchRoot) ?? [
                  { fileName: searchRoot, preview: output.slice(0, SEARCH_PREVIEW_MAX_CHARS) },
                ]),
              ],
            }
          : {}),
      };
    }

    case "web_search": {
      const pattern = recordString(input, "query", "url", "pattern");
      const url = recordString(input, "url")?.trim();
      return {
        ...itemBase,
        type: "web_search",
        ...(pattern !== undefined ? { patterns: [pattern] } : {}),
        ...(output?.trim()
          ? {
              results: [
                {
                  ...(url ? { url } : {}),
                  snippet: output.slice(0, SEARCH_PREVIEW_MAX_CHARS),
                },
              ],
            }
          : {}),
      };
    }

    case "dynamic_tool":
      return {
        ...itemBase,
        type: "dynamic_tool",
        toolName: name,
        input,
        ...(output !== undefined ? { output } : {}),
      };
  }
}
