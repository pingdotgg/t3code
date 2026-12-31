import type {
  OrchestrationV2PlanStep,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { mcpToolPresentation } from "@t3tools/provider-core/server/mcpToolPresentation";
import { formatReadToolLabel, formatSearchToolLabel } from "@t3tools/shared/toolActivity";
import { viewedImagePreviewPath } from "@t3tools/shared/mediaPreview";

import type { CopilotEventOf, CopilotTodo } from "./sdk.ts";

type ToolStart = CopilotEventOf<"tool.execution_start">["data"];
type ToolComplete = CopilotEventOf<"tool.execution_complete">["data"];

export interface CopilotToolCall {
  readonly start: ToolStart;
  readonly complete?: ToolComplete | undefined;
  readonly proposedDiff?: string | undefined;
  /** Output streamed before the tool finished. */
  readonly streamedOutput: string;
}

const SHELL_TOOLS = new Set(["bash", "powershell", "shell", "local_shell"]);
const EDIT_TOOLS = new Set(["create", "edit", "write", "str_replace", "apply_patch"]);
const SEARCH_TOOLS = new Set(["glob", "grep", "rg"]);
const WEB_TOOLS = new Set(["web_fetch", "web_search"]);
// T3 shows these as a question, a proposed plan and the run itself.
const HIDDEN_TOOLS = new Set(["ask_user", "exit_plan_mode", "report_intent", "task_complete"]);
const PLAN_FILE = /[\\/]session-state[\\/][^\\/]+[\\/]plan\.md$/u;

const isShellTool = (toolName: string) => SHELL_TOOLS.has(toolName);

const record = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : {};

const nonBlank = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;

/** Copilot keeps its todo list in a session database, which T3 shows as a task list instead. */
const isTodoQuery = (start: ToolStart) =>
  start.toolName === "sql" && /\btodo(?:s|_deps)\b/iu.test(String(record(start.arguments).query));

/** Drops the shell bookkeeping Copilot appends for the model. */
const withoutShellMarkers = (output: string) =>
  output.replace(
    /\n?<(?:shellId: \S+ completed with exit code -?\d+|command (?:with|started) [^>]*)>\s*$/u,
    "",
  );

export const copilotSavedImages = ({ result }: ToolComplete): ReadonlyArray<string> => {
  const { images } = record(record(result?.structuredContent).imageGeneration);
  return Array.isArray(images)
    ? images.flatMap((image) => nonBlank(record(image).savedPath) ?? [])
    : [];
};

/** The shell a command goes on running in after its call has returned. */
export const copilotBackgroundShell = (complete: ToolComplete): string | undefined =>
  complete.success && complete.shellExecution === undefined
    ? nonBlank(record(complete.result?.structuredContent).shellId)
    : undefined;

/** Copilot saves long output to a file and answers with only its start. */
const truncatedOutput = ({ complete, streamedOutput }: CopilotToolCall) => {
  const exit = complete?.result?.contents?.find((block) => block.type === "shell_exit");
  return exit?.type === "shell_exit" && exit.outputTruncated === true
    ? { output: streamedOutput || (exit.outputPreview ?? ""), path: exit.outputFilePath ?? null }
    : undefined;
};

export function copilotToolFailed({ complete }: CopilotToolCall): boolean {
  if (complete === undefined) return false;
  return !complete.success || (complete.shellExecution?.exitCode ?? 0) !== 0;
}

function outputText({ complete, streamedOutput }: CopilotToolCall): string {
  const text = complete?.result?.content ?? complete?.error?.message;
  return text === undefined || text.trim().length === 0 ? streamedOutput : text;
}

function diffCounts(diff: string) {
  let additions = 0;
  let deletions = 0;
  let inHunk = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) inHunk = false;
    else if (line.startsWith("@@")) inHunk = true;
    else if (inHunk && line.startsWith("+")) additions += 1;
    else if (inHunk && line.startsWith("-")) deletions += 1;
  }
  return { additions, deletions };
}

const fileOperation = (kind: string) =>
  kind === "create" || kind === "delete" ? kind : ("edit" as const);

const patchFile = (patch: unknown) =>
  typeof patch === "string"
    ? /^\*\*\* (?:Add|Update|Delete) File: (.+)$/mu.exec(patch)?.[1]
    : undefined;

const toolPath = ({ arguments: input }: ToolStart) => {
  const args = record(input);
  return nonBlank(args.path) ?? patchFile(input) ?? patchFile(args.patch ?? args.input);
};

export const isHiddenTool = (start: ToolStart) =>
  start.mcpServerName === undefined &&
  (HIDDEN_TOOLS.has(start.toolName) || isTodoQuery(start) || PLAN_FILE.test(toolPath(start) ?? ""));

export type CopilotItemBase = Pick<
  Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>,
  | "id"
  | "threadId"
  | "runId"
  | "nodeId"
  | "providerThreadId"
  | "providerTurnId"
  | "nativeItemRef"
  | "parentItemId"
  | "ordinal"
  | "status"
  | "title"
  | "startedAt"
  | "completedAt"
  | "updatedAt"
>;

export function copilotToolItem(
  base: CopilotItemBase,
  tool: CopilotToolCall,
): OrchestrationV2TurnItem {
  const { start, complete } = tool;
  const args = record(start.arguments);
  const text = outputText(tool);
  const edits = complete?.fileEdits ?? [];
  if (start.mcpServerName !== undefined) {
    const toolName = start.mcpToolName ?? start.toolName;
    return {
      ...base,
      type: "dynamic_tool",
      ...mcpToolPresentation({
        serverName: start.mcpServerName,
        toolName,
        serverDisplayName: start.mcpServerDisplayName,
      }),
      toolName: `mcp__${start.mcpServerName}__${toolName}`,
      input: args,
      ...(complete === undefined
        ? {}
        : {
            output:
              complete.result?.contents === undefined
                ? text
                : {
                    content: complete.result.contents,
                    ...(complete.result.structuredContent === undefined
                      ? {}
                      : { structuredContent: complete.result.structuredContent }),
                  },
          }),
    };
  }
  if (isShellTool(start.toolName)) {
    const truncated = truncatedOutput(tool);
    const output = truncated?.output ?? withoutShellMarkers(text);
    const description = nonBlank(args.description);
    return {
      ...base,
      type: "command_execution",
      input: typeof args.command === "string" ? args.command : "",
      ...(description === undefined ? {} : { description }),
      ...(output.length === 0 ? {} : { output }),
      ...(truncated === undefined ? {} : { savedOutputPath: truncated.path }),
      ...(complete?.shellExecution?.exitCode === undefined
        ? {}
        : { exitCode: complete.shellExecution.exitCode }),
    };
  }
  if (EDIT_TOOLS.has(start.toolName) || edits.length > 0) {
    const diff = (
      complete === undefined
        ? tool.proposedDiff
        : complete.success
          ? complete.result?.detailedContent
          : undefined
    )?.trim();
    const operation =
      edits.length === 1
        ? edits[0]?.kind
        : start.toolName === "create"
          ? "create"
          : start.toolName === "edit"
            ? "edit"
            : undefined;
    return {
      ...base,
      type: "file_change",
      fileName: nonBlank(edits[0]?.path) ?? toolPath(start) ?? start.toolName,
      ...(operation === undefined ? {} : { operation: fileOperation(operation) }),
      ...(edits.length > 1
        ? { changes: edits.map(({ kind, path }) => ({ operation: fileOperation(kind), path })) }
        : {}),
      ...(diff?.startsWith("diff --git ")
        ? { ...diffCounts(diff), diffStr: diff }
        : complete?.success === false && text.trim().length > 0
          ? { diffStr: text }
          : {}),
      ...(start.toolName === "create" && typeof args.file_text === "string"
        ? { newStr: args.file_text }
        : {}),
    };
  }
  if (SEARCH_TOOLS.has(start.toolName)) {
    const pattern = nonBlank(args.pattern);
    return {
      ...base,
      title:
        formatSearchToolLabel({ input: args, ...(pattern === undefined ? {} : { pattern }) }) ??
        null,
      type: "file_search",
      ...(pattern === undefined ? {} : { pattern }),
      ...(complete === undefined || text.trim().length === 0
        ? {}
        : { results: [{ fileName: nonBlank(args.path) ?? ".", preview: text }] }),
    };
  }
  if (WEB_TOOLS.has(start.toolName)) {
    const url = nonBlank(args.url);
    const pattern = url ?? nonBlank(args.query);
    return {
      ...base,
      type: "web_search",
      ...(pattern === undefined ? {} : { patterns: [pattern] }),
      ...(complete === undefined || text.trim().length === 0
        ? {}
        : { results: [{ ...(url === undefined ? {} : { url }), snippet: text }] }),
    };
  }
  const readPath = start.toolName === "view" ? nonBlank(args.path) : undefined;
  const viewedImagePath = viewedImagePreviewPath(readPath);
  return {
    ...base,
    title: readPath === undefined ? (start.toolTitle ?? null) : formatReadToolLabel(readPath),
    type: "dynamic_tool",
    toolName: readPath === undefined ? start.toolName : "Read",
    input: start.arguments ?? {},
    ...(complete === undefined ? {} : { output: text }),
    ...(viewedImagePath === undefined ? {} : { viewedImagePath }),
  };
}

export const copilotTodoSteps = (
  todos: ReadonlyArray<CopilotTodo>,
): ReadonlyArray<OrchestrationV2PlanStep> =>
  todos.flatMap((todo, index) => {
    const text = nonBlank(todo.title) ?? nonBlank(todo.description);
    return text === undefined
      ? []
      : [
          {
            id: nonBlank(todo.id) ?? `todo-${index + 1}`,
            text,
            status:
              todo.status === "in_progress"
                ? ("running" as const)
                : todo.status === "done" || todo.status === "completed"
                  ? ("completed" as const)
                  : ("pending" as const),
          },
        ];
  });
