import {
  type AssetResource,
  EnvironmentId,
  type OrchestrationV2FileSearchResult,
  type OrchestrationV2ThreadReference,
  type OrchestrationV2TurnItem,
  ThreadId,
} from "@t3tools/contracts";
import { commandItemOutput } from "@t3tools/shared/commandOutput";
import { MCP_APP_OUTPUT_KEY } from "@t3tools/shared/mcpApp";
import { viewedImagePreviewPath } from "@t3tools/shared/mediaPreview";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import { replaceThreadLinks, threadLinkCandidates } from "@t3tools/shared/threadLinks";
import {
  compactDynamicToolOutput,
  mcpToolResultOutput,
  THREAD_ACTION_TOOLS,
  toolOutputImageBlocks,
  toolOutputImages,
} from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";

const MAX_TEXT_BLOCK_DEPTH = 4;

/** The environment `markdown`'s link to `threadId` names, if it names one. */
function threadLinkEnvironment(
  markdown: string | undefined,
  threadId: ThreadId,
  sourceEnvironmentId: EnvironmentId,
): EnvironmentId | null {
  let environmentId: EnvironmentId | null = null;
  replaceThreadLinks(markdown ?? "", (link) => {
    if (
      link.environmentId !== null &&
      threadLinkCandidates(link, sourceEnvironmentId).some((ref) => ref.threadId === threadId)
    ) {
      environmentId ??= link.environmentId;
    }
    return undefined;
  });
  return environmentId;
}

/** The other thread a finished tool call wrote to, launched or stopped. */
export function threadActionReference(
  item: OrchestrationV2TurnItem | undefined,
  sourceEnvironmentId: EnvironmentId,
): OrchestrationV2ThreadReference | null {
  if (item?.type !== "dynamic_tool" || item.status !== "completed") return null;
  const tool = resolveT3McpToolId(item.toolName) ?? "";
  if (!THREAD_ACTION_TOOLS.has(tool)) return null;
  const output = compactDynamicToolOutput(item.output, item.toolName);
  if (output?.isError || output?.threadId === undefined) return null;
  const threadId = ThreadId.make(output.threadId);
  const input = isRecord(item.input) ? item.input : undefined;
  const args = isRecord(input?.args) ? input.args : input;
  const named = typeof args?.environmentId === "string" ? args.environmentId.trim() : "";
  // An older server returns no link, and a long input is cut down to a summary without the
  // environment. Attachments only go to threads here.
  if (
    !named &&
    output.link === undefined &&
    input?.truncated === true &&
    tool !== "t3_thread_send_attachments"
  ) {
    return null;
  }
  const environmentId = named
    ? EnvironmentId.make(named)
    : (threadLinkEnvironment(output.link, threadId, sourceEnvironmentId) ?? sourceEnvironmentId);
  // Attachments sent without a target go to the calling thread itself.
  if (threadId === item.threadId && environmentId === sourceEnvironmentId) return null;
  return { threadId, environmentId };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSummarizedValue(value: unknown): boolean {
  return isRecord(value) && value.truncated === true && typeof value.summary === "string";
}

function textFromBlocks(
  value: unknown,
  depth: number,
  imageBlocks: ReadonlyArray<unknown>,
): string | null {
  if (depth > MAX_TEXT_BLOCK_DEPTH) return null;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const parts = value.map((block) => textFromBlocks(block, depth + 1, imageBlocks));
    return parts.every((part) => part !== null)
      ? parts.filter((part) => part !== "").join("\n")
      : null;
  }
  if (!isRecord(value)) return null;
  if (value.type === "text" && typeof value.text === "string") return value.text;
  // ACP tool calls wrap each content block in a `content` entry.
  if (value.type === "content" && isRecord(value.content)) {
    return textFromBlocks(value.content, depth + 1, imageBlocks);
  }
  if (value.type === "image") return imageBlocks.includes(value) ? "" : "[image]";
  if (value.type === "resource_link" && typeof value.uri === "string") return value.uri;
  if (value.type === "resource" && isRecord(value.resource)) {
    const resource = value.resource;
    if (typeof resource.text === "string") return resource.text;
    if (typeof resource.uri === "string") return resource.uri;
  }
  const keys = Object.keys(value).filter(
    (key) => key !== "isError" && key !== "is_error" && key !== "_meta",
  );
  if (keys.length === 1 && keys[0] === "content")
    return textFromBlocks(value.content, depth + 1, imageBlocks);
  if (keys.length === 2 && keys.includes("content") && keys.includes("structuredContent")) {
    const text = textFromBlocks(value.content, depth + 1, imageBlocks);
    const images = Array.isArray(value.content)
      ? value.content.filter((block) => isRecord(block) && block.type === "image")
      : [];
    const structured = formatJsonValue(value.structuredContent);
    if (structured !== null && (images.length > 0 || !text?.trim())) {
      const markers = textFromBlocks(images, depth + 1, imageBlocks);
      return [structured, markers].filter(Boolean).join("\n");
    }
    return text;
  }
  return null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function isJsonToolText(text: string): boolean {
  if (parseJson(text) !== undefined) return true;
  const trimmed = text.trim();
  if (!/^[[{"\dntf-]/.test(trimmed)) return false;
  const documents = trimmed.split(/\n\s*\n/);
  if (documents.length > 1 && documents.every((document) => parseJson(document) !== undefined)) {
    return true;
  }
  return trimmed
    .split(/\n\s*/)
    .every((line) => /^[[{]/.test(line) && parseJson(line) !== undefined);
}

// Strings match whole so numbers inside them are skipped. Scan only parsed JSON: every string closes.
const JSON_STRING_OR_NUMBER = /"(?:[^"\\]|\\.)*"|(-?\d+(?:\.\d+)?)(?:[eE][+-]?\d+)?/g;

/** Keep raw JSON when numbers are unsafe integers, overflow, or underflow to zero. */
function hasLossyJsonNumber(json: string): boolean {
  for (const [token, mantissa] of json.matchAll(JSON_STRING_OR_NUMBER)) {
    if (mantissa === undefined) continue;
    const value = Number(token);
    if (
      !Number.isFinite(value) ||
      (Number.isInteger(value) && !Number.isSafeInteger(value)) ||
      (value === 0 && /[1-9]/.test(mantissa))
    ) {
      return true;
    }
  }
  return false;
}

function prettyJsonText(text: string): string {
  const trimmed = text.trim();
  if (!/^[[{]/.test(trimmed)) return text;
  const whole = parseJson(trimmed);
  if (whole !== undefined) {
    return hasLossyJsonNumber(trimmed) ? text : JSON.stringify(whole, null, 2);
  }
  const documents: unknown[] = [];
  for (const line of trimmed.split("\n")) {
    if (!line.trim()) continue;
    const document = parseJson(line.trim());
    if (document === undefined) return text;
    documents.push(document);
  }
  if (hasLossyJsonNumber(trimmed)) return text;
  return documents.map((document) => JSON.stringify(document, null, 2)).join("\n\n");
}

function formatJsonValue(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" && !value.trim()) return null;
  let json: string | undefined;
  try {
    json = JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
  if (json === undefined || json === "{}" || json === "[]") return null;
  return json;
}

function formatToolValue(
  value: unknown,
  hasImagePreview = false,
  previewedImageBlocks = toolOutputImageBlocks(value),
): string | null {
  if (value === undefined || value === null) return null;
  if (hasImagePreview && isRecord(value)) {
    if (value.type === "image") return null;
    // Claude pairs a structured Read image with the tool_result blocks it came from.
    if (isRecord(value.structuredContent) && value.structuredContent.type === "image") {
      return formatToolValue(value.content, true, previewedImageBlocks);
    }
  }
  const text = textFromBlocks(value, 0, previewedImageBlocks);
  if (text !== null) return text.trim() ? prettyJsonText(text) : null;
  return formatJsonValue(value);
}

export function toolCallLines(input: {
  readonly command?: string | undefined;
  readonly args?: unknown;
}): {
  readonly command: string | null;
  readonly args: ReadonlyArray<readonly [string, string]> | null;
  readonly argsText: string | null;
} {
  if (input.command !== undefined) {
    const command = input.command.trim();
    return { command: command || null, args: null, argsText: null };
  }
  const args = input.args;
  if (isRecord(args) && !isSummarizedValue(args)) {
    const entries = Object.entries(args).flatMap(
      ([key, value]): Array<readonly [string, string]> => {
        if (value === undefined) return [];
        // An empty string or null can be the point of a call (a clear or reset), so show it.
        return [
          [
            key,
            typeof value === "string" && value !== ""
              ? value
              : (JSON.stringify(value) ?? String(value)),
          ],
        ];
      },
    );
    return { command: null, args: entries.length > 0 ? entries : null, argsText: null };
  }
  return { command: null, args: null, argsText: formatToolValue(args) };
}

function toolCallHasLines(lines: ReturnType<typeof toolCallLines>): boolean {
  return lines.command !== null || lines.args !== null || lines.argsText !== null;
}

const LIVE_TURN_ITEM_STATUSES: ReadonlySet<OrchestrationV2TurnItem["status"]> = new Set([
  "idle",
  "pending",
  "running",
  "waiting",
]);

/**
 * A running item keeps one key, so an open row fetches once while it streams and
 * again when it finishes, not on every update.
 */
export function turnItemDetailRevision(item: OrchestrationV2TurnItem): string {
  return LIVE_TURN_ITEM_STATUSES.has(item.status) ? "live" : DateTime.formatIso(item.updatedAt);
}

export function turnItemNeedsDetailFetch(item: OrchestrationV2TurnItem): boolean {
  switch (item.type) {
    case "reasoning":
      return item.textOmitted === true;
    case "subagent":
      return item.promptOmitted === true || item.resultOmitted === true;
    case "checkpoint":
      return item.filesOmitted === true;
    case "command_execution":
      return item.outputOmitted === true;
    case "dynamic_tool":
      return item.outputOmitted === true || isSummarizedValue(item.input);
    default:
      return false;
  }
}

// App calls store the provider result beside the app reference; its images get no preview.
function dynamicToolOutputText(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>,
): string | null {
  const output = item.output;
  if (!isRecord(output) || !(MCP_APP_OUTPUT_KEY in output) || !("result" in output)) {
    return formatToolValue(output, viewedImagePreviewPath(item.viewedImagePath) !== undefined);
  }
  const result = output.result;
  return formatToolValue(isRecord(result) ? mcpToolResultOutput(result) : result, false, []);
}

export interface FileSearchResultGroup {
  readonly fileName: string;
  readonly results: ReadonlyArray<OrchestrationV2FileSearchResult>;
}

/** Results under one heading per file, in first-seen order, the way `rg --heading` prints them. */
export function groupFileSearchResults(
  results: ReadonlyArray<OrchestrationV2FileSearchResult>,
): ReadonlyArray<FileSearchResultGroup> {
  const groups = new Map<string, OrchestrationV2FileSearchResult[]>();
  for (const result of results) {
    const group = groups.get(result.fileName);
    if (group) group.push(result);
    else groups.set(result.fileName, [result]);
  }
  return Array.from(groups, ([fileName, grouped]) => ({ fileName, results: grouped }));
}

function fileSearchResultsText(results: ReadonlyArray<OrchestrationV2FileSearchResult>): string {
  const groups = groupFileSearchResults(results).map((group) => [
    group.fileName,
    ...group.results.flatMap((result) => {
      const preview = result.preview?.trimEnd() ?? "";
      if (result.line === undefined) return preview.trim() ? [preview] : [];
      const position = `${result.line}${result.column === undefined ? "" : `:${result.column}`}`;
      return [`${position}: ${preview}`.trimEnd()];
    }),
  ]);
  // A plain file list stays one path per line; files with matches get a blank line between them.
  return groups.every((lines) => lines.length === 1)
    ? groups.map(([fileName]) => fileName).join("\n")
    : groups.map((lines) => lines.join("\n")).join("\n\n");
}

export function turnItemOutputText(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "command_execution": {
      const output = commandItemOutput(item);
      return output?.trim() ? output : null;
    }
    case "dynamic_tool":
      return item.outputOmitted === true ? null : dynamicToolOutputText(item);
    case "file_search":
      return item.results?.length ? fileSearchResultsText(item.results) : null;
    case "web_search":
      return item.results?.length
        ? item.results
            .map((result) =>
              [
                result.title?.trim() || result.url,
                result.title ? result.url : undefined,
                result.snippet?.trim(),
              ]
                .filter(Boolean)
                .join("\n"),
            )
            .join("\n\n")
        : null;
    default:
      return null;
  }
}

export function turnItemOutputImages(
  item: OrchestrationV2TurnItem,
): ReadonlyArray<Extract<AssetResource, { readonly _tag: "tool-output-image" }>> {
  if (
    item.type !== "dynamic_tool" ||
    item.outputOmitted === true ||
    viewedImagePreviewPath(item.viewedImagePath) !== undefined
  ) {
    return [];
  }
  return toolOutputImages(item.output).map((_, index) => ({
    _tag: "tool-output-image",
    threadId: item.threadId,
    itemId: item.id,
    index,
  }));
}

export function turnItemHasDetail(item: OrchestrationV2TurnItem): boolean {
  switch (item.type) {
    case "reasoning":
      return item.text.trim().length > 0 || item.textOmitted === true;
    case "command_execution":
      return (
        toolCallLines({ command: item.input }).command !== null ||
        item.outputOmitted === true ||
        Boolean(item.output?.trim()) ||
        (item.exitCode !== undefined && item.exitCode !== 0)
      );
    case "file_change":
    case "checkpoint":
    case "fork":
    case "handoff":
      return true;
    case "file_search":
      return (item.results?.length ?? 0) > 0 || Boolean(item.pattern?.trim());
    case "web_search":
      return (item.results?.length ?? 0) > 0 || (item.patterns?.length ?? 0) > 0;
    case "dynamic_tool":
      return item.outputOmitted === true || toolCallHasLines(toolCallLines({ args: item.input }));
    case "approval_request":
      return Boolean(item.prompt?.trim());
    case "user_input_request":
      return item.questions.length > 0;
    case "notification":
      return Boolean(item.detail?.trim());
    case "system_notice":
      return item.message.trim().length > 0;
    case "error":
      return item.failure.message.trim().length > 0;
    case "proposed_plan":
      return item.markdown.trim().length > 0;
    case "todo_list":
      return item.steps.length > 0;
    case "subagent":
      return (
        item.childThreadId !== null || item.promptOmitted === true || item.resultOmitted === true
      );
    default:
      return false;
  }
}
