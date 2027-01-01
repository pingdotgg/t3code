import type { AssetImageDimensions, AssetResource } from "@t3tools/contracts/assets";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isOrchestrationV2WorkActive,
  TOOL_STOPPED_AWAITING_APPROVAL,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  isToolLifecycleItemType,
  type RuntimeItemStatus,
  type ToolActivitySource,
  type ToolActivitySurface,
  type ToolActivityIcon,
} from "@t3tools/contracts/providerRuntime";
import type { ToolCallVisibility } from "@t3tools/contracts/settings";
import {
  resolveT3McpSummaryAction,
  resolveT3McpToolDefinition,
  type T3McpToolDefinition,
  type T3McpToolSummaryAction,
} from "@t3tools/shared/t3McpToolPresentation";
import { classifyMarkdownImageSource } from "@t3tools/client-runtime/markdown-images";
import { formatConjunctionList } from "@t3tools/client-runtime/list-format";
import { resolveMediaSource } from "@t3tools/client-runtime/media-source";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { truncate } from "@t3tools/shared/String";
import { parseGitRemoteRepository } from "@t3tools/shared/git";
import { viewedImageMarkdownSource } from "@t3tools/shared/markdownLinks";
import { viewedImagePreviewPath } from "@t3tools/shared/mediaPreview";
import { formatTokens } from "@t3tools/shared/usageFormat";
import {
  classifyToolActivity,
  collectToolFilePaths,
  fileChangeOperation,
  formatSearchToolLabel,
} from "@t3tools/shared/toolActivity";
import { toolOutputIndicatesFailure } from "@t3tools/shared/toolOutput";

import {
  summarizeT3ToolCalls,
  t3ToolOutcomeLabel,
  t3ToolResultIndicatesFailure,
  type T3ToolSummaryCall,
} from "@t3tools/client-runtime/t3ToolSummary";
import { mSource, msg, plural, part } from "gt-i18n";
import { commandProgramName } from "./commandLabel.ts";
import { t3ToolSentence } from "./t3ToolSentences.ts";
import type { M } from "gt-i18n";

export type WorkLogToolLifecycleStatus = RuntimeItemStatus | "stopped" | "idle";

type CompactionLabelItem = Pick<
  Extract<OrchestrationV2TurnItem, { type: "compaction" }>,
  "status" | "beforeTokenCount" | "afterTokenCount"
>;

export function contextCompactionTokenCounts(
  item: CompactionLabelItem,
  locale?: string,
): { readonly before: string; readonly after: string } | null {
  if (
    item.status === "running" ||
    item.beforeTokenCount === undefined ||
    item.afterTokenCount === undefined
  ) {
    return null;
  }
  return {
    before: formatTokens(item.beforeTokenCount, locale),
    after: formatTokens(item.afterTokenCount, locale),
  };
}

export function contextCompactionLabel(
  item: CompactionLabelItem,
  resolve: M = mSource,
  locale?: string,
): string {
  if (item.status === "failed") return resolve(msg("Context compaction failed"));
  if (item.status === "cancelled" || item.status === "interrupted")
    return resolve(msg("Context compaction stopped"));
  if (isOrchestrationV2WorkActive(item.status)) return resolve(msg("Compacting context"));
  const tokens = contextCompactionTokenCounts(item, locale);
  return tokens
    ? resolve(
        msg`Context compacted ${{ before: tokens.before }} → ${{ after: tokens.after }} tokens`,
      )
    : resolve(msg("Context compacted"));
}

export function providerErrorPresentation(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "error" }>,
  resolve: M = mSource,
  locale?: string,
): { readonly label: string; readonly detail: string } {
  if (item.retry === undefined) {
    return {
      label:
        item.failure.class === "usage_limit"
          ? resolve(msg("Usage limit reached"))
          : item.title?.trim() || resolve(msg("Provider error")),
      detail: item.failure.message,
    };
  }
  const progress =
    item.retry.maxAttempts === null
      ? `${item.retry.attempt}`
      : `${item.retry.attempt}/${item.retry.maxAttempts}`;
  const counts = { progress, attempt: item.retry.attempt };
  const label =
    item.status === "running"
      ? resolve(msg`Retrying provider (${{ progress }})`)
      : item.status === "completed"
        ? resolve(
            msg`${plural(
              { attempt: counts.attempt },
              {
                one: part`Provider recovered (${{ progress: counts.progress }} retry)`,
                other: part`Provider recovered (${{ progress: counts.progress }} retries)`,
              },
            )}`,
          )
        : item.status === "failed"
          ? item.failure.class === "usage_limit"
            ? resolve(
                msg`${plural(
                  { attempt: counts.attempt },
                  {
                    one: part`Usage limit reached after ${{ progress: counts.progress }} retry`,
                    other: part`Usage limit reached after ${{ progress: counts.progress }} retries`,
                  },
                )}`,
              )
            : resolve(
                msg`${plural(
                  { attempt: counts.attempt },
                  {
                    one: part`Provider error after ${{ progress: counts.progress }} retry`,
                    other: part`Provider error after ${{ progress: counts.progress }} retries`,
                  },
                )}`,
              )
          : resolve(msg`Provider retry stopped (${{ progress }})`);
  const retryDelay =
    item.status === "running" && item.retry.retryDelayMs !== null && item.retry.retryDelayMs > 0
      ? item.retry.retryDelayMs < 1_000
        ? ` ${resolve(msg`Waiting ${{ delay: item.retry.retryDelayMs }}ms before retry.`)}`
        : ` ${resolve(
            msg`Waiting ${{ delay: new Intl.NumberFormat(locale ?? "en-US", { maximumFractionDigits: 1, useGrouping: false }).format(item.retry.retryDelayMs / 1_000) }}s before retry.`,
          )}`
      : "";
  return {
    label,
    detail: `${item.failure.message}${retryDelay}`,
  };
}

export interface WorkLogPresentationEntry {
  readonly questionAnswer?: import("@t3tools/contracts/providerPolicy").UserInputAttachmentAnswerPayload;
  readonly id: string;
  readonly createdAt: string;
  readonly label: string;
  readonly tone: "thinking" | "tool" | "info" | "error";
  readonly command?: string;
  readonly rawCommand?: string;
  readonly detail?: string;
  readonly viewedImagePath?: string;
  readonly changedFiles?: ReadonlyArray<string>;
  readonly toolTitle?: string;
  readonly toolData?: unknown;
  readonly requestKind?: string;
  readonly itemType?: OrchestrationV2TurnItem["type"];
  readonly toolLifecycleStatus?: WorkLogToolLifecycleStatus;
  readonly structuredPayload?: OrchestrationV2TurnItem;
  readonly toolSource?: ToolActivitySource;
  readonly toolSurface?: ToolActivitySurface;
  readonly toolIcon?: ToolActivityIcon;
}

export type ToolGroupAction =
  | "link-pr"
  | "unlink-pr"
  | "list-prs"
  | "watch-pr"
  | "unwatch-pr"
  | "read"
  | "edit"
  | "command"
  | "thread-create"
  | "browser"
  | "device"
  | "file-search"
  | "code-search"
  | "search"
  | "other"
  | "update";

export type ToolGroupSummaryKind =
  | "pull-request"
  | "git-commit"
  | ToolGroupAction
  | "dynamic-tool"
  | "reasoning"
  | "agent-tool"
  | "tone-tool"
  | "mixed";

export function normalizeCompactToolLabel(value: string): string {
  return value.replace(/\s+(?:complete|completed)\s*$/i, "").trim();
}

function workEntryToolName(
  entry: Pick<WorkLogPresentationEntry, "label" | "toolTitle" | "toolData" | "structuredPayload">,
): string | undefined {
  const item = entry.structuredPayload;
  if (item?.type === "dynamic_tool" && item.toolName) return item.toolName;
  const data = asRecord(entry.toolData);
  if (typeof data?.server === "string" && typeof data.tool === "string") {
    return `${data.server}.${data.tool}`;
  }
  if (typeof data?.toolName === "string") return data.toolName;
  return resolveT3McpToolDefinition(entry.toolTitle) ? entry.toolTitle : entry.label;
}

function workEntryToolInput(
  entry: Pick<WorkLogPresentationEntry, "toolData" | "structuredPayload">,
): unknown {
  const item = entry.structuredPayload;
  const data = asRecord(entry.toolData);
  return item?.type === "dynamic_tool"
    ? item.input
    : (data?.arguments ?? data?.input ?? data?.rawInput);
}

function workEntryToolOutput(
  entry: Pick<WorkLogPresentationEntry, "toolData" | "structuredPayload">,
): unknown {
  const item = entry.structuredPayload;
  const data = asRecord(entry.toolData);
  return item?.type === "dynamic_tool"
    ? item.output
    : (data?.output ?? data?.result ?? data?.rawOutput ?? data?.content);
}

function t3ToolStatusKey(status: string | undefined) {
  return status === "inProgress" ||
    status === "completed" ||
    status === "failed" ||
    status === "declined" ||
    status === "stopped"
    ? status
    : "other";
}

function resolveT3McpToolPresentation(
  definition: T3McpToolDefinition | null,
  status: string | undefined,
  data: unknown,
  call: T3ToolSummaryCall,
  resolve: M,
) {
  if (!definition) return null;
  const detail = definition.labels[3];

  const actionKind =
    definition.summaryAction === "link-pr" ||
    definition.summaryAction === "unlink-pr" ||
    definition.summaryAction === "list-prs" ||
    definition.summaryAction === "watch-pr" ||
    definition.summaryAction === "unwatch-pr"
      ? definition.summaryAction
      : undefined;
  const payload = asRecord(data);
  const input =
    asRecord(payload?.arguments) ?? asRecord(payload?.input) ?? asRecord(payload?.rawInput);
  const urlTarget =
    typeof input?.url === "string" ? sourceControlClients.parseChangeRequestUrl(input.url) : null;
  const number = urlTarget?.link.number ?? input?.number;
  const { shortLabel } = (urlTarget?.definition ?? sourceControlClients.get(undefined))
    .changeRequest;
  const pullRequestNumber =
    actionKind !== undefined &&
    actionKind !== "list-prs" &&
    typeof number === "number" &&
    Number.isSafeInteger(number) &&
    number > 0
      ? number
      : null;
  const sentence = t3ToolSentence(definition.labels);
  const statusKey = t3ToolStatusKey(status);
  // A tool added to the shared table after `t3ToolSentences.ts` was generated.
  const [action, running, completed] = definition.labels;
  const fallbackVerb =
    status === "inProgress"
      ? running
      : status === "completed"
        ? completed
        : status === "failed"
          ? `Failed to ${action.toLowerCase()}`
          : status === "declined"
            ? `Declined to ${action.toLowerCase()}`
            : status === "stopped"
              ? `Stopped ${running.toLowerCase()}`
              : running;
  const outcomeLabel =
    status === "completed"
      ? t3ToolOutcomeLabel(
          definition.summaryAction,
          call,
          resolve,
          pullRequestNumber === null ? undefined : { label: shortLabel, number: pullRequestNumber },
        )
      : undefined;
  const displayName =
    outcomeLabel ??
    (sentence === undefined
      ? `${fallbackVerb} ${pullRequestNumber === null ? detail : `${shortLabel} #${pullRequestNumber}`}`
      : pullRequestNumber !== null && sentence.changeRequest !== undefined
        ? resolve(
            sentence.changeRequest({
              status: statusKey,
              changeRequest: shortLabel,
              number: String(pullRequestNumber),
            }),
          )
        : resolve(sentence.detail({ status: statusKey })));
  return {
    displayName,
    icon: definition.icon,
    ...(actionKind === undefined ? {} : { action: actionKind }),
  };
}

export function liveActivityToolStatus(status: string | undefined, presentTense: boolean) {
  if (
    status === "completed" ||
    status === "failed" ||
    status === "declined" ||
    status === "stopped" ||
    status === "idle"
  ) {
    return status;
  }
  if (presentTense || status === "inProgress") return "inProgress";
  return "completed";
}

export function workEntryCommandDescription(entry: WorkLogPresentationEntry, resolve: M) {
  const item = entry.structuredPayload;
  if (item?.type !== "command_execution") return undefined;
  const label = item.description?.trim();
  if (!label) return undefined;
  const status = entry.toolLifecycleStatus;
  if (status === "declined") return resolve(msg`Declined · ${{ label }}`);
  if (status === "stopped") return resolve(msg`Stopped · ${{ label }}`);
  if (status === "inProgress") return resolve(msg`Running · ${{ label }}`);
  if (workEntryDisplayIndicatesToolFailure(entry)) return resolve(msg`Failed · ${{ label }}`);
  return label;
}

export function genericCommandStatusLabel(
  status: ReturnType<typeof liveActivityToolStatus>,
  resolve: M = mSource,
) {
  return resolve(
    status === "inProgress"
      ? msg("Running command")
      : status === "failed"
        ? msg("Failed command")
        : status === "declined"
          ? msg("Declined command")
          : status === "stopped"
            ? msg("Stopped command")
            : msg("Ran command"),
  );
}

const GENERIC_COMMAND_TITLES = new Set(["Ran command", "Run command", "Command"]);

export function commandlessCommandLabel(
  entry: Pick<
    WorkLogPresentationEntry,
    "itemType" | "command" | "toolTitle" | "label" | "structuredPayload"
  >,
  status: ReturnType<typeof liveActivityToolStatus>,
  resolve: M = mSource,
): string | null {
  if (entry.itemType !== "command_execution" || entry.command?.trim()) return null;
  // The provider's own title, before a client substitutes its translated fallback.
  const title = (
    entry.structuredPayload ? entry.structuredPayload.title : entry.toolTitle || entry.label
  )?.trim();
  return !title || GENERIC_COMMAND_TITLES.has(normalizeCompactToolLabel(title))
    ? genericCommandStatusLabel(status, resolve)
    : null;
}

function toolSubject(value: unknown) {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text || text.startsWith("{") || text.startsWith("[")) return undefined;
  return text.replace(/\s+/gu, " ");
}

function commitSearchScope(input: Record<string, unknown> | null) {
  const repositories =
    input?.repository_full_name ?? input?.repository_url ?? input?.repository ?? input?.repo;
  const names = Array.isArray(repositories) ? repositories : [repositories];
  const owner = toolSubject(input?.owner);
  const scopes: string[] = [];
  for (const value of names) {
    const name = toolSubject(value);
    if (!name) continue;
    const path = name.includes(":")
      ? parseGitRemoteRepository(name)?.path
      : owner && !name.includes("/")
        ? `${owner}/${name}`
        : name;
    if (!path || !/^(?:[\w-]+\/)?[\w.-]+$/u.test(path)) continue;
    scopes.push(path);
    if (scopes.length === 3) return `${scopes[0]}, ${scopes[1]}, …`;
  }
  if (scopes.length) return scopes.join(", ");
  const org = toolSubject(input?.org);
  return org && /^[\w-]+$/u.test(org) ? `org:${org}` : undefined;
}

function integrationToolPresentation(
  entry: Pick<
    WorkLogPresentationEntry,
    "label" | "toolTitle" | "toolData" | "structuredPayload" | "itemType"
  >,
  resolve: M,
) {
  const item = entry.structuredPayload;
  const action = <
    Icon extends
      | "repository"
      | "file-text"
      | "search"
      | "code-search"
      | "git-commit"
      | "issue"
      | "comments"
      | "pull-request"
      | "globe"
      | "wrench",
  >(
    icon: Icon,
    title: string,
    subject?: string,
  ) => ({
    icon,
    displayName: truncate(subject ? `${title} · ${subject}` : title, 200),
    action: undefined,
  });
  if (item?.type === "web_search" && item.patterns?.length) {
    return action("globe", resolve(msg("Web search")), toolSubject(item.patterns[0]));
  }
  if (item?.type !== "dynamic_tool" && entry.itemType !== "dynamic_tool") return null;
  const raw = workEntryToolName(entry) ?? entry.toolTitle;
  const name = raw
    ?.split(/__|[.:/]/u)
    .at(-1)
    ?.replace(/^github_/iu, "")
    .toLowerCase();
  if (!name) return null;
  const input = asRecord(workEntryToolInput(entry));
  const query = toolSubject(input?.query ?? input?.q ?? input?.search_query ?? input?.pattern);
  const repo = toolSubject(input?.repository_full_name ?? input?.repository ?? input?.repo);
  const number = input?.issue_number ?? input?.pull_number ?? input?.pr_number ?? input?.number;
  const target =
    (typeof number === "number" || typeof number === "string") && /^\d+$/u.test(String(number))
      ? `${repo ?? ""}#${number}`
      : repo;
  switch (name) {
    case "search_repositories":
    case "search_repos":
      return action("repository", resolve(msg("Search repositories")), query);
    case "search_code":
      return action("code-search", resolve(msg("Search code")), query);
    case "search_commits": {
      const scope = commitSearchScope(input);
      const subject = query && scope ? `${truncate(query, 80)} · ${scope}` : (query ?? scope);
      return action("git-commit", resolve(msg("Search commits")), subject);
    }
    case "search_issues":
      return action("issue", resolve(msg("Search issues")), query);
    case "search":
      return action("search", resolve(msg("Search")), query);
    case "fetch_file":
    case "get_file_contents": {
      const path = toolSubject(input?.path ?? input?.file_path ?? input?.filePath);
      return action("file-text", resolve(msg("Read file")), path ?? repo);
    }
    case "fetch_issue":
    case "get_issue":
      return action("issue", resolve(msg("Issue")), target);
    case "fetch_issue_comments":
    case "list_issue_comments":
      return action("comments", resolve(msg("Issue comments")), target);
    case "fetch_pull_request":
    case "get_pull_request":
    case "fetch_pr":
      return action("pull-request", resolve(msg("Pull request")), target);
    default: {
      const label = normalizeCompactToolLabel(entry.label).toLowerCase();
      if (label !== name && label !== raw?.toLowerCase()) return null;
      if (!/^[a-z]+(?:_[a-z0-9]+)+$/u.test(name)) return null;
      return action("wrench", name[0]!.toUpperCase() + name.slice(1).replaceAll("_", " "));
    }
  }
}

export function resolveWorkEntryToolPresentation(
  entry: Pick<
    WorkLogPresentationEntry,
    "label" | "toolTitle" | "toolData" | "toolLifecycleStatus" | "structuredPayload" | "itemType"
  >,
  fallbackStatus?: "inProgress" | "completed",
  resolve: M = mSource,
) {
  const definition = resolveT3McpToolDefinition(
    workEntryToolName(entry),
    workEntryToolInput(entry),
  );
  if (!definition) return integrationToolPresentation(entry, resolve);
  const output = workEntryToolOutput(entry);
  const failed = t3ToolResultIndicatesFailure(output);
  const status = entry.toolLifecycleStatus ?? fallbackStatus;
  return resolveT3McpToolPresentation(
    definition,
    failed ? "failed" : status,
    entry.toolData,
    { input: workEntryToolInput(entry), output, outcome: "completed" },
    resolve,
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function workLogEntryIsToolLike(entry: WorkLogPresentationEntry): boolean {
  if (entry.tone === "tool" || entry.tone === "thinking" || entry.tone === "error") return true;
  if (entry.command !== undefined && entry.command.trim().length > 0) return true;
  if (entry.requestKind !== undefined) return true;
  return entry.itemType !== undefined && isToolLifecycleItemType(entry.itemType);
}

// These items populate `detail` with model prose, search queries, or prompts
// rather than tool output; scanning them misreads phrases like "ENOENT" or
// "exit code 1" as failures and rescans large prose blocks on long threads.
const NON_OUTPUT_DETAIL_ITEM_TYPES: ReadonlySet<WorkLogPresentationEntry["itemType"]> = new Set([
  "reasoning",
  "file_search",
  "web_search",
  "subagent",
  "approval_request",
  "user_input_request",
]);

function workEntryIndicatesToolFailureFromOutput(
  entry: WorkLogPresentationEntry,
  includeCommand: boolean,
): boolean {
  if (
    entry.tone === "error" ||
    entry.toolLifecycleStatus === "failed" ||
    entry.toolLifecycleStatus === "declined"
  ) {
    return true;
  }
  if (!workLogEntryIsToolLike(entry) || NON_OUTPUT_DETAIL_ITEM_TYPES.has(entry.itemType)) {
    return false;
  }
  if (
    resolveT3McpToolDefinition(workEntryToolName(entry)) &&
    t3ToolResultIndicatesFailure(workEntryToolOutput(entry))
  ) {
    return true;
  }
  const item = entry.structuredPayload;
  if (item?.type === "command_execution") {
    // The exit code outranks text in the output or the command itself.
    if (item.exitCode !== undefined) return item.exitCode !== 0;
    if (item.outputIndicatesFailure !== undefined) return item.outputIndicatesFailure;
    if (item.output && toolOutputIndicatesFailure(item.output.slice(0, 32_768))) {
      return true;
    }
  }
  const output = includeCommand
    ? [entry.detail, entry.command].filter(Boolean).join("\n")
    : (entry.detail ?? "");
  return output.length > 0 && toolOutputIndicatesFailure(output);
}

// Rows are re-derived on every timeline update but entries are reused while
// their item is unchanged, so these per-entry checks are computed once.
const entryChecks = new WeakMap<
  WorkLogPresentationEntry,
  { failure?: boolean; displayFailure?: boolean; action?: ToolGroupAction; program?: string }
>();

function checksFor(entry: WorkLogPresentationEntry) {
  let checks = entryChecks.get(entry);
  if (!checks) {
    checks = {};
    entryChecks.set(entry, checks);
  }
  return checks;
}

export function workEntryIndicatesToolFailure(entry: WorkLogPresentationEntry): boolean {
  return (checksFor(entry).failure ??= workEntryIndicatesToolFailureFromOutput(entry, true));
}

export function workEntryDisplayIndicatesToolFailure(entry: WorkLogPresentationEntry): boolean {
  return (checksFor(entry).displayFailure ??= workEntryIndicatesToolFailureFromOutput(
    entry,
    false,
  ));
}

export function isCommandCompletion(item: OrchestrationV2TurnItem | undefined): boolean {
  return (
    item?.type === "notification" && item.source.kind === "command" && item.outcome === "completed"
  );
}

export function workEntryIsFoldableTrailingActivity(entry: WorkLogPresentationEntry): boolean {
  return entry.toolLifecycleStatus !== "inProgress" && !workEntryDisplayIndicatesToolFailure(entry);
}

const HIDEABLE_TOOL_CALL_ITEM_TYPES: ReadonlySet<WorkLogPresentationEntry["itemType"]> = new Set([
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
]);

export function workEntryHiddenByToolCallVisibility(
  entry: WorkLogPresentationEntry,
  visibility: ToolCallVisibility,
): boolean {
  if (visibility === "showAll" || !HIDEABLE_TOOL_CALL_ITEM_TYPES.has(entry.itemType)) return false;
  if (visibility !== "hideSuccessful") return true;
  return entry.toolLifecycleStatus === "completed" && !workEntryDisplayIndicatesToolFailure(entry);
}

function workLogEntryIsLocalCodeSearch(entry: WorkLogPresentationEntry): boolean {
  return (
    entry.itemType === "file_search" ||
    (entry.itemType === "web_search" &&
      /\bgrep\b/i.test(normalizeCompactToolLabel(entry.toolTitle ?? entry.label)))
  );
}

export function workEntryFileAction(entry: WorkLogPresentationEntry) {
  const item = entry.structuredPayload;
  if (item?.type !== "file_change") return undefined;
  const action = fileChangeOperation(item);
  return action === "create" || action === "edit" ? action : undefined;
}

export function workEntryFileLabel(
  entry: WorkLogPresentationEntry,
  resolve: M,
  label = entry.changedFiles?.[0],
): string | undefined {
  const action = workEntryFileAction(entry);
  if (!action || !label) return undefined;
  const status = entry.toolLifecycleStatus;
  if (status === "declined") return resolve(msg`Declined · ${{ path: label }}`);
  if (status === "stopped") return resolve(msg`Stopped · ${{ path: label }}`);
  if (status === "failed")
    return action === "create"
      ? resolve(msg`Failed to create ${{ label }}`)
      : resolve(msg`Failed to edit ${{ label }}`);
  if (status === "inProgress")
    return action === "create"
      ? resolve(msg`Creating ${{ label }}`)
      : resolve(msg`Editing ${{ label }}`);
  if (status === "completed")
    return action === "create"
      ? resolve(msg`Created ${{ label }}`)
      : resolve(msg`Edited ${{ label }}`);
  return undefined;
}

export function toolGroupAction(entry: WorkLogPresentationEntry): ToolGroupAction {
  return (checksFor(entry).action ??= computeToolGroupAction(entry));
}

/**
 * The entry a live row names: the latest running one. A provider can mark a whole batch of calls
 * running at once, and a file read or search ends almost as soon as it starts, so one that still
 * looks running beside another running tool is waiting for it and gives way.
 */
export function latestRunningWork<T>(
  items: ReadonlyArray<T>,
  runningEntryOf: (item: T) => WorkLogPresentationEntry | null,
): T | undefined {
  let latest: T | undefined;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    const entry = runningEntryOf(item);
    if (entry === null) continue;
    const action = toolGroupAction(entry);
    const lookup = action === "read" || action === "file-search" || action === "code-search";
    if (latest === undefined) {
      if (!lookup) return item;
      latest = item;
    } else if (!lookup && action !== "update") {
      return item;
    }
  }
  return latest;
}

function computeToolGroupAction(entry: WorkLogPresentationEntry): ToolGroupAction {
  if (entry.itemType === "thread_created") return "thread-create";
  const presentation = resolveWorkEntryToolPresentation(entry);
  if (presentation?.action !== undefined) return presentation.action;
  if (presentation?.icon === "browser") return "browser";
  if (presentation?.icon === "device") return "device";
  if (entry.requestKind === "file-read" || entry.viewedImagePath !== undefined) return "read";
  if (entry.itemType === "approval_request" || entry.itemType === "user_input_request") {
    return workLogEntryIsToolLike(entry) ? "other" : "update";
  }
  const item = entry.structuredPayload;
  if (item?.type === "file_search" && item.title && item.pattern) {
    // File globs and content searches historically share the same wire item type.
    const globLabel = formatSearchToolLabel({ globPattern: item.pattern });
    if (globLabel && (item.title === globLabel || item.title.startsWith(`${globLabel} in `))) {
      return "file-search";
    }
  }
  const data = asRecord(entry.toolData) ?? {};
  const toolName =
    item?.type === "dynamic_tool"
      ? item.toolName
      : typeof data.toolName === "string"
        ? data.toolName
        : entry.toolTitle;
  const classified = classifyToolActivity({
    itemType:
      entry.itemType === "command_execution" ||
      entry.itemType === "file_change" ||
      entry.itemType === "web_search"
        ? entry.itemType
        : entry.itemType === "dynamic_tool"
          ? "dynamic_tool_call"
          : undefined,
    title: entry.toolTitle ?? entry.label,
    data: {
      ...data,
      ...(toolName ? { toolName } : {}),
    },
  });
  if (classified === "read") return "read";
  if (classified === "file_change" || entry.itemType === "file_change") return "edit";
  if (classified === "command" || entry.itemType === "command_execution" || entry.command) {
    return "command";
  }
  if (classified === "search") {
    return entry.itemType === "web_search" && !workLogEntryIsLocalCodeSearch(entry)
      ? "search"
      : "code-search";
  }
  if (workLogEntryIsLocalCodeSearch(entry)) return "code-search";
  if (entry.itemType === "web_search") return "search";
  if ((entry.changedFiles?.length ?? 0) > 0) return "edit";
  return workLogEntryIsToolLike(entry) ? "other" : "update";
}

export function workEntryViewedImagePath(entry: WorkLogPresentationEntry): string | null {
  // The file may not exist until the call runs, and an open row never retries a failed asset URL.
  return entry.toolLifecycleStatus === "failed" || entry.toolLifecycleStatus === "inProgress"
    ? null
    : viewedImagePathOf(entry);
}

/** The size the image's tool call recorded, used until the asset URL brings the file's own. */
export function workEntryViewedImageDimensions(
  entry: WorkLogPresentationEntry,
): AssetImageDimensions | undefined {
  const item = entry.structuredPayload;
  return item?.type === "dynamic_tool" ? item.viewedImageDimensions : undefined;
}

function viewedImagePathOf(entry: WorkLogPresentationEntry): string | null {
  return (
    viewedImagePreviewPath(entry.viewedImagePath) ??
    (toolGroupAction(entry) === "read" ? viewedImagePreviewPath(entry.detail) : undefined) ??
    null
  );
}

/** Distinct images the agent opened across a tool group, in viewing order. */
export function workEntriesViewedImagePaths(
  entries: ReadonlyArray<WorkLogPresentationEntry>,
): string[] {
  return workEntriesViewedImages(entries).flatMap(({ path, pending }) => (pending ? [] : path));
}

export interface ViewedImage {
  readonly path: string;
  /** Only running Reads opened it, so its file may not exist yet; show a placeholder, not a request. */
  readonly pending: boolean;
  readonly dimensions?: AssetImageDimensions;
}

/** {@link workEntriesViewedImagePaths}, plus the images a running Read is opening. */
export function workEntriesViewedImages(
  entries: ReadonlyArray<WorkLogPresentationEntry>,
): ViewedImage[] {
  const imagesByPath = new Map<string, ViewedImage>();
  for (const entry of entries) {
    if (entry.toolLifecycleStatus === "failed") continue;
    const path = viewedImagePathOf(entry);
    if (path === null) continue;
    const pending = entry.toolLifecycleStatus === "inProgress";
    const earlier = imagesByPath.get(path);
    const dimensions = workEntryViewedImageDimensions(entry) ?? earlier?.dimensions;
    imagesByPath.set(path, {
      path,
      pending: (earlier?.pending ?? true) && pending,
      ...(dimensions ? { dimensions } : {}),
    });
  }
  return [...imagesByPath.values()];
}

export interface ViewedImageAsset {
  readonly resource: Extract<AssetResource, { readonly _tag: "media-file" }>;
  readonly alt: string;
  readonly srcFragment: string;
}

export function resolveViewedImageAsset(
  path: string,
  input: {
    readonly threadId: ThreadId;
    readonly workspaceRoot?: string | null | undefined;
  },
): ViewedImageAsset | null {
  const source = viewedImageMarkdownSource(path);
  const imageSource = classifyMarkdownImageSource(source, input.workspaceRoot ?? ".");
  if (imageSource._tag !== "WorkspaceFile") return null;
  const resolvedFilePath =
    input.workspaceRoot == null && imageSource.path.startsWith("./")
      ? imageSource.path.slice(2)
      : imageSource.path;

  const media = resolveMediaSource(source, {
    threadId: input.threadId,
    workspaceRoot: input.workspaceRoot,
    resolvedFilePath,
  });
  if (media === null || media.access !== "environment") return null;
  return { resource: media.resource, alt: media.name, srcFragment: media.srcFragment };
}

function toolGroupEntryFiles(
  action: "edit" | "read",
  entry: WorkLogPresentationEntry,
): ReadonlyArray<string> {
  if (action === "edit") return entry.changedFiles ?? [];
  const item = entry.structuredPayload;
  return collectToolFilePaths(
    item?.type === "dynamic_tool" ? { input: item.input } : entry.toolData,
  );
}

/** Name a few of the tools or files behind a count, without revealing command arguments. */
export function toolGroupSubjects(entries: ReadonlyArray<WorkLogPresentationEntry>) {
  if (entries.length < 2) return undefined;
  const subjects = new Set<string>();
  // Bound the extra parsing cost even for a long run of identical commands.
  for (let i = Math.max(0, entries.length - 24); i < entries.length; i++) {
    const entry = entries[i]!;
    if (
      entry.itemType === "reasoning" ||
      entry.itemType === "notification" ||
      entry.itemType === "approval_request"
    )
      continue;
    const action = toolGroupAction(entry);
    if (action === "command" && !toolGroupStepDidNotHappen(action, entry)) {
      const command = entry.command;
      if (!command || command.length > 4096) continue;
      const program = (checksFor(entry).program ??= commandProgramName(command) ?? "");
      if (/^[\w.+-]{1,32}$/u.test(program)) subjects.add(program);
    } else if (
      action === "read" ||
      (action === "edit" && !toolGroupStepDidNotHappen(action, entry))
    ) {
      for (const path of toolGroupEntryFiles(action, entry)) {
        const name = path.split(/[\\/]/u).at(-1);
        if (name) subjects.add(name);
        if (subjects.size > 3) break;
      }
    }
    if (subjects.size > 3) break;
  }
  if (!subjects.size) return undefined;
  return [...subjects].slice(0, 3).join(" · ") + (subjects.size > 3 ? " …" : "");
}

function toolGroupActionCount(
  action: ToolGroupAction,
  entries: ReadonlyArray<WorkLogPresentationEntry>,
): number {
  if (action !== "edit" && action !== "read") return entries.length;
  const files = new Set<string>();
  let entriesWithoutFiles = 0;
  for (const entry of entries) {
    const entryFiles = toolGroupEntryFiles(action, entry);
    if (entryFiles.length === 0) {
      entriesWithoutFiles += 1;
    } else {
      for (const file of entryFiles) files.add(file);
    }
  }
  return files.size + entriesWithoutFiles;
}

/** A command that exits with an error still ran, so only a declined one counts as not happening. */
function toolGroupStepDidNotHappen(
  action: "edit" | "command",
  entry: WorkLogPresentationEntry,
): boolean {
  if (entry.toolLifecycleStatus === "declined") return true;
  const nonExecutionKind = entry.structuredPayload?.toolNonExecutionKind;
  // A stopped step may have run until Stop; any other kind on it, such as Claude's
  // "user-rejected", does not say which.
  if (entry.toolLifecycleStatus === "stopped") {
    return nonExecutionKind === TOOL_STOPPED_AWAITING_APPROVAL;
  }
  if (entry.toolLifecycleStatus !== "failed") return false;
  // Claude reports a declined call as failed and marks it as never executed.
  return action === "edit" || nonExecutionKind !== undefined;
}

function summarizeToolGroupAction(
  action: ToolGroupAction,
  entries: ReadonlyArray<WorkLogPresentationEntry>,
  resolve: M,
): string {
  if (action !== "edit" && action !== "command") {
    return toolGroupActionLabel(action, toolGroupActionCount(action, entries), resolve);
  }
  const happened = entries.filter((entry) => !toolGroupStepDidNotHappen(action, entry));
  if (happened.length > 0) {
    return toolGroupActionLabel(action, toolGroupActionCount(action, happened), resolve);
  }
  const count = toolGroupActionCount(action, entries);
  return action === "edit"
    ? resolve(
        msg`${plural(
          { count },
          {
            one: part`Tried to change ${{ count }} file`,
            other: part`Tried to change ${{ count }} files`,
          },
        )}`,
      )
    : resolve(
        msg`${plural(
          { count },
          {
            one: part`Tried to run ${{ count }} command`,
            other: part`Tried to run ${{ count }} commands`,
          },
        )}`,
      );
}

function toolGroupActionLabel(action: ToolGroupAction, count: number, resolve: M): string {
  switch (action) {
    case "link-pr":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Linked ${{ count }} pull request`,
            other: part`Linked ${{ count }} pull requests`,
          },
        )}`,
      );
    case "unlink-pr":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Unlinked ${{ count }} pull request`,
            other: part`Unlinked ${{ count }} pull requests`,
          },
        )}`,
      );
    case "watch-pr":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Watching ${{ count }} pull request`,
            other: part`Watching ${{ count }} pull requests`,
          },
        )}`,
      );
    case "unwatch-pr":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Stopped watching ${{ count }} pull request`,
            other: part`Stopped watching ${{ count }} pull requests`,
          },
        )}`,
      );
    case "list-prs":
      return resolve(
        msg`${plural(
          { count },
          {
            "=1": "Checked linked pull requests",
            other: part`Checked linked pull requests ${{ count }} times`,
          },
        )}`,
      );
    case "read":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Read ${{ count }} file`,
            other: part`Read ${{ count }} files`,
          },
        )}`,
      );
    case "edit":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Changed ${{ count }} file`,
            other: part`Changed ${{ count }} files`,
          },
        )}`,
      );
    case "command":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Ran ${{ count }} command`,
            other: part`Ran ${{ count }} commands`,
          },
        )}`,
      );
    case "thread-create":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Created ${{ count }} thread`,
            other: part`Created ${{ count }} threads`,
          },
        )}`,
      );
    case "device":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Used device controls ${{ count }} time`,
            other: part`Used device controls ${{ count }} times`,
          },
        )}`,
      );
    case "browser":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Used browser ${{ count }} time`,
            other: part`Used browser ${{ count }} times`,
          },
        )}`,
      );
    case "search":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Searched the web ${{ count }} time`,
            other: part`Searched the web ${{ count }} times`,
          },
        )}`,
      );
    case "file-search":
      return resolve(msg("Searched files"));
    case "code-search":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Searched code ${{ count }} time`,
            other: part`Searched code ${{ count }} times`,
          },
        )}`,
      );
    case "other":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Used ${{ count }} tool`,
            other: part`Used ${{ count }} tools`,
          },
        )}`,
      );
    case "update":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Received ${{ count }} update`,
            other: part`Received ${{ count }} updates`,
          },
        )}`,
      );
  }
}

function joinClauses(items: ReadonlyArray<string>, resolve: M, locale = "en"): string {
  if (items.length === 2) {
    return resolve(msg`${{ first: items[0]! }} and ${{ second: items[1]! }}`);
  }
  return formatConjunctionList(items, locale, resolve);
}

function t3ToolSummaryCall(entry: WorkLogPresentationEntry): T3ToolSummaryCall {
  return {
    input: workEntryToolInput(entry),
    output: workEntryToolOutput(entry),
    outcome:
      entry.toolLifecycleStatus === "failed" ||
      entry.toolLifecycleStatus === "declined" ||
      entry.tone === "error"
        ? "failed"
        : entry.toolLifecycleStatus === "completed"
          ? "completed"
          : "unfinished",
  };
}

function summaryActionPriority(action: ToolGroupAction | T3McpToolSummaryAction): number {
  switch (action) {
    case "command":
    case "edit":
    case "delegate":
    case "task-cancel":
    case "thread-create":
    case "thread-send":
    case "thread-interrupt":
    case "workflow-stop":
    case "background-wait":
    case "schedule-create":
    case "schedule-update":
    case "schedule-delete":
    case "schedule-run":
    case "thread-configure":
    case "thread-fork":
    case "thread-merge":
    case "thread-organize":
    case "thread-update":
    case "queue-edit":
    case "queue-cancel":
    case "queue-reorder":
    case "queue-steer":
    case "question-respond":
    case "worktree-handoff":
    case "project-create":
    case "project-update":
    case "project-delete":
    case "project-clone":
    case "environment-update":
    case "theme-set":
    case "widget-set":
    case "widget-delete":
    case "mcp-server-update":
    case "mcp-server-remove":
    case "attachment-prepare":
    case "attachment-discard":
    case "attachment-send":
      return 0;
    case "other":
    case "update":
    case "tool-search":
      return 2;
    default:
      return 1;
  }
}

// Approvals and completion notices report on other steps, so counting them inflates the total.
function summarizedSteps(
  entries: ReadonlyArray<WorkLogPresentationEntry>,
): ReadonlyArray<WorkLogPresentationEntry> {
  const steps = entries.filter(
    (entry) => entry.itemType !== "approval_request" && entry.itemType !== "notification",
  );
  return steps.length > 0 ? steps : entries;
}

export function summarizeToolGroup(
  entries: ReadonlyArray<WorkLogPresentationEntry>,
  resolve: M = mSource,
  locale?: string,
): {
  summary: string;
  hasFailure: boolean;
} {
  const toolEntries = entries.filter((entry) => entry.itemType !== "reasoning");
  if (entries.length > 0 && toolEntries.length === 0) {
    return {
      summary:
        entries.length === 1
          ? resolve(msg({ context: "noun, a reasoning step" })`Thought`)
          : resolve(msg`Thought (×${{ count: entries.length }})`),
      hasFailure: false,
    };
  }
  entries = summarizedSteps(toolEntries);
  const groups = new Map<
    ToolGroupAction | T3McpToolSummaryAction,
    {
      action: ToolGroupAction;
      t3Action: T3McpToolSummaryAction | null;
      entries: WorkLogPresentationEntry[];
    }
  >();
  const sources = new Map<string, ToolActivitySource>();
  for (const entry of entries) {
    const t3Action = resolveT3McpSummaryAction(
      workEntryToolName(entry),
      t3ToolSummaryCall(entry).input,
    );
    if (entry.toolSource && t3Action === null) {
      sources.set(entry.toolSource.key, entry.toolSource);
      continue;
    }
    const action = toolGroupAction(entry);
    const key = t3Action ?? action;
    const group = groups.get(key);
    if (group) group.entries.push(entry);
    else groups.set(key, { action, t3Action, entries: [entry] });
  }
  const summaries = [...groups].map(([action, group], index) => ({
    index,
    count: group.entries.length,
    priority: summaryActionPriority(action),
    ...(group.t3Action
      ? summarizeT3ToolCalls(group.t3Action, group.entries.map(t3ToolSummaryCall), resolve)
      : {
          label: summarizeToolGroupAction(group.action, group.entries, resolve),
          failedCount: group.entries.filter(workEntryDisplayIndicatesToolFailure).length,
        }),
  }));
  const selected =
    summaries.length <= 3
      ? summaries
      : [...summaries]
          .sort((a, b) => a.priority - b.priority || a.index - b.index)
          .slice(0, 2)
          .sort((a, b) => a.index - b.index);
  const labels = selected.map(({ label }) => label);
  if (sources.size > 0) {
    const sourceValues = [...sources.values()];
    const sourceNames = [...new Set(sourceValues.map((source) => source.name))];
    const names = joinClauses(sourceNames, resolve, locale);
    const allIntegrations = sourceValues.every((source) => source.kind === "integration");
    labels.unshift(
      allIntegrations
        ? resolve(
            msg`${plural(
              { count: sourceNames.length },
              {
                "=1": part`Used ${{ names }} integration`,
                other: part`Used ${{ names }} integrations`,
              },
            )}`,
          )
        : resolve(msg`Used ${{ names }}`),
    );
  }
  const sourcedCount = entries.filter(
    (entry) =>
      entry.toolSource !== undefined &&
      resolveT3McpToolDefinition(workEntryToolName(entry)) === null,
  ).length;
  const remainingCount =
    entries.length - sourcedCount - selected.reduce((count, group) => count + group.count, 0);
  if (remainingCount > 0) {
    labels.push(
      resolve(
        msg`${plural(
          { count: remainingCount },
          {
            one: part`Performed ${{ count: remainingCount }} other action`,
            other: part`Performed ${{ count: remainingCount }} other actions`,
          },
        )}`,
      ),
    );
  }
  // German capitalizes nouns mid-sentence, so only the non-noun starts in the German
  // catalog's summary labels are lowercased; keep this list in step with that catalog.
  const isGerman = /^de(?:-|$)/i.test(locale ?? "");
  const lowercaseGermanLead =
    /^(?:An|Auf|Nach|Beobachtet|Eingereihte|Geplante|Offene|Verknüpft(?:e)?|Versucht|Set up)\b/u;
  const sentenceLabels = labels.map((label, index) =>
    index === 0 || (isGerman && !lowercaseGermanLead.test(label))
      ? label
      : label.charAt(0).toLowerCase() + label.slice(1),
  );
  const summary = joinClauses(sentenceLabels, resolve, locale);
  return { summary, hasFailure: summaries.some((group) => group.failedCount > 0) };
}

export function toolGroupSummaryKind(
  entries: ReadonlyArray<WorkLogPresentationEntry>,
): ToolGroupSummaryKind {
  const toolEntries = entries.filter((entry) => entry.itemType !== "reasoning");
  if (entries.length > 0 && toolEntries.length === 0) return "reasoning";
  entries = summarizedSteps(toolEntries);
  const firstIcon = entries[0] && resolveWorkEntryToolPresentation(entries[0])?.icon;
  if (
    (firstIcon === "pull-request" || firstIcon === "git-commit") &&
    entries.every(
      (entry, index) => index === 0 || resolveWorkEntryToolPresentation(entry)?.icon === firstIcon,
    )
  )
    return firstIcon;
  const actions = new Set(entries.map(toolGroupAction));
  if (actions.size !== 1) return "mixed";
  const action = actions.values().next().value!;
  if (action !== "other") return action;
  const fallbackKinds = new Set(
    entries.map((entry): ToolGroupSummaryKind => {
      if (entry.itemType === "dynamic_tool") return "dynamic-tool";
      if (entry.itemType === "subagent") return "agent-tool";
      if (entry.tone === "thinking") return "agent-tool";
      if (entry.tone === "tool") return "tone-tool";
      return "other";
    }),
  );
  return fallbackKinds.size === 1 ? fallbackKinds.values().next().value! : "mixed";
}

const isBlank = (char: string) => char === "" || /\s/.test(char);
const isPunctuation = (char: string) => /[\p{P}\p{S}]/u.test(char);
const isPathSeparator = (char: string) => char === "/" || char === "\\";
const codeSpanPattern = /(?<!`)(`+)(?!`)[^]*?(?<!`)\1(?!`)/g;

// Removes the `**` pairs Markdown reads as bold and keeps code spans, exponents (`2**3`) and
// globstars (`src/**`). A pair whose ends could both be literal is bold around one word, or around
// a path with no other asterisk in it (`**/my dir/**`), unless its paragraph has another globstar:
// `**/*.ts, **/foo/** and dist/**` is three globs.
function stripBoldMarkers(text: string): string {
  if (!text.includes("**")) return text;
  const codeSpans = [...text.matchAll(codeSpanPattern)].map(
    (match) => [match.index, match.index + match[0].length] as const,
  );
  let codeSpan = 0;
  const removed = new Set<number>();
  let pathPairs: number[] = [];
  let pathRuns: number[] = [];
  let openers: Array<{
    index: number;
    end: number;
    certain: boolean;
    path: boolean;
    unclosed: boolean;
  }> = [];
  let scanned = 0;
  // A thought is read while it streams, so bold that has not closed yet is still bold.
  const endParagraph = () => {
    for (const opener of openers) if (opener.unclosed) removed.add(opener.index);
    if (pathRuns.every((index) => removed.has(index) || pathPairs.includes(index))) {
      for (const index of pathPairs) removed.add(index);
    }
    openers = [];
    pathPairs = [];
    pathRuns = [];
  };
  for (const match of text.matchAll(/(?<!\*)\*{2,3}(?!\*)/g)) {
    const index = match.index;
    const end = index + match[0].length;
    while (codeSpan < codeSpans.length && codeSpans[codeSpan]![1] <= index) codeSpan++;
    if (codeSpan < codeSpans.length && index > codeSpans[codeSpan]![0]) continue;
    if (/\n[ \t]*\n/.test(text.slice(scanned, index))) endParagraph();
    scanned = end;
    const prev = text[index - 1] ?? "";
    const next = text[end] ?? "";
    if (isPathSeparator(prev) || isPathSeparator(next)) pathRuns.push(index);
    // A backslash escapes the asterisk after it.
    if (prev === "\\" || (prev === "/" && isPathSeparator(next))) continue;
    const leftFlanking =
      !isBlank(next) && (!isPunctuation(next) || isBlank(prev) || isPunctuation(prev));
    const rightFlanking =
      !isBlank(prev) && (!isPunctuation(prev) || isBlank(next) || isPunctuation(next));
    const opener = openers.at(-1);
    if (opener && rightFlanking) {
      const inner = text.slice(opener.end, index);
      const certain = opener.certain || (!leftFlanking && prev !== "/");
      const aroundPath = opener.path && prev === "/" && !inner.includes("*");
      if (certain || !/\s/.test(inner) || aroundPath) {
        if (!certain && aroundPath) pathPairs.push(opener.index, index);
        else removed.add(opener.index).add(index);
        openers.pop();
        continue;
      }
    }
    if (!leftFlanking) continue;
    openers.push({
      index,
      end,
      // After a closing bracket it is an exponent: `(a+b)**2`.
      certain: !rightFlanking && !isPathSeparator(next) && !/[)\]}]/.test(prev),
      path: !rightFlanking && isPathSeparator(next),
      unclosed: isBlank(prev) && /[\p{L}\p{N}`]/u.test(next),
    });
  }
  endParagraph();
  let stripped = "";
  let from = 0;
  for (const index of [...removed].sort((a, b) => a - b)) {
    stripped += text.slice(from, index);
    from = index + 2;
  }
  return stripped + text.slice(from);
}

// Every `[` before the same `]` fails alike, so brackets that are no link are matched and kept whole:
// retrying from each one is quadratic.
const unlinkedText = (markdown: string) =>
  markdown
    .replace(
      /!?\[([^\]]*)(?:$|\](\((?:\\.|[^\\()]|\((?:\\.|[^\\()])*\))*\))?)/g,
      (match, label: string, destination?: string) => (destination === undefined ? match : label),
    )
    .replace(/^[ \t]*(?:#{1,6}|[-*+]|\d+\.)[ \t]+/gm, "");

const plainText = (unlinked: string) =>
  stripBoldMarkers(unlinked)
    .replace(/`+|~~/g, "")
    .replace(/(^|[^\w*])\*(?!\s)([^*\n]+)(?<!\s)\*(?![\w*])/g, "$1$2")
    .replace(/(^|\W)_(?![\s_])((?:[^_\n]|(?<=\w)_(?=\w))+)(?<![\s_])_(?!\w)/g, "$1$2")
    .replace(/\s+/g, " ");

// Keep only the latest result of each scan. A provider can rewrite earlier lines,
// so reuse it only when the entire scanned prefix still matches.
function matchingPrefix<T extends { source: string }>(source: string, cached: T | undefined) {
  return cached && source.slice(0, cached.source.length) === cached.source ? cached : undefined;
}

let lastWorkEntry: { source: string; text: string } | undefined;

export function collapseWorkEntryWhitespace(value: string): string {
  const source = value.trim();
  // Trimming before caching means a whitespace run never straddles the join.
  const previous = matchingPrefix(source, lastWorkEntry);
  const text =
    (previous?.text ?? "") + source.slice(previous?.source.length ?? 0).replace(/\s+/g, " ");
  lastWorkEntry = { source, text };
  return text;
}

const maxThoughtPrefix = 2_048;

function firstSentence(text: string): string | undefined {
  // CJK sentences end in full-width marks with no space after them.
  const end = /[.?!]["'”’)]?(?=\s)|[。！？]["'”’）」』]?/.exec(text);
  return end ? text.slice(0, end.index + end[0].length) : undefined;
}

const leadingHeadingPattern = /^\s*\*\*([^*\r\n]+)\*\*[ \t]*\r?(?:\n|$)/;
const headingLinePattern = /^ {0,3}\*\*([^*\r\n]+)\*\*[ \t]*\r?$/;
const fenceLinePattern = /^( {0,3}(?:(?:[-+*]|\d{1,9}[.)])[ \t]{1,4})+)? {0,3}(`{3,}|~{3,})/;

export function codexReasoningHeading(
  item: OrchestrationV2TurnItem | null | undefined,
  currentText?: string | null,
): string | undefined {
  if (item?.type !== "reasoning" || item.nativeItemRef?.driver !== "codex" || item.textOmitted)
    return undefined;
  const text = currentText ?? item.text;
  if (text.length > 200) return undefined;
  return headingLinePattern.exec(text.trim())?.[1]?.trim() || undefined;
}

interface HeadingScan {
  source: string;
  lineStart: number;
  heading: string;
  fence: { marker: string; indent: number } | undefined;
}

let lastHeadingScan: HeadingScan | undefined;

// Some providers concatenate every `**Heading**` section of a thought into one reasoning item;
// track the newest completed heading outside fenced code blocks.
function latestThoughtHeading(markdown: string): string | undefined {
  let heading = leadingHeadingPattern.exec(markdown)?.[1];
  if (heading === undefined) return undefined;
  const scan = matchingPrefix(markdown, lastHeadingScan);
  heading = scan?.heading ?? heading;
  let fence = scan?.fence;
  let lineStart = scan?.lineStart ?? 0;
  let lineEnd = markdown.indexOf("\n", scan?.source.length ?? 0);
  // Skip the final unterminated line: it may still be streaming (`**Note:**` before ` more text`).
  while (lineEnd !== -1) {
    const line = markdown.slice(lineStart, lineEnd);
    // A list item's fence ends when a nonblank line leaves the item.
    if (fence?.indent && line.slice(0, fence.indent).trim()) fence = undefined;
    const content = line.slice(fence?.indent ?? 0);
    const match = fenceLinePattern.exec(content);
    if (match) {
      const marker = match[2]!;
      const indent = match[1]?.length ?? 0;
      const info = content.slice(match[0].length);
      if (!fence) {
        if (marker[0] === "~" || !info.includes("`")) fence = { marker, indent };
      } else if (!indent && marker.startsWith(fence.marker) && info.trim() === "") {
        fence = undefined;
      }
    } else if (!fence) {
      heading = headingLinePattern.exec(line)?.[1] ?? heading;
    }
    lineStart = lineEnd + 1;
    lineEnd = markdown.indexOf("\n", lineStart);
  }
  lastHeadingScan = { source: markdown, lineStart, heading, fence };
  return heading;
}

let completedLines: { source: string; text: string; hasSentence: boolean } | undefined;

// Markdown cannot change complete lines that come before any link or bold. Keep the last partial
// line out of the cache because a delimiter or list marker can still close there.
function streamedThoughtText(markdown: string): string {
  const previous = matchingPrefix(markdown, completedLines);
  if (previous?.hasSentence) return previous.text;
  const offset = previous?.source.length ?? 0;
  const rest = markdown.slice(offset);
  const unsafe = markdown.length <= maxThoughtPrefix ? 0 : rest.search(/\[|\*\*/);
  let text = previous?.text ?? "";
  const end = (unsafe === -1 ? rest : rest.slice(0, unsafe)).lastIndexOf("\n") + 1;
  if (end > 0) {
    const block = plainText(unlinkedText(rest.slice(0, end))).trimStart();
    const sentence = firstSentence(block);
    text += sentence ?? block;
    completedLines = {
      source: markdown.slice(0, offset + end),
      text,
      hasSentence: sentence !== undefined,
    };
    if (sentence !== undefined) return text;
  }
  if (unsafe !== -1) {
    const whole = plainText(unlinkedText(markdown)).trim();
    return firstSentence(whole) ?? whole;
  }
  const tail = plainText(unlinkedText(rest.slice(end))).trim();
  return tail ? text + (firstSentence(tail) ?? tail) : text.trimEnd();
}

// When the caller will truncate, two UTF-16 units per code point plus one extra
// code point suffice to detect overflow and locate the final grapheme boundary.
export function liveThoughtLine(
  detail: string,
  sliceSource?: (text: string) => string,
  previewLength = Infinity,
): string {
  const enough = 2 * (previewLength + 1);
  const heading = latestThoughtHeading(detail);
  const source = heading ?? detail;
  const markdown = sliceSource ? sliceSource(source) : source;
  if (heading !== undefined) return plainText(unlinkedText(markdown)).trim();
  // Read short prefixes, doubling in length, until one shows the first sentence. Only links and code
  // spans reach across a blank line, and bold across a single newline, so a prefix with none left
  // open reads the same as the whole text up to its end. One that fails costs a full parse on top,
  // so prefixes stay short.
  const start = markdown.slice(0, maxThoughtPrefix);
  for (const boundary of [/\n[ \t]*\n/g, /\n/g]) {
    while (boundary.exec(start) && boundary.lastIndex * 2 < markdown.length) {
      const prefix = markdown.slice(0, boundary.lastIndex);
      boundary.lastIndex *= 2;
      if (prefix.length < enough && !/[.?!][^\s\p{L}\p{N}.?!]*\s|[。！？]/u.test(prefix)) continue;
      const unlinked = unlinkedText(prefix);
      if (unlinked.includes("[")) continue;
      if (unlinked.includes("**")) {
        if (!/\n[ \t]*\n$/.test(prefix)) break;
        // Code spans only decide which `**` are kept, so they matter only when the prefix has some.
        if (unlinked.replace(codeSpanPattern, "").includes("`")) continue;
      }
      const text = plainText(unlinked).trimStart();
      const sentence = firstSentence(text);
      if (sentence !== undefined) return sentence;
      if (text.trimEnd().length >= enough) return text;
    }
  }
  // In plain prose even a single space is a safe boundary. Keep the whitespace
  // so a list marker or sentence at the cut is read with its following delimiter.
  if (markdown.length > start.length && !/[[*_]/.test(start)) {
    const end =
      Math.max(start.lastIndexOf(" "), start.lastIndexOf("\n"), start.lastIndexOf("\t")) + 1;
    const text = plainText(unlinkedText(start.slice(0, end))).trimStart();
    const sentence = firstSentence(text);
    if (sentence !== undefined) return sentence;
    if (text.trimEnd().length >= enough) return text;
  }
  return streamedThoughtText(markdown);
}
