import type {
  OrchestrationV2Notification,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type {
  ToolActivityNativeAppReference,
  ToolLifecycleItemType,
} from "@t3tools/contracts/providerRuntime";

import { resolveT3ComputerToolId } from "./t3McpToolPresentation.ts";

const MULTI_COMMAND_NOTIFICATION_JOINER =
  /"(?: (?:finished|failed|was stopped|updated))?(?: \(exit -?\d+\))?(?: and command "|, command(?: "|(?: (?:finished|failed|was stopped|updated))?(?: \(exit -?\d+\))? and command "))/u;

// The single-command summary written by backgroundWorkNotification, including optional exit code.
export function commandNotificationLabel(
  notification: Pick<OrchestrationV2Notification, "source" | "summary">,
) {
  if (notification.source.kind !== "command") return undefined;
  const { commandCount } = notification.source;
  if (commandCount !== undefined && commandCount !== 1) return undefined;
  const match =
    /^(Command "(.+))(" (?:finished|failed|was stopped|updated)(?: \(exit -?\d+\))?)$/u.exec(
      notification.summary,
    );
  if (!match) return undefined;
  // Notifications stored before commandCount existed only show grouping in the summary.
  if (commandCount === undefined && MULTI_COMMAND_NOTIFICATION_JOINER.test(match[2]!)) {
    return undefined;
  }
  return { label: match[1]!, command: match[2]!, suffix: match[3]! };
}

export function truncatedCommandNotificationPrefix(
  notification: Pick<OrchestrationV2Notification, "source" | "summary">,
): string | undefined {
  const command = commandNotificationLabel(notification)?.command;
  return command?.endsWith("…") && command.length > 1 ? command.slice(0, -1) : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function commandDescription(input: unknown) {
  const description = asRecord(input)?.description;
  return typeof description === "string" && description.trim() ? { description } : {};
}

function asTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function fileChangeOperation(
  item: Extract<OrchestrationV2TurnItem, { type: "file_change" }>,
) {
  if (!item.changes?.length) return item.operation;
  if (item.changes.length !== 1) return undefined;
  const change = item.changes[0]!;
  switch (change.operation) {
    case "add":
    case "added":
    case "create":
      return "create";
    case "modify":
    case "modified":
    case "update":
    case "edit":
      return change.oldPath && change.oldPath !== change.path ? "move" : "edit";
    case "delete":
    case "deleted":
      return "delete";
    case "move":
      return "move";
  }
}

export function claudeSkillInvocation(
  toolName: string | null | undefined,
  input: unknown,
): { readonly name: string; readonly args: string | undefined } | undefined {
  if (toolName !== "Skill") return undefined;
  const record = asRecord(input);
  const name = asTrimmedString(record?.skill);
  return name === undefined ? undefined : { name, args: asTrimmedString(record?.args) };
}

export function isJavaScriptReplTool(toolName: string | null | undefined): boolean {
  return toolName === "js" || toolName === "cua_repl.js" || toolName === "node_repl.js";
}

export const COMPUTER_USE_TOOL_SOURCE = {
  key: "computer-use",
  name: "Computer Use",
  kind: "computer",
} as const;

export function dynamicToolSurface(toolName: string | null | undefined, input: unknown) {
  if (toolName === "cua_repl.js") return "computer" as const;
  const code = asRecord(input)?.code;
  return isJavaScriptReplTool(toolName) &&
    typeof code === "string" &&
    (/\bsky\s*\./u.test(code) || /["']@oai\/sky["']/u.test(code))
    ? ("computer" as const)
    : undefined;
}

export interface ComputerToolTarget {
  readonly name: string;
  readonly reference: ToolActivityNativeAppReference;
}

export type ComputerToolCall =
  | { readonly kind: "status"; readonly app?: undefined }
  | { readonly kind: "snapshot"; readonly app?: ComputerToolTarget }
  | {
      readonly kind: "act";
      readonly action: "click" | "type" | "key" | "scroll" | "other";
      readonly key?: string;
      readonly app?: ComputerToolTarget;
    }
  | {
      readonly kind: "app";
      readonly action: "list" | "launch" | "focus" | "quit";
      readonly app?: ComputerToolTarget;
    }
  | {
      readonly kind: "handoff";
      readonly action: "pause" | "resume" | "status";
      readonly app?: undefined;
    };

const KEY_MODIFIER_LABELS: Readonly<Record<string, string>> = {
  cmd: "⌘",
  ctrl: "⌃",
  alt: "⌥",
  shift: "⇧",
};

function computerToolTarget(value: unknown): ComputerToolTarget | undefined {
  const name = asTrimmedString(value);
  if (!name || name.length > 160 || name.toLowerCase() === "desktop") return undefined;
  return {
    name,
    reference:
      name.includes(".") && /^[A-Za-z0-9._-]+$/u.test(name)
        ? { _tag: "app-id", appId: name }
        : { _tag: "display-name", displayName: name },
  };
}

function computerKeyLabel(action: Record<string, unknown>): string | undefined {
  const key = asTrimmedString(action.key);
  if (!key || key.length > 32) return undefined;
  const modifiers = Array.isArray(action.modifiers) ? action.modifiers : [];
  const glyphs = modifiers.map((modifier) =>
    typeof modifier === "string" ? (KEY_MODIFIER_LABELS[modifier] ?? "") : "",
  );
  return `${glyphs.join("")}${key.length === 1 ? key.toUpperCase() : key}`;
}

/** What a T3 `computer_*` call did and to which app, read from its input. */
export function describeComputerToolCall(
  toolName: string | null | undefined,
  input: unknown,
): ComputerToolCall | undefined {
  const tool = resolveT3ComputerToolId(toolName);
  if (tool === null) return undefined;
  const record = asRecord(input);
  const app = computerToolTarget(record?.app);
  const withApp = app ? { app } : {};
  switch (tool) {
    case "computer_status":
      return { kind: "status" };
    case "computer_snapshot":
      return { kind: "snapshot", ...withApp };
    case "computer_act": {
      const actions = (Array.isArray(record?.actions) ? record.actions : [])
        .map(asRecord)
        .filter((action) => action !== undefined && action.kind !== "move");
      const kinds = new Set(actions.map((action) => action?.kind));
      const only = kinds.size === 1 ? [...kinds][0] : undefined;
      if (only === "key") {
        const keys = actions.map((action) => computerKeyLabel(action!));
        const key = keys.length === 1 ? keys[0] : undefined;
        return key
          ? { kind: "act", action: "key", key, ...withApp }
          : { kind: "act", action: "other", ...withApp };
      }
      const action = only === "click" || only === "type" || only === "scroll" ? only : "other";
      return { kind: "act", action, ...withApp };
    }
    case "computer_app": {
      const action = record?.action;
      return action === "launch" || action === "focus" || action === "quit"
        ? { kind: "app", action, ...withApp }
        : { kind: "app", action: "list" };
    }
    case "computer_handoff":
      return {
        kind: "handoff",
        action:
          record?.action === "pause"
            ? "pause"
            : record?.action === "request_resume"
              ? "resume"
              : "status",
      };
  }
}

export type DynamicToolTitle =
  | { readonly kind: "title"; readonly title: string }
  | { readonly kind: "computer-use" }
  | { readonly kind: "run-javascript" }
  | { readonly kind: "skill"; readonly name: string };

export function describeDynamicToolTitle(
  toolName: string | null | undefined,
  input: unknown,
  retainedTitle?: string | null,
): DynamicToolTitle | undefined {
  if (isJavaScriptReplTool(toolName)) {
    const title = asTrimmedString(retainedTitle);
    const meaningfulTitle =
      title && title.toLowerCase() !== "js" && title.toLowerCase() !== toolName?.toLowerCase()
        ? title
        : undefined;
    const shown = asTrimmedString(asRecord(input)?.title) ?? meaningfulTitle;
    if (shown) return { kind: "title", title: shown };
    return dynamicToolSurface(toolName, input) === "computer"
      ? { kind: "computer-use" }
      : { kind: "run-javascript" };
  }
  const skill = claudeSkillInvocation(toolName, input);
  return skill === undefined ? undefined : { kind: "skill", name: skill.name };
}

export function dynamicToolTitle(
  toolName: string | null | undefined,
  input: unknown,
  retainedTitle?: string | null,
): string | undefined {
  const title = describeDynamicToolTitle(toolName, input, retainedTitle);
  switch (title?.kind) {
    case undefined:
      return undefined;
    case "title":
      return title.title;
    case "computer-use":
      return "Computer use";
    case "run-javascript":
      return "Run JavaScript";
    case "skill":
      return `Skill: ${title.name}`;
  }
}

function recordHasKeys(
  value: Record<string, unknown> | undefined,
): value is Record<string, unknown> {
  return value !== undefined && Object.keys(value).length > 0;
}

function normalizeCommandValue(value: unknown): string | undefined {
  const direct = asTrimmedString(value);
  if (direct) {
    return direct;
  }
  if (!Array.isArray(value)) {
    return undefined;
  }
  const parts: string[] = [];
  for (const entry of value) {
    const part = asTrimmedString(entry);
    if (part !== undefined) {
      parts.push(part);
    }
  }
  return parts.length > 0 ? parts.join(" ") : undefined;
}

function stripTrailingExitCode(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }
  const match = /^(?<output>[\s\S]*?)(?:\s*<exited with exit code \d+>)\s*$/iu.exec(trimmed);
  const output = match?.groups?.output?.trim() ?? trimmed;
  return output.length > 0 ? output : undefined;
}

function extractCommandFromTitle(title: string | undefined): string | undefined {
  if (!title) {
    return undefined;
  }
  const backtickMatch = /`([^`]+)`/u.exec(title);
  return backtickMatch?.[1]?.trim() || undefined;
}

function extractToolCommand(data: Record<string, unknown> | undefined, title: string | undefined) {
  const item = asRecord(data?.item);
  const itemInput = asRecord(item?.input);
  const itemResult = asRecord(item?.result);
  const rawInput = asRecord(data?.rawInput);
  const candidates = [
    normalizeCommandValue(item?.command),
    normalizeCommandValue(itemInput?.command),
    normalizeCommandValue(itemResult?.command),
    normalizeCommandValue(data?.command),
    normalizeCommandValue(rawInput?.command),
  ];
  const direct = candidates.find((candidate) => candidate !== undefined);
  if (direct) {
    return direct;
  }
  const executable = asTrimmedString(rawInput?.executable);
  const args = normalizeCommandValue(rawInput?.args);
  if (executable && args) {
    return `${executable} ${args}`;
  }
  if (executable) {
    return executable;
  }
  return extractCommandFromTitle(title);
}

const PATH_KEYS = [
  "path",
  "filePath",
  "file_path",
  "relativePath",
  "filename",
  "fileName",
  "newPath",
  "oldPath",
] as const;

function collectPaths(value: unknown, paths: string[], seen: Set<string>, depth: number): void {
  if (depth > 4 || paths.length >= 8) {
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectPaths(entry, paths, seen, depth + 1);
      if (paths.length >= 8) {
        return;
      }
    }
    return;
  }
  const record = asRecord(value);
  if (!record) {
    return;
  }
  for (const key of PATH_KEYS) {
    const candidate = record[key];
    if (typeof candidate !== "string" || !candidate.trim() || seen.has(candidate)) {
      continue;
    }
    seen.add(candidate);
    paths.push(candidate);
    if (paths.length >= 8) {
      return;
    }
  }
  for (const nestedKey of ["locations", "item", "input", "result", "rawInput", "data", "changes"]) {
    if (!(nestedKey in record)) {
      continue;
    }
    collectPaths(record[nestedKey], paths, seen, depth + 1);
    if (paths.length >= 8) {
      return;
    }
  }
}

export function collectToolFilePaths(data: unknown): string[] {
  const paths: string[] = [];
  collectPaths(data, paths, new Set<string>(), 0);
  return paths;
}

function extractPrimaryPath(data: Record<string, unknown> | undefined): string | undefined {
  return collectToolFilePaths(data)[0];
}

/**
 * A null field clears it (ACP v2) and a nonempty rawInput replaces the previous one.
 * An empty rawInput keeps the previous one; later ACP updates often resend an empty object.
 */
export function mergeToolActivityData(
  previous: unknown,
  next: unknown,
): Record<string, unknown> | undefined {
  const previousRecord = asRecord(previous);
  const nextRecord = asRecord(next);
  if (!nextRecord) {
    return previousRecord;
  }
  const merged = { ...previousRecord, ...nextRecord };
  for (const [key, value] of Object.entries(merged)) {
    if (value === null) {
      delete merged[key];
    }
  }
  if (!previousRecord || nextRecord.rawInput === null) {
    return merged;
  }
  const previousInput = asRecord(previousRecord.rawInput);
  const nextInput = asRecord(nextRecord.rawInput);
  const rawInput = recordHasKeys(nextInput) ? nextInput : (previousInput ?? nextInput);
  if (recordHasKeys(rawInput)) {
    merged.rawInput = rawInput;
  } else {
    delete merged.rawInput;
  }
  return merged;
}

function normalizeEquivalentValue(value: string | undefined): string | undefined {
  const trimmed = asTrimmedString(value);
  if (!trimmed) {
    return undefined;
  }
  return trimmed
    .replace(/\s+/gu, " ")
    .replace(/\s+(?:complete|completed|started)\s*$/iu, "")
    .trim();
}

function isEquivalent(left: string | undefined, right: string | undefined): boolean {
  const normalizedLeft = normalizeEquivalentValue(left)?.toLowerCase();
  const normalizedRight = normalizeEquivalentValue(right)?.toLowerCase();
  return normalizedLeft !== undefined && normalizedLeft === normalizedRight;
}

export type ToolActivityAction = "command" | "read" | "file_change" | "search" | "other";

function toolNameToken(value: string | undefined): string | undefined {
  const trimmed = asTrimmedString(value);
  if (!trimmed || /__|[./]/u.test(trimmed)) {
    return undefined;
  }
  return trimmed.replace(/[_\s-]/gu, "").toLowerCase();
}

export function classifyToolActivity(input: {
  readonly itemType?: ToolLifecycleItemType | string | null | undefined;
  readonly requestKind?: string | null | undefined;
  readonly title?: string | undefined;
  readonly data?: Record<string, unknown> | undefined;
}): ToolActivityAction {
  const itemType = input.itemType ?? undefined;
  const requestKind = asTrimmedString(input.requestKind)?.toLowerCase();
  const kind = asTrimmedString(input.data?.kind)?.toLowerCase();
  const toolName = toolNameToken(
    asTrimmedString(input.data?.toolName) ?? asTrimmedString(asRecord(input.data?.item)?.tool),
  );

  if (itemType === "command_execution") {
    return "command";
  }
  if (itemType === "image_view") {
    return "read";
  }
  if (itemType === "file_change") {
    return "file_change";
  }
  if (itemType === "web_search") {
    return "search";
  }
  if (requestKind === "command" || kind === "execute") {
    return "command";
  }
  if (
    requestKind === "file-change" ||
    kind === "edit" ||
    kind === "move" ||
    kind === "delete" ||
    kind === "write"
  ) {
    return "file_change";
  }
  if (
    kind === "search" ||
    toolName === "find" ||
    toolName === "grep" ||
    toolName === "glob" ||
    toolName === "rg" ||
    toolName === "ls"
  ) {
    return "search";
  }
  if (requestKind === "file-read" || kind === "read") {
    return "read";
  }
  if (toolName === "terminal" || toolName === "bash" || toolName === "shell") {
    return "command";
  }
  if (toolName === "read" || toolName === "readfile") {
    return "read";
  }
  return "other";
}

const SEARCH_QUERY_KEYS = ["pattern", "query", "searchTerm", "regex", "grep", "needle"] as const;
const SEARCH_GLOB_KEYS = [
  "glob",
  "globPattern",
  "glob_pattern",
  "include",
  "filePattern",
  "file_pattern",
] as const;
const SEARCH_TARGET_KEYS = [
  "path",
  "target_directory",
  "targetDirectory",
  "directory",
  "cwd",
  "root",
] as const;

function firstInputString(
  record: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | undefined {
  if (!record) {
    return undefined;
  }
  for (const key of keys) {
    const value = asTrimmedString(record[key]);
    if (value) {
      return value;
    }
  }
  return undefined;
}

function searchInputRecord(
  data: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  return (
    [data?.rawInput, data?.input, asRecord(data?.item)?.input]
      .map(asRecord)
      .find((record) => recordHasKeys(record ?? undefined)) ?? data
  );
}

function searchTargetName(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  return value.split(/[\\/]/u).findLast((part) => part.length > 0 && part !== ".");
}

export function searchToolLabelParts(data: Record<string, unknown> | undefined) {
  const input = searchInputRecord(data);
  return {
    query: firstInputString(input, SEARCH_QUERY_KEYS),
    glob: firstInputString(input, SEARCH_GLOB_KEYS),
    target: searchTargetName(firstInputString(input, SEARCH_TARGET_KEYS)),
  };
}

export function formatSearchToolLabel(
  data: Record<string, unknown> | undefined,
): string | undefined {
  const { query, glob, target } = searchToolLabelParts(data);
  const scope = target ?? glob;
  if (query && scope) {
    return `Searched ${query} in ${scope}`;
  }
  if (glob && target) {
    return `Searched files ${glob} in ${target}`;
  }
  if (glob) {
    return `Searched files ${glob}`;
  }
  if (query) {
    return `Searched ${query}`;
  }
  if (target) {
    return `Searched in ${target}`;
  }
  return undefined;
}

export function formatReadToolLabel(path: string, extraCount = 0): string {
  const trimmed = path.trim();
  const suffix = extraCount > 0 ? ` +${extraCount} more` : "";
  if (!trimmed) {
    return `Read file${suffix}`;
  }
  return `Read ${trimmed}${suffix}`;
}

export interface ToolActivityPresentationInput {
  readonly itemType?: ToolLifecycleItemType | null | undefined;
  readonly title?: string | null | undefined;
  readonly detail?: string | null | undefined;
  readonly data?: unknown;
  readonly fallbackSummary?: string | null | undefined;
}

export interface ToolActivityPresentation {
  readonly summary: string;
  readonly detail?: string | undefined;
}

export function deriveToolActivityPresentation(
  input: ToolActivityPresentationInput,
): ToolActivityPresentation {
  const title = asTrimmedString(input.title);
  const detail = stripTrailingExitCode(asTrimmedString(input.detail));
  const fallbackSummary = asTrimmedString(input.fallbackSummary) ?? "Tool";
  const data = asRecord(input.data);
  const command = extractToolCommand(data, title);
  const primaryPath = extractPrimaryPath(data);
  const action = classifyToolActivity({
    itemType: input.itemType,
    title,
    data,
  });

  if (action === "command") {
    return {
      summary: "Ran command",
      ...(command ? { detail: command } : {}),
    };
  }

  if (action === "read") {
    if (primaryPath) {
      return {
        summary: formatReadToolLabel(primaryPath),
      };
    }
    return {
      summary: "Read file",
    };
  }

  if (action === "file_change") {
    return {
      summary: "Changed files",
      ...(primaryPath ? { detail: primaryPath } : {}),
    };
  }

  if (action === "search") {
    const searchLabel = formatSearchToolLabel(data);
    if (searchLabel) {
      return { summary: searchLabel };
    }
    return {
      summary: "Searched files",
    };
  }

  if (detail && !isEquivalent(detail, title) && !isEquivalent(detail, fallbackSummary)) {
    return {
      summary: title ?? fallbackSummary,
      detail,
    };
  }

  return {
    summary: title ?? fallbackSummary,
  };
}
