import type {
  OrchestrationV2FileChangeDetail,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { parseGrepOutput } from "@t3tools/shared/grepOutput";
import { HTML_RENDER_TOOL_NAME } from "@t3tools/shared/htmlRender";
import { normalizeFileMetadataPath } from "@t3tools/shared/path";
import {
  commandDescription,
  dynamicToolTargetTitle,
  formatReadToolLabel,
  formatSearchToolLabel,
} from "@t3tools/shared/toolActivity";
import {
  MAX_TOOL_OUTPUT_IMAGES,
  readToolOutputImage,
  SEND_TO_USER_TOOL_NAME,
  sentMessageFromToolItem,
  type ToolOutputImage,
} from "@t3tools/shared/toolOutput";
import { localToolPath, parsePatchTargets } from "@t3tools/shared/toolTargets";

export function openCodeToolOutput(
  output: string | undefined,
  files: ReadonlyArray<{ readonly uri: string; readonly mime: string }> = [],
) {
  const images: Array<ToolOutputImage & { type: "image" }> = [];
  for (const file of files) {
    const match = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(file.uri);
    if (match?.[1]?.toLowerCase() !== file.mime.toLowerCase()) continue;
    const image = readToolOutputImage({ type: "image", mimeType: file.mime, data: match?.[2] });
    if (image === null) continue;
    images.push({ type: "image", ...image });
    if (images.length === MAX_TOOL_OUTPUT_IMAGES) break;
  }
  return images.length === 0
    ? output
    : { content: [...(output ? [{ type: "text", text: output }] : []), ...images] };
}

// Search results stay on the timeline wire, so keep their text a preview.
const SEARCH_PREVIEW_MAX_CHARS = 8_000;

const searchPreview = (output: string) =>
  output.slice(
    0,
    splitsSurrogatePair(output, SEARCH_PREVIEW_MAX_CHARS)
      ? SEARCH_PREVIEW_MAX_CHARS - 1
      : SEARCH_PREVIEW_MAX_CHARS,
  );

type ToolItemBase = Omit<
  Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>,
  "type" | "toolName" | "input" | "output"
>;

function openCodeToolProjectionKind(
  toolName: string,
): "command_execution" | "file_change" | "file_search" | "web_search" | "dynamic_tool" {
  // OpenCode also exposes MCP tools as server_tool, without a reserved prefix.
  switch (toolName) {
    case "bash":
    case "shell":
      return "command_execution";
    case "edit":
    case "write":
    case "patch":
    case "apply_patch":
      return "file_change";
    case "webfetch":
    case "websearch":
    case "codesearch":
    case "code_search":
      return "web_search";
    case "grep":
    case "glob":
    case "lsp":
      return "file_search";
    default:
      return "dynamic_tool";
  }
}

function recordString(input: unknown, ...keys: ReadonlyArray<string>): string | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  for (const key of keys) {
    const value = (input as Record<string, unknown>)[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}

function recordText(input: Record<string, unknown>, ...keys: ReadonlyArray<string>) {
  for (const key of keys) {
    const value = input[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

function openCodeFileOperation(status: string | undefined) {
  switch (status) {
    case "add":
    case "added":
      return "create" as const;
    case "modified":
      return "edit" as const;
    case "delete":
    case "deleted":
      return "delete" as const;
    case "move":
      return "move" as const;
  }
}

// For calls without a file status, as in OpenCode 1. There an `edit` without `oldString` may create
// or overwrite the file, so it stays unknown.
function statuslessFileOperation(
  toolName: string,
  input: Record<string, unknown>,
  completedMetadata: unknown,
) {
  if (toolName === "edit") return recordText(input, "oldString") ? "edit" : undefined;
  if (toolName !== "write") return undefined;
  const exists = (completedMetadata as { readonly exists?: unknown } | null | undefined)?.exists;
  return typeof exists === "boolean" ? (exists ? "edit" : "create") : undefined;
}

function openCodeFilePatches(name: string, input: Record<string, unknown>, metadata: unknown) {
  const isPatch = name === "patch" || name === "apply_patch";
  const files = (metadata as { readonly files?: unknown } | null | undefined)?.files;
  const targets = isPatch ? parsePatchTargets(input.patchText) : undefined;
  if (!Array.isArray(files) || !files.length) {
    const path = recordString(input, "filePath", "path", "file");
    if (path !== undefined) {
      const fileName = localToolPath(path);
      return fileName ? { fileName } : undefined;
    }
    return targets ? { fileName: targets[0]!.path, changes: targets } : undefined;
  }

  // OpenCode 1 reports movePath. OpenCode 2 can report just the modified destination.
  const moves = new Map<string, OrchestrationV2FileChangeDetail>();
  for (const target of targets ?? []) {
    if (target.oldPath) moves.set(normalizeFileMetadataPath(target.path), target);
  }
  const changes: OrchestrationV2FileChangeDetail[] = [];
  const patches: Array<string> = [];
  let additions: number | undefined;
  let deletions: number | undefined;
  const count = (total: number | undefined, file: unknown, key: string) => {
    const value = recordNumber(file, key);
    return value !== undefined && Number.isSafeInteger(value) && value >= 0
      ? (total ?? 0) + value
      : total;
  };
  for (const file of files) {
    const path = localToolPath(recordString(file, "filePath", "file"));
    const operation = recordString(file, "type", "status")?.trim();
    if (!path || !operation) return undefined;
    const move = recordString(file, "movePath");
    if (move !== undefined) {
      const destination = localToolPath(move);
      if (!destination) return undefined;
      changes.push({ operation: "move", path: destination, oldPath: path });
    } else {
      const target =
        operation === "modified" ? moves.get(normalizeFileMetadataPath(path)) : undefined;
      changes.push(target ?? { operation, path });
    }
    const patch = recordString(file, "patch");
    if (patch === undefined) continue;
    patches.push(patch.endsWith("\n") ? patch : `${patch}\n`);
    additions = count(additions, file, "additions");
    deletions = count(deletions, file, "deletions");
  }
  return {
    fileName: changes[0]!.path,
    changes,
    diffStr: patches.length === 0 ? undefined : patches.join(""),
    additions,
    deletions,
  };
}

function recordNumber(input: unknown, ...keys: ReadonlyArray<string>): number | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  for (const key of keys) {
    const value = (input as Record<string, unknown>)[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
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

function nativeReadOutput(output: string): string {
  const header = /^<path>[^\r\n]+<\/path>\r?\n<type>(directory|file)<\/type>\r?\n/.exec(output);
  if (header === null) return output;
  const body = output.slice(header[0].length);
  // File lines are numbered; only a closing tag on its own line ends the envelope.
  const envelope =
    header[1] === "directory"
      ? /^<entries>\r?\n([\s\S]*?)\r?\n<\/entries>(?=\r?\n|$)/.exec(body)
      : /^<content>(?:\r?\n)?([\s\S]*?)\r?\n<\/content>(?=\r?\n|$)/.exec(body);
  // OpenCode can append instructions after the envelope; keep that suffix verbatim.
  return envelope === null ? output : envelope[1] + body.slice(envelope[0].length);
}

/** OpenCode's shell tool succeeds when the command exits non-zero. */
export function openCodeCommandFailed(toolName: string, completedMetadata: unknown): boolean {
  const exitCode = recordNumber(completedMetadata, "exit", "exitCode");
  return (
    openCodeToolProjectionKind(toolName) === "command_execution" &&
    exitCode !== undefined &&
    exitCode !== 0
  );
}

function openCodeCodeModeToolCalls(
  completedMetadata: unknown,
  mcpServerName: string,
  toolName: string,
): ReadonlyArray<{ readonly index: number; readonly input: Record<string, unknown> }> {
  if (typeof completedMetadata !== "object" || completedMetadata === null) return [];
  const toolCalls = (completedMetadata as Record<string, unknown>)["toolCalls"];
  if (!Array.isArray(toolCalls)) return [];
  return toolCalls.flatMap((call: unknown, index) => {
    if (typeof call !== "object" || call === null) return [];
    const { tool, status, input } = call as Record<string, unknown>;
    return tool === `${mcpServerName}.${toolName}` &&
      status === "completed" &&
      typeof input === "object" &&
      input !== null
      ? [{ index, input: input as Record<string, unknown> }]
      : [];
  });
}

/** Code Mode reports nested calls with their input but no result, so pages are found by input. */
export function openCodeCodeModeHtmlRenders(
  completedMetadata: unknown,
  mcpServerName: string,
): ReadonlyArray<{ readonly index: number; readonly input: Record<string, unknown> }> {
  return openCodeCodeModeToolCalls(completedMetadata, mcpServerName, HTML_RENDER_TOOL_NAME);
}

/** Code Mode reports nested calls with their input but no result, so sent messages are found by input. */
export function openCodeCodeModeSentMessages(
  completedMetadata: unknown,
  mcpServerName: string,
): ReadonlyArray<{ readonly index: number; readonly input: Record<string, unknown> }> {
  return openCodeCodeModeToolCalls(completedMetadata, mcpServerName, SEND_TO_USER_TOOL_NAME);
}

const MAX_JSON_STRING_UNWRAP_DEPTH = 4;

function stripSentMessageFromJsonText(
  text: string,
  seen: ReadonlySet<string>,
  depth = 0,
): { readonly changed: false } | { readonly changed: true; readonly text: string | undefined } {
  if (depth >= MAX_JSON_STRING_UNWRAP_DEPTH) return { changed: false };
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[") && !trimmed.startsWith('"')) {
    return { changed: false };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === "string") {
      const inner = stripSentMessageFromJsonText(parsed, seen, depth + 1);
      if (!inner.changed) return { changed: false };
      return {
        changed: true,
        text: inner.text === undefined ? undefined : JSON.stringify(inner.text),
      };
    }
    const stripped = stripSentMessageFromValue(parsed, seen, depth + 1);
    if (stripped === parsed) return { changed: false };
    return {
      changed: true,
      text: stripped === undefined ? undefined : JSON.stringify(stripped),
    };
  } catch {
    return { changed: false };
  }
}

function stripSentMessageFromValue(value: unknown, seen: ReadonlySet<string>, depth = 0): unknown {
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) {
    const next = value
      .map((entry) => stripSentMessageFromValue(entry, seen, depth))
      .filter((entry) => entry !== undefined);
    if (next.length === value.length && next.every((entry, index) => entry === value[index])) {
      return value;
    }
    return next.length === 0 ? undefined : next;
  }
  const record = value as Record<string, unknown>;
  if (record.type === "text" && typeof record.text === "string") {
    const strippedText = stripSentMessageFromJsonText(record.text, seen, depth);
    if (strippedText.changed) {
      if (strippedText.text !== undefined) {
        return Object.fromEntries(
          Object.entries(record).map(([key, entry]) => [
            key,
            key === "text" ? strippedText.text : entry,
          ]),
        );
      }
      const hasSiblings = Object.keys(record).some((key) => key !== "type" && key !== "text");
      if (!hasSiblings) return undefined;
      return Object.fromEntries(
        Object.entries(record).map(([key, entry]) => [key, key === "text" ? "" : entry]),
      );
    }
    return value;
  }
  let changed = false;
  const entries: Array<readonly [string, unknown]> = [];
  for (const [key, entry] of Object.entries(record)) {
    if (key === "sentMessage" && typeof entry === "string" && seen.has(entry)) {
      changed = true;
      continue;
    }
    const isEnvelopeKey = key === "structuredContent" || key === "result" || key === "content";
    // compactDynamicToolOutput decodes JSON strings under these keys, so suppression must too.
    const strippedText =
      isEnvelopeKey && typeof entry === "string"
        ? stripSentMessageFromJsonText(entry, seen, depth + 1)
        : undefined;
    const stripped = strippedText?.changed
      ? strippedText.text
      : isEnvelopeKey
        ? stripSentMessageFromValue(entry, seen, depth)
        : entry;
    if (stripped !== entry) changed = true;
    if (stripped !== undefined) {
      entries.push([key, stripped]);
    }
  }
  if (!changed) return value;
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
}

/** Remove a duplicate returned sentMessage from Code Mode text output while preserving other fields/images. */
export function stripOpenCodeReturnedSentMessage(
  toolName: string,
  output: string | undefined,
  seenSentMessages: ReadonlySet<string>,
): string | undefined {
  if (output === undefined || seenSentMessages.size === 0) return output;
  const returned = sentMessageFromToolItem({ toolName, output });
  if (returned === undefined || !seenSentMessages.has(returned)) return output;
  const stripped = stripSentMessageFromJsonText(output, seenSentMessages);
  return stripped.changed ? stripped.text : output;
}

export function openCodeToolTurnItem(
  base: ToolItemBase,
  tool: {
    readonly name: string;
    readonly input: Record<string, unknown>;
    readonly output: string | undefined;
    readonly completedMetadata: unknown;
    readonly files?: ReadonlyArray<{ readonly uri: string; readonly mime: string }> | undefined;
  },
): OrchestrationV2TurnItem {
  const { input, output } = tool;
  let title = base.title;
  switch (openCodeToolProjectionKind(tool.name)) {
    case "command_execution": {
      const exitCode = recordNumber(tool.completedMetadata, "exit", "exitCode");
      return {
        ...base,
        type: "command_execution",
        input: recordString(input, "command", "cmd") ?? stableJson(input),
        ...commandDescription(input),
        ...(output === undefined ? {} : { output }),
        ...(exitCode === undefined ? {} : { exitCode }),
      };
    }
    case "file_change": {
      const filePatches = openCodeFilePatches(tool.name, input, tool.completedMetadata);
      if (!filePatches) {
        // Until a target is known, the native name is a label only.
        if (!title || title === tool.name) title = tool.name.replace("_", " ");
        break;
      }
      const oldStr = recordText(input, "oldString", "oldText");
      const newStr = recordText(input, "newString", "content", "newText");
      const diffStr =
        recordString(tool.completedMetadata, "diff", "patch") ??
        filePatches.diffStr ??
        (base.status === "failed" && output?.trim() ? output : undefined);
      const files = filePatches.changes ?? [];
      const single = files.length === 1 ? files[0]?.operation : undefined;
      // Clients read the diff of a lone add or delete change as raw file contents.
      const changes = single === "add" || single === "delete" ? [] : files;
      const operation =
        openCodeFileOperation(single) ??
        statuslessFileOperation(tool.name, input, tool.completedMetadata);
      return {
        ...base,
        type: "file_change",
        fileName: filePatches.fileName,
        ...(oldStr === undefined ? {} : { oldStr }),
        ...(newStr === undefined ? {} : { newStr }),
        ...(diffStr === undefined ? {} : { diffStr }),
        ...(filePatches.additions === undefined ? {} : { additions: filePatches.additions }),
        ...(filePatches.deletions === undefined ? {} : { deletions: filePatches.deletions }),
        ...(operation === undefined || changes.length > 1 ? {} : { operation }),
        ...(changes.length === 0 ? {} : { changes }),
      };
    }
    case "file_search": {
      const query = recordString(input, "pattern", "query");
      const path = recordString(input, "path", "filePath");
      const pattern = query ?? path;
      const searchRoot = (path ?? pattern)?.trim();
      // Glob lists paths, and a filename like `rules:12:strict.ts` reads as a grep match.
      const isListing = tool.name === "glob";
      return {
        ...base,
        title:
          formatSearchToolLabel(
            isListing && query !== undefined
              ? { globPattern: query, path }
              : { input, ...(pattern === undefined ? {} : { pattern }) },
          ) ?? base.title,
        type: "file_search",
        ...(pattern === undefined ? {} : { pattern }),
        ...(!output?.trim() || searchRoot === undefined
          ? {}
          : {
              results: [
                ...((isListing ? undefined : parseGrepOutput(output, searchRoot)) ?? [
                  { fileName: searchRoot, preview: searchPreview(output) },
                ]),
              ],
            }),
      };
    }
    case "web_search": {
      const pattern = recordString(input, "query", "url", "pattern");
      const url = recordString(input, "url")?.trim();
      return {
        ...base,
        type: "web_search",
        ...(pattern === undefined ? {} : { patterns: [pattern] }),
        ...(!output?.trim()
          ? {}
          : {
              results: [
                {
                  ...(url === undefined ? {} : { url }),
                  snippet: searchPreview(output),
                },
              ],
            }),
      };
    }
    case "dynamic_tool":
      break;
  }
  const readPath =
    tool.name === "read"
      ? localToolPath(recordString(input, "filePath", "path", "file"))
      : undefined;
  const cleanedOutput =
    tool.name === "read" && output !== undefined ? nativeReadOutput(output) : output;
  return {
    ...base,
    // Retain the target even when the wire projection summarizes a large input.
    title: readPath
      ? formatReadToolLabel(readPath)
      : (dynamicToolTargetTitle(tool.name, input, title) ?? title),
    type: "dynamic_tool",
    toolName: tool.name,
    input,
    ...(cleanedOutput === undefined && !tool.files?.length
      ? {}
      : { output: openCodeToolOutput(cleanedOutput, tool.files) }),
  };
}
