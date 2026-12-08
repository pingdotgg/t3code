import {
  isGenericCommandApprovalDetail,
  resolveApprovalItemCommandDetail,
  type ThreadPendingApproval,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import { linkRequestTargetName } from "@t3tools/client-runtime/link-request";
import {
  selectRetainedTurnFoldAssistantIds,
  turnItemFoldReplyEntry,
  type TurnFoldReplyEntry,
} from "@t3tools/client-runtime/turn-fold-replies";
import {
  turnItemIsWithdrawnReply,
  turnItemIsWorkspacePreparation,
} from "@t3tools/client-runtime/state/turn-item-presentation";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import {
  isLiveSubagentTurnItem,
  waitingOnSubagentsLabel,
} from "@t3tools/client-runtime/state/subagentRuntime";
import { extractToolActivityPresentation } from "@t3tools/client-runtime/work-log/tool-presentation";
import {
  turnItemDetailRevision,
  turnItemHasDetail,
  turnItemNeedsDetailFetch,
} from "@t3tools/client-runtime/work-log/item-detail";
import {
  commandDisplayText,
  commandProgramName,
} from "@t3tools/client-runtime/work-log/command-label";
import {
  commandlessCommandLabel,
  contextCompactionLabel,
  liveThoughtLine,
  toolItemForDisplay,
  workEntryDisplayIndicatesToolFailure,
  liveActivityToolStatus,
  toolGroupAction,
  resolveWorkEntryToolPresentation,
  summarizeToolGroup,
  toolGroupSummaryKind,
  workEntriesViewedImages,
  type ToolGroupSummaryKind,
  type ViewedImage,
  type WorkLogPresentationEntry,
  type WorkLogToolLifecycleStatus,
  workEntryHiddenByToolCallVisibility,
} from "@t3tools/client-runtime/work-log/presentation";
import type { ToolCallVisibility } from "@t3tools/contracts/settings";
import {
  resolveT3McpToolDefinition,
  type T3McpToolLogo,
  type T3McpToolPresentation,
} from "@t3tools/shared/t3McpToolPresentation";
import { resolveT3McpToolPresentation } from "@t3tools/shared/t3McpToolPresentationCopy";
import type {
  ChatAttachment,
  MessageId,
  OrchestrationV2Actor,
  OrchestrationV2CreationSource,
  OrchestrationV2ExecutionNode,
  OrchestrationMessageContext,
  OrchestrationV2GetTurnItemInput,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2RunAttempt,
  OrchestrationV2RunStatus,
  OrchestrationV2TurnItem,
  OrchestrationV2UserMessageInputIntent,
  RunAttemptId,
  ScheduledTaskId,
  TurnItemId,
} from "@t3tools/contracts";
import { idleCompactionOf, isCompactionCommandMessage, RunId, ThreadId } from "@t3tools/contracts";
import {
  classifyToolActivity,
  collectToolFilePaths,
  isJavaScriptReplTool,
} from "@t3tools/shared/toolActivity";
import {
  dynamicToolTitle,
  formatReadToolLabel,
  formatSearchToolLabel,
} from "@t3tools/shared/toolActivityCopy";
import { claudeResumeCompactionAge } from "@t3tools/shared/claudeCompaction";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { fileDisplayName } from "@t3tools/shared/path";
import { truncate } from "@t3tools/shared/String";
import type { HtmlRenderReference } from "@t3tools/shared/htmlRender";
import type { McpAppReference } from "@t3tools/shared/mcpApp";
import {
  compactDynamicToolOutput,
  htmlRenderFromToolItem,
  sentMessageFromToolItem,
  mcpAppFromToolItem,
} from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import { msg, plural, part, type Msg } from "gt-react-native";
import { runStopReasonLabel } from "@t3tools/client-runtime/contract-labels";
import { m, type MessageResolver } from "../i18n/messages";
import {
  IDLE_COMPACTION_TITLES,
  IDLE_COMPACTING_LABELS,
} from "@t3tools/client-runtime/user-message";

export type PendingApproval = ThreadPendingApproval;
export type PendingUserInput = ThreadPendingUserInput;

export interface ThreadFeedActivity {
  readonly id: string;
  readonly createdAt: string;
  readonly runId: RunId | null;
  readonly attemptId: RunAttemptId | null;
  readonly summary: string;
  readonly detail: string | null;
  readonly canExpand: boolean;
  readonly fetchesDetail: boolean;
  readonly getFullDetail: () => string | null;
  readonly getCopyText: () => string;
  readonly icon:
    | "agent"
    | "alert"
    | "browser"
    | "computer"
    | "code"
    | "check"
    | "command"
    | "edit"
    | "eye"
    | "globe"
    | "search"
    | "stop"
    | "hammer"
    | "lock"
    | "message"
    | "warning"
    | "wrench"
    | "zap";
  readonly logo: T3McpToolLogo | null;
  readonly toolLike: boolean;
  readonly prominent: boolean;
  readonly status: "success" | "failure" | "neutral" | null;
  readonly lifecycleStatus: WorkLogToolLifecycleStatus;
  readonly workEntry: WorkLogPresentationEntry;
  readonly groupedToolDetail?: boolean;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
}

export interface ThreadFeedMessage {
  readonly context?: import("@t3tools/contracts").OrchestrationMessageContext | undefined;
  readonly id: MessageId;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly runId: RunId | null;
  readonly streaming: boolean;
  readonly inputIntent?: OrchestrationV2UserMessageInputIntent;
  readonly createdBy?: OrchestrationV2Actor;
  readonly creationSource?: OrchestrationV2CreationSource;
  readonly scheduledTaskId?: ScheduledTaskId;
  readonly senderThreadId?: ThreadId;
  readonly linkedSender?: import("@t3tools/contracts").OrchestrationV2LinkedSender;
  readonly idleCompaction?: import("@t3tools/contracts").OrchestrationV2IdleCompaction;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
  readonly sourceThreadId: ThreadId;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly projectedItem?: OrchestrationV2ProjectedTurnItem;
}

export interface LocalThreadMessage {
  readonly id: MessageId;
  readonly role: string;
  readonly text: string;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
  readonly streaming: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

type RawThreadFeedEntry = (
  | {
      readonly type: "message";
      readonly id: string;
      readonly createdAt: string;
      readonly message: ThreadFeedMessage;
    }
  | {
      readonly type: "activity";
      readonly id: string;
      readonly createdAt: string;
      readonly runId: RunId | null;
      readonly activity: ThreadFeedActivity;
    }
  | {
      readonly type: "html-render";
      readonly id: string;
      readonly createdAt: string;
      readonly runId: RunId | null;
      readonly render: HtmlRenderReference;
    }
  | {
      readonly type: "sent-message";
      readonly id: string;
      readonly createdAt: string;
      readonly runId: RunId | null;
      readonly text: string;
    }
  | {
      readonly type: "mcp-app";
      readonly id: string;
      readonly createdAt: string;
      readonly runId: RunId | null;
      /** The thread and item that own the app; a fork's inherited app is its source's. */
      readonly sourceThreadId: ThreadId;
      readonly itemId: TurnItemId;
      readonly revision: string;
      readonly app: McpAppReference;
    }
) & { readonly historyEndOrdinal?: number | undefined };

export type ThreadFeedEntry = ThreadFeedEntryContent & {
  readonly continuesWorkLog?: boolean;
  readonly historyEndOrdinal?: number | undefined;
};

export function feedEntryHistoryEndOrdinal(entry: ThreadFeedEntry): number | undefined {
  if (entry.type === "message") return entry.message.projectedItem?.item.ordinal;
  if (entry.type === "activity-group") {
    return entry.activities.at(-1)?.projectedItem.item.ordinal;
  }
  return entry.historyEndOrdinal;
}

type ThreadFeedEntryContent =
  | Extract<RawThreadFeedEntry, { type: "message" | "html-render" | "sent-message" | "mcp-app" }>
  | {
      readonly type: "activity-group";
      readonly id: string;
      readonly createdAt: string;
      readonly runId: RunId | null;
      readonly activities: ReadonlyArray<ThreadFeedActivity>;
    }
  | {
      readonly type: "work-toggle";
      readonly id: string;
      readonly createdAt: string;
      readonly runId: RunId | null;
      readonly groupId: string;
      readonly hiddenCount: number;
      readonly expanded: boolean;
      readonly summary: string;
      readonly summaryKind: ToolGroupSummaryKind;
      readonly toolSurface?: WorkLogPresentationEntry["toolSurface"];
      readonly toolIcon?: WorkLogPresentationEntry["toolIcon"];
      /** The group's tool source, so a client can show an icon the provider didn't send. */
      readonly toolSourceKey?: string;
      readonly summaryToolIcon?: "browser" | "device" | "t3-code" | "pull-request";
      readonly hasFailure: boolean;
      readonly live: boolean;
      readonly shimmer: boolean;
      readonly currentOperation?: string;
    }
  | {
      /** Images the agent opened in the tool group above, kept visible while the group is collapsed. */
      readonly type: "viewed-images";
      readonly id: string;
      readonly createdAt: string;
      readonly runId: RunId | null;
      readonly images: ReadonlyArray<ViewedImage>;
    }
  | {
      readonly type: "run-fold";
      readonly deferredWorkItemIds?: ReadonlyArray<string>;
      readonly currentOperation?: string;
      readonly canExpand?: boolean;
      readonly failed?: boolean;
      readonly interrupted?: boolean;
      readonly activityRunId?: RunId | null;
      readonly workingSince?: string;
      /** A reply is streaming above the live row, so it shows only its activity dots. */
      readonly quiet?: boolean;
      readonly id: string;
      readonly createdAt: string;
      readonly runId: RunId;
      readonly label: string;
      readonly expanded: boolean;
    }
  | {
      readonly type: "thinking";
      readonly id: string;
      readonly createdAt: string;
      readonly runId: RunId | null;
      readonly label?: string;
      /** Shown instead of "Thinking" while the provider has not started a turn. */
      readonly providerStartingLabel?: string;
      /** The starting provider's driver, whose logo replaces the thinking icon. */
      readonly providerStartingDriver?: string;
    };

export interface ThreadFeedLatestRun {
  readonly runId: RunId;
  readonly status: OrchestrationV2RunStatus;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly turnEnded?: boolean;
  readonly providerStartingLabel?: string;
  readonly providerStartingLabelMsg?: string | Msg;
  readonly providerStarting?: { readonly driver: string };
}

/** Long Android headers can ANR despite one-line display; cap labels only, preserving expanded and copied text. */
const WORK_LOG_LABEL_MAX_LENGTH = 200;

function compactWorkEntryText(value: string): string {
  return truncate(value.replace(/\s+/gu, " "), WORK_LOG_LABEL_MAX_LENGTH);
}

export function workEntryRowLabel(
  entry: WorkLogPresentationEntry,
  expanded = false,
  resolve: MessageResolver = m,
): string {
  if (entry.itemType === "fork") return entry.label;
  if (expanded && entry.itemType === "reasoning")
    return entry.toolLifecycleStatus === "inProgress"
      ? resolve(msg("Thinking"))
      : resolve(msg("Thought"));
  const presentation = resolveWorkEntryToolPresentation(entry, undefined, resolve);
  if (presentation) return presentation.displayName;
  if (entry.command?.trim()) return compactWorkEntryText(commandDisplayText(entry.command));
  const commandless = commandlessCommandLabel(
    entry,
    liveActivityToolStatus(entry.toolLifecycleStatus, false),
    resolve,
  );
  if (commandless) return commandless;
  const action = toolGroupAction(entry);
  const isToolRead = action === "read" && entry.itemType === "dynamic_tool";
  const isSearch = action === "file-search" || action === "code-search" || action === "search";
  if (isSearch) {
    const toolData =
      entry.toolData !== null &&
      typeof entry.toolData === "object" &&
      !Array.isArray(entry.toolData)
        ? (entry.toolData as Record<string, unknown>)
        : undefined;
    const searchLabel =
      entry.itemType === "file_search" ? entry.label : formatSearchToolLabel(toolData, resolve);
    if (searchLabel) return searchLabel;
  }
  if (isToolRead) {
    const [firstPath] = entry.changedFiles ?? collectToolFilePaths(entry.toolData);
    if (firstPath) {
      return formatReadToolLabel(
        fileDisplayName(firstPath),
        Math.max(0, (entry.changedFiles?.length ?? 1) - 1),
        resolve,
      );
    }
    if (!expanded) return resolve(msg("Read file"));
  }
  const preview =
    entry.command ??
    (isToolRead || (!expanded && isSearch) ? null : entry.detail) ??
    (entry.changedFiles?.length
      ? entry.changedFiles.length === 1
        ? fileDisplayName(entry.changedFiles[0]!)
        : resolve(
            msg`${{ path: fileDisplayName(entry.changedFiles[0]!) }} +${{ count: String(entry.changedFiles.length - 1) }} more`,
          )
      : null);
  if (expanded) return preview?.trim() ? truncate(preview, WORK_LOG_LABEL_MAX_LENGTH) : entry.label;
  return preview ? compactWorkEntryText(preview) || entry.label : entry.label;
}

type ThreadFeedActivityGroup = Extract<ThreadFeedEntry, { readonly type: "activity-group" }>;

// Immutable source rows let retained history keep its identities while the active item streams.
const projectedEntriesCache = new WeakMap<
  OrchestrationV2ProjectedTurnItem,
  {
    readonly attemptId: RunAttemptId | null;
    readonly locale: string | undefined;
    readonly resolvedApprovalPrompt?: string | undefined;
    readonly entries: ReadonlyArray<RawThreadFeedEntry>;
  }
>();
const localMessageEntriesCache = new WeakMap<
  LocalThreadMessage,
  Extract<RawThreadFeedEntry, { readonly type: "message" }>
>();
const activityGroupsCache = new WeakMap<ThreadFeedActivity, ThreadFeedActivityGroup>();
const presentedActivityGroupsCache = new WeakMap<
  ThreadFeedActivityGroup,
  {
    readonly isWorking: boolean;
    readonly liveOperation: LiveOperation | null;
    readonly windowsHost: boolean;
    readonly locale: string | undefined;
    readonly rows: ReadonlyArray<ThreadFeedEntry>;
  }
>();
const runFoldRowsCache = new WeakMap<
  ThreadFeedEntry,
  Extract<ThreadFeedEntry, { readonly type: "run-fold" }>
>();
let cachedThinkingRow: Extract<ThreadFeedEntry, { readonly type: "thinking" }> | null = null;

export function isContextCompactionActivityGroup(entry: ThreadFeedActivityGroup): boolean {
  return (
    entry.activities.length === 1 && entry.activities[0]?.projectedItem.item.type === "compaction"
  );
}

export function threadFeedCompactionLabels(
  feed: ReadonlyArray<ThreadFeedEntry>,
  resolve: MessageResolver = m,
) {
  const labelsByRunId = new Map<RunId, { title: string; compacting: string }>();
  const labelsByEntryId = new Map<string, { title: string; compacting: string }>();
  const pendingResumeAgeByRunId = new Map<RunId, string>();
  for (const entry of feed) {
    const reason = entry.type === "message" ? idleCompactionOf(entry.message) : undefined;
    if (entry.type === "message" && entry.message.runId !== null && reason !== undefined) {
      labelsByRunId.set(entry.message.runId, {
        title: resolve(IDLE_COMPACTION_TITLES[reason]),
        compacting: resolve(IDLE_COMPACTING_LABELS[reason]),
      });
    } else if (entry.type === "activity-group" && entry.runId !== null) {
      if (isContextCompactionActivityGroup(entry)) {
        const age = pendingResumeAgeByRunId.get(entry.runId);
        const labels =
          labelsByRunId.get(entry.runId) ??
          (age === undefined
            ? undefined
            : {
                title: resolve(msg`Context compacted after ${{ age }} idle`),
                compacting: resolve(msg("Compacting…")),
              });
        if (labels) labelsByEntryId.set(entry.id, labels);
        pendingResumeAgeByRunId.delete(entry.runId);
      }
      for (const activity of entry.activities) {
        const age = activity.workEntry.questionAnswer
          ? claudeResumeCompactionAge(activity.workEntry.questionAnswer)
          : null;
        if (age !== null) pendingResumeAgeByRunId.set(entry.runId, age);
      }
    }
  }
  return labelsByEntryId;
}

function isResumeCompactionAnswerGroup(entry: ThreadFeedActivityGroup): boolean {
  return entry.activities.every((activity) => {
    const answer = activity.workEntry.questionAnswer;
    return answer !== undefined && claudeResumeCompactionAge(answer) !== null;
  });
}

export function isContextHandoffActivityGroup(entry: ThreadFeedActivityGroup): boolean {
  return (
    entry.activities.length === 1 && entry.activities[0]?.projectedItem.item.type === "handoff"
  );
}

export function isSecretRequestActivityGroup(entry: ThreadFeedActivityGroup): boolean {
  return (
    entry.activities.length === 1 &&
    entry.activities[0]?.projectedItem.item.type === "secret_request"
  );
}

export function isFeedbackRequestActivityGroup(entry: ThreadFeedActivityGroup): boolean {
  return (
    entry.activities.length === 1 &&
    entry.activities[0]?.projectedItem.item.type === "feedback_request"
  );
}

export function isHandoffRequestActivityGroup(entry: ThreadFeedActivityGroup): boolean {
  return (
    entry.activities.length === 1 &&
    entry.activities[0]?.projectedItem.item.type === "handoff_request"
  );
}

export function isLinkRequestActivityGroup(entry: ThreadFeedActivityGroup): boolean {
  return (
    entry.activities.length === 1 && entry.activities[0]?.projectedItem.item.type === "link_request"
  );
}

function isUserInputActivityGroup(entry: ThreadFeedActivityGroup): boolean {
  return entry.activities.some((activity) => activity.workEntry.questionAnswer !== undefined);
}

function capitalizePhrase(value: string): string {
  const trimmed = value.trim();
  return trimmed.length === 0 ? value : `${trimmed.charAt(0).toUpperCase()}${trimmed.slice(1)}`;
}

function memoizeValue<T>(build: () => T): () => T {
  let value: T;
  let initialized = false;
  return () => {
    if (!initialized) {
      value = build();
      initialized = true;
    }
    return value;
  };
}

function itemIsToolLike(item: OrchestrationV2TurnItem): boolean {
  return (
    item.type === "reasoning" ||
    item.type === "command_execution" ||
    item.type === "file_change" ||
    item.type === "file_search" ||
    item.type === "web_search" ||
    item.type === "approval_request" ||
    item.type === "user_input_request" ||
    item.type === "dynamic_tool" ||
    item.type === "subagent"
  );
}

function itemIsProminent(item: OrchestrationV2TurnItem): boolean {
  return (
    item.type === "fork" ||
    item.type === "thread_created" ||
    item.type === "run_interrupt_result" ||
    item.type === "system_notice" ||
    item.type === "proposed_plan" ||
    item.type === "secret_request" ||
    item.type === "feedback_request" ||
    item.type === "handoff_request" ||
    item.type === "link_request"
  );
}

function itemStatus(item: OrchestrationV2TurnItem): ThreadFeedActivity["status"] {
  if (item.type === "notification") return item.outcome === "failed" ? "failure" : null;
  if (item.type === "error") {
    if (item.status === "failed")
      return item.failure.class === "usage_limit" ? "neutral" : "failure";
    return item.status === "completed" ? "success" : "neutral";
  }
  if (!itemIsToolLike(item)) return null;
  if (item.status === "failed") return "failure";
  return item.status === "completed" ? "success" : "neutral";
}

function itemLifecycleStatus(item: OrchestrationV2TurnItem): WorkLogToolLifecycleStatus {
  switch (item.status) {
    case "pending":
    case "running":
    case "waiting":
      return "inProgress";
    case "idle":
      return "idle";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
    case "interrupted":
      return item.toolNonExecutionKind === "declined" ? "declined" : "stopped";
  }
}

function itemWorkLogTone(item: OrchestrationV2TurnItem): WorkLogPresentationEntry["tone"] {
  if (item.type === "error") return "info";
  if (item.type === "reasoning") return "thinking";
  switch (item.type) {
    case "command_execution":
    case "file_change":
    case "file_search":
    case "web_search":
    case "dynamic_tool":
    case "subagent":
      return "tool";
    default:
      return "info";
  }
}

function backgroundWorkOutcomeIcon(
  outcome: Extract<OrchestrationV2TurnItem, { type: "notification" }>["outcome"],
): ThreadFeedActivity["icon"] {
  switch (outcome) {
    case "failed":
      return "alert";
    case "cancelled":
      return "stop";
    case "completed":
    case "unknown":
      return "check";
    case "updated":
      return "hammer";
  }
}

function itemIcon(item: OrchestrationV2TurnItem): ThreadFeedActivity["icon"] {
  if (item.type === "notification") {
    const source = item.source;
    switch (source.kind) {
      case "subagent":
      case "delegated_task":
        return backgroundWorkOutcomeIcon(item.outcome);
      case "command":
        return "command";
      case "monitor":
        return "eye";
      case "background_task":
      case "system":
        return "zap";
      default:
        source satisfies never;
        return "zap";
    }
  }
  if (item.type === "dynamic_tool") {
    const classified = classifyToolActivity({
      itemType: "dynamic_tool_call",
      data: { toolName: item.toolName ?? undefined, input: item.input },
    });
    if (classified === "read") {
      return "eye";
    }
    if (classified === "search") return "search";
  }
  switch (item.type) {
    case "reasoning":
      return "agent";
    case "command_execution":
      return "command";
    case "file_change":
      return "edit";
    case "file_search":
      return "search";
    case "web_search":
      return "globe";
    case "approval_request":
      return item.requestKind === "command"
        ? "command"
        : item.requestKind === "file-change"
          ? "edit"
          : item.requestKind === "file-read"
            ? "eye"
            : item.requestKind === "permission"
              ? "lock"
              : "message";
    case "user_input_request":
    case "user_message":
    case "assistant_message":
      return "message";
    case "dynamic_tool":
      return isJavaScriptReplTool(item.toolName) ? "code" : "wrench";
    case "subagent":
      return "hammer";
    case "system_notice":
      return item.level === "info" ? "zap" : "warning";
    case "run_interrupt_request":
    case "run_interrupt_result":
      return "stop";
    case "error":
      return item.failure.class === "usage_limit"
        ? item.status === "completed"
          ? "check"
          : "warning"
        : "alert";
    case "checkpoint":
    case "proposed_plan":
    case "todo_list":
      return "check";
    case "compaction":
    case "handoff":
    case "fork":
    case "thread_created":
      return "zap";
    case "secret_request":
      return "lock";
    case "feedback_request":
      return "message";
    case "handoff_request":
      return "computer";
    case "link_request":
      return "globe";
  }
}

function itemToolPresentation(
  item: OrchestrationV2TurnItem,
  resolve: MessageResolver,
): T3McpToolPresentation | null {
  if (item.type !== "dynamic_tool") {
    return null;
  }
  return (
    resolveT3McpToolPresentation(item.toolName, item.input, resolve) ??
    resolveT3McpToolPresentation(item.title, item.input, resolve)
  );
}

const SINGLE_DELEGATED_TASK_SUMMARY = /^Delegated task(?: "(.+)")? (finished|failed|stopped)$/s;
const SINGLE_SUBAGENT_SUMMARY = /^Subagent(?: "(.+)")? (finished|failed|was stopped|stopped)$/s;
// Multi-subagent notifications join reports with `" and subagent` / `", subagent` inside the quotes.
const MULTI_SUBAGENT_SEPARATOR =
  /"(?: (?:finished|failed|was stopped|updated))?(?:, | and )subagent(?: |$)/;

// The server puts the outcome last, which a one-line row truncates away; lead with it instead.
function formatNotificationSummary(
  item: Extract<OrchestrationV2TurnItem, { type: "notification" }>,
  resolve: MessageResolver,
): string {
  if (item.source.kind === "delegated_task" && item.source.taskIds.length > 1) {
    return item.summary;
  }
  const pattern =
    item.source.kind === "delegated_task"
      ? SINGLE_DELEGATED_TASK_SUMMARY
      : item.source.kind === "subagent"
        ? SINGLE_SUBAGENT_SUMMARY
        : null;
  const match = pattern?.exec(item.summary);
  if (!match) return item.summary;
  const title = match[1];
  const verb = match[2];
  if (item.source.kind === "subagent" && title && MULTI_SUBAGENT_SEPARATOR.test(title)) {
    return item.summary;
  }
  if (item.source.kind === "delegated_task") {
    if (verb === "failed") {
      return title
        ? resolve(msg`Delegated task failed · ${{ title }}`)
        : resolve(msg("Delegated task failed"));
    }
    if (verb === "stopped") {
      return title
        ? resolve(msg`Delegated task stopped · ${{ title }}`)
        : resolve(msg("Delegated task stopped"));
    }
    return title
      ? resolve(msg`Delegated task finished · ${{ title }}`)
      : resolve(msg("Delegated task finished"));
  }
  if (verb === "failed") {
    return title ? resolve(msg`Subagent failed · ${{ title }}`) : resolve(msg("Subagent failed"));
  }
  if (verb === "was stopped" || verb === "stopped") {
    return title ? resolve(msg`Subagent stopped · ${{ title }}`) : resolve(msg("Subagent stopped"));
  }
  return title ? resolve(msg`Subagent finished · ${{ title }}`) : resolve(msg("Subagent finished"));
}

/**
 * A single delegated task's summary named for the model that ran it, e.g. "Opus 5.5 task finished ·
 * Review". Null when the item is not one delegated task's outcome.
 */
export function formatDelegatedTaskModelSummary(
  item: OrchestrationV2TurnItem,
  model: string,
  resolve: MessageResolver,
): string | null {
  if (
    item.type !== "notification" ||
    item.source.kind !== "delegated_task" ||
    item.source.taskIds.length !== 1
  ) {
    return null;
  }
  const match = SINGLE_DELEGATED_TASK_SUMMARY.exec(item.summary);
  if (!match) return null;
  const title = match[1];
  if (match[2] === "failed") {
    return title
      ? resolve(msg`${{ model }} task failed · ${{ title }}`)
      : resolve(msg`${{ model }} task failed`);
  }
  if (match[2] === "stopped") {
    return title
      ? resolve(msg`${{ model }} task stopped · ${{ title }}`)
      : resolve(msg`${{ model }} task stopped`);
  }
  return title
    ? resolve(msg`${{ model }} task finished · ${{ title }}`)
    : resolve(msg`${{ model }} task finished`);
}

function itemSummary(
  item: OrchestrationV2TurnItem,
  toolPresentation: T3McpToolPresentation | null,
  resolve: MessageResolver,
): string {
  if (item.type === "notification") return formatNotificationSummary(item, resolve);
  if (item.type === "system_notice") return item.message;
  if (item.type === "compaction") return contextCompactionLabel(item, resolve);
  const title =
    (item.type === "dynamic_tool"
      ? dynamicToolTitle(item.toolName, item.input, item.title, resolve)
      : undefined) ?? item.title?.trim();
  if (item.type === "subagent")
    return formatSubagentDisplayTitle(title || resolve(msg("Subagent")));
  if (title) return toolPresentation?.displayName ?? capitalizePhrase(title);
  switch (item.type) {
    case "reasoning":
      return resolve(msg("Thinking"));
    case "command_execution":
      return resolve(msg({ context: "noun, a shell command the agent ran" })`Command`);
    case "file_change":
      return item.changes !== undefined && item.changes.length > 1
        ? resolve(
            msg`${plural(
              { count: item.changes.length },
              {
                one: part`Changed ${{ count: item.changes.length }} file`,
                other: part`Changed ${{ count: item.changes.length }} files`,
              },
            )}`,
          )
        : resolve(msg`Changed ${{ fileName: item.fileName }}`);
    case "file_search":
      return (
        item.title?.trim() || formatSearchToolLabel(item, resolve) || resolve(msg("Searched files"))
      );
    case "web_search":
      return resolve(msg("Searched the web"));
    case "approval_request":
      return resolve(msg("Approval requested"));
    case "user_input_request":
      return resolve(msg("Input requested"));
    case "checkpoint":
      return resolve(msg("Checkpoint captured"));
    case "run_interrupt_request":
      return resolve(msg("Interrupt requested"));
    case "run_interrupt_result":
      return resolve(msg("Run interrupted"));
    case "error":
      return item.failure.class === "usage_limit"
        ? resolve(msg("Usage limit reached"))
        : resolve(msg("Provider error"));
    case "handoff":
      return resolve(msg("Context handed off"));
    case "fork":
      return resolve(msg("Thread forked"));
    case "thread_created":
      return resolve(msg("Thread created"));
    case "secret_request":
      return item.label;
    case "feedback_request":
      return resolve(msg("Feedback for the T3 team"));
    case "handoff_request":
      return resolve(msg("Move this thread"));
    case "link_request":
      return resolve(msg`Link ${{ target: linkRequestTargetName(item, resolve) }}`);
    case "dynamic_tool": {
      const classified = classifyToolActivity({
        itemType: "dynamic_tool_call",
        data: { toolName: item.toolName ?? undefined, input: item.input },
      });
      if (classified === "read") {
        const [path] = collectToolFilePaths({ input: item.input });
        return formatReadToolLabel(path ?? "", 0, resolve);
      }
      if (classified === "search") {
        return (
          formatSearchToolLabel({ input: item.input }, resolve) ??
          item.toolName ??
          resolve(msg("Tool call"))
        );
      }
      return toolPresentation?.displayName ?? item.toolName ?? resolve(msg("Tool call"));
    }
    case "proposed_plan":
      return resolve(msg("Proposed plan"));
    case "todo_list":
      return resolve(msg("Plan updated"));
    case "user_message":
      return resolve(msg("User message"));
    case "assistant_message":
      return resolve(msg("Assistant message"));
  }
}

function itemPreview(item: OrchestrationV2TurnItem, resolve: MessageResolver): string | null {
  switch (item.type) {
    case "reasoning":
      return item.text || null;
    case "command_execution":
      return item.input || null;
    case "file_change":
      return item.fileName;
    case "file_search":
      return item.pattern ?? null;
    case "web_search":
      return item.patterns?.join(", ") ?? null;
    case "approval_request":
      return item.prompt ?? null;
    case "user_input_request":
      return item.questions.map((question) => question.question).join(" · ") || null;
    case "checkpoint": {
      const count = item.filesTotal?.count ?? item.files.length;
      return item.files.length === 1 && count === 1
        ? (item.files[0]?.path ?? null)
        : resolve(
            msg`${plural(
              { count },
              {
                one: part`${{ count }} changed file`,
                other: part`${{ count }} changed files`,
              },
            )}`,
          );
    }
    case "run_interrupt_request":
    case "run_interrupt_result":
      return item.message ? runStopReasonLabel(item.message, resolve) : null;
    case "system_notice":
      return item.message || null;
    case "error":
      return item.failure.message;
    case "compaction":
    case "handoff":
      return item.summary ?? null;
    case "fork":
    case "thread_created":
      return item.targetThreadId;
    case "secret_request":
    case "link_request":
      return item.reason || null;
    case "feedback_request":
      return item.preview.subject;
    case "handoff_request":
      return item.acceptedLabel ?? item.label ?? null;
    case "subagent":
      return item.result ?? item.progress ?? item.prompt;
    case "dynamic_tool":
      return null;
    case "notification":
      return item.detail ?? null;
    case "proposed_plan":
      return item.markdown || null;
    case "todo_list":
      return resolve(
        msg`${{ completed: item.steps.filter((step) => step.status === "completed").length }}/${{ total: item.steps.length }} completed`,
      );
    case "user_message":
    case "assistant_message":
      return item.text || null;
  }
}

function toWorkLogEntry(
  item: OrchestrationV2TurnItem,
  createdAt: string,
  summary: string,
  detail: string | null,
  resolve: MessageResolver,
): WorkLogPresentationEntry {
  const title = item.title?.trim() || null;
  const common = {
    ...extractToolActivityPresentation(item),
    id: item.id,
    createdAt,
    label: summary,
    tone: itemWorkLogTone(item),
    itemType: item.type,
    toolLifecycleStatus: itemLifecycleStatus(item),
    structuredPayload: item,
    ...(item.type === "user_input_request" && item.questionAnswer
      ? { questionAnswer: item.questionAnswer }
      : {}),
  } as const;

  switch (item.type) {
    case "reasoning":
      return { ...common, ...(item.text ? { detail: item.text } : {}) };
    case "command_execution":
      return {
        ...common,
        command: item.input,
        rawCommand: item.input,
        toolTitle:
          title ?? resolve(msg({ context: "noun, a shell command the agent ran" })`Command`),
        toolData: item,
      };
    case "file_change":
      return {
        ...common,
        changedFiles: item.changes?.length
          ? item.changes.map((change) => change.path)
          : [item.fileName],
        toolTitle: title ?? resolve(msg("File change")),
        toolData: item,
      };
    case "file_search":
      return {
        ...common,
        ...(item.pattern ? { detail: item.pattern } : {}),
        toolTitle: title ?? resolve(msg("File search")),
        toolData: item,
      };
    case "web_search":
      return {
        ...common,
        ...(item.patterns?.length ? { detail: item.patterns.join(", ") } : {}),
        toolTitle: title ?? resolve(msg("Web search")),
        toolData: item,
      };
    case "checkpoint":
      return { ...common, changedFiles: item.files.map((file) => file.path), toolData: item };
    case "approval_request":
      return {
        ...common,
        ...(item.prompt ? { detail: item.prompt } : {}),
        requestKind: item.requestKind,
        toolData: item,
      };
    case "dynamic_tool":
      return {
        ...common,
        toolTitle:
          title ?? item.toolName ?? resolve(msg({ context: "noun, an agent tool call" })`Tool`),
        toolData: { input: item.input, output: item.output },
      };
    default:
      return { ...common, ...(detail ? { detail } : {}), toolData: item };
  }
}

export function formatItemFullDetail(
  row: OrchestrationV2ProjectedTurnItem,
  item: OrchestrationV2TurnItem,
): string {
  return JSON.stringify(
    {
      visibility: row.visibility,
      sourceThreadId: row.sourceThreadId,
      sourceItemId: row.sourceItemId,
      item: toolItemForDisplay(item),
    },
    null,
    2,
  );
}

export function formatItemCopyText(
  row: OrchestrationV2ProjectedTurnItem,
  item: OrchestrationV2TurnItem,
  resolve: MessageResolver = m,
  options?: { readonly isRead?: boolean },
): string {
  if (item.type === "proposed_plan") {
    return `${item.markdown.trimEnd()}\n`;
  }
  const summary = itemSummary(item, itemToolPresentation(item, resolve), resolve);
  const detail = item.type === "notification" ? null : itemPreview(item, resolve);
  const fullDetail =
    item.type === "dynamic_tool" && options?.isRead
      ? collectToolFilePaths(item).join("\n") || null
      : item.type === "notification"
        ? item.detail?.trim() || null
        : formatItemFullDetail(row, item);
  return [summary, detail, fullDetail]
    .filter(
      (value, index, values): value is string => Boolean(value) && values.indexOf(value) === index,
    )
    .join("\n");
}

const COPY_DETAIL_FETCH_TIMEOUT_MS = 3_000;

export type WorkRowTurnItemFetcher = (
  request: OrchestrationV2GetTurnItemInput,
  signal: AbortSignal,
) => Promise<OrchestrationV2TurnItem | null>;

export async function resolveWorkRowCopyText(input: {
  readonly row: ThreadFeedActivity;
  readonly fetchedItem: OrchestrationV2TurnItem | null;
  readonly isRead: boolean;
  readonly resolve?: MessageResolver;
  readonly fetchTurnItem: WorkRowTurnItemFetcher;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}): Promise<string | null> {
  const resolve = input.resolve ?? m;
  if (input.fetchedItem !== null) {
    return formatItemCopyText(input.row.projectedItem, input.fetchedItem, resolve, {
      isRead: input.isRead,
    });
  }
  if (!input.row.fetchesDetail) {
    return input.row.getCopyText();
  }
  if (input.signal?.aborted) {
    return null;
  }
  const fetchController = new AbortController();
  const abortFetch = () => fetchController.abort();
  input.signal?.addEventListener("abort", abortFetch, { once: true });
  const timeoutMs = input.timeoutMs ?? COPY_DETAIL_FETCH_TIMEOUT_MS;
  const timer = timeoutMs > 0 ? setTimeout(() => fetchController.abort(), timeoutMs) : undefined;
  try {
    const item = await input.fetchTurnItem(
      {
        threadId: input.row.projectedItem.sourceThreadId,
        itemId: input.row.projectedItem.sourceItemId,
        revision: turnItemDetailRevision(input.row.projectedItem.item),
      },
      fetchController.signal,
    );
    if (input.signal?.aborted) {
      return null;
    }
    return item !== null
      ? formatItemCopyText(input.row.projectedItem, item, resolve, { isRead: input.isRead })
      : input.row.getCopyText();
  } catch {
    return input.signal?.aborted ? null : input.row.getCopyText();
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    input.signal?.removeEventListener("abort", abortFetch);
  }
}

export interface WorkRowCopyRequest {
  readonly row: ThreadFeedActivity;
  readonly fetchedItem: OrchestrationV2TurnItem | null;
  readonly isRead: boolean;
  readonly fetchTurnItem: WorkRowTurnItemFetcher;
}

export interface WorkRowCopyCoordinator {
  copy(
    input: WorkRowCopyRequest & {
      readonly resolve?: MessageResolver;
      readonly onCopy: (rowId: string, value: string) => void;
      readonly timeoutMs?: number;
    },
  ): Promise<void>;
  cancel(): void;
}

export interface WorkRowCopyCoordinatorOptions {
  readonly onCopyStart?: () => void;
}

export function createWorkRowCopyCoordinator(
  options?: WorkRowCopyCoordinatorOptions,
): WorkRowCopyCoordinator {
  let generation = 0;
  let activeController: AbortController | null = null;

  const cancel = () => {
    generation += 1;
    activeController?.abort();
    activeController = null;
  };

  const copy: WorkRowCopyCoordinator["copy"] = (input) => {
    options?.onCopyStart?.();
    generation += 1;
    const requestGeneration = generation;
    activeController?.abort();
    activeController = null;

    const resolve = input.resolve ?? m;
    if (input.fetchedItem !== null) {
      input.onCopy(
        input.row.id,
        formatItemCopyText(input.row.projectedItem, input.fetchedItem, resolve, {
          isRead: input.isRead,
        }),
      );
      return Promise.resolve();
    }
    if (!input.row.fetchesDetail) {
      input.onCopy(input.row.id, input.row.getCopyText());
      return Promise.resolve();
    }

    const controller = new AbortController();
    activeController = controller;
    return resolveWorkRowCopyText({
      row: input.row,
      fetchedItem: null,
      isRead: input.isRead,
      resolve,
      signal: controller.signal,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      fetchTurnItem: input.fetchTurnItem,
    })
      .then((text) => {
        if (activeController === controller) {
          activeController = null;
        }
        if (text !== null && requestGeneration === generation && !controller.signal.aborted) {
          input.onCopy(input.row.id, text);
        }
      })
      .finally(() => {
        if (activeController === controller) {
          activeController = null;
        }
      });
  };

  return { copy, cancel };
}

function toFeedActivity(
  row: OrchestrationV2ProjectedTurnItem,
  attemptId: RunAttemptId | null,
  resolve: MessageResolver,
  resolvedApprovalPrompt?: string,
): ThreadFeedActivity {
  const item =
    resolvedApprovalPrompt !== undefined && row.item.type === "approval_request"
      ? { ...row.item, prompt: resolvedApprovalPrompt }
      : row.item;
  const toolPresentation = itemToolPresentation(item, resolve);
  const summary = itemSummary(item, toolPresentation, resolve);
  const detail = item.type === "notification" ? null : itemPreview(item, resolve);
  const createdAt = DateTime.formatIso(item.startedAt ?? item.updatedAt);
  const workEntry = toWorkLogEntry(item, createdAt, summary, detail, resolve);
  const readPaths =
    item.type === "dynamic_tool" && toolGroupAction(workEntry) === "read"
      ? collectToolFilePaths(item)
      : null;
  const getFullDetail = memoizeValue(() =>
    item.type === "proposed_plan"
      ? item.markdown
      : readPaths
        ? readPaths.join("\n") || null
        : item.type === "notification"
          ? item.detail?.trim() || null
          : formatItemFullDetail(row, item),
  );
  const getCopyText = memoizeValue(() =>
    item.type === "proposed_plan"
      ? `${item.markdown.trimEnd()}\n`
      : [summary, detail, getFullDetail()]
          .filter(
            (value, index, values): value is string =>
              Boolean(value) && values.indexOf(value) === index,
          )
          .join("\n"),
  );
  return {
    id: `${row.visibility}:${row.sourceThreadId}:${row.sourceItemId}`,
    createdAt,
    runId: item.runId,
    attemptId,
    summary,
    detail,
    canExpand:
      !(item.type === "error" && item.status === "failed") &&
      ((item.type === "dynamic_tool" && item.output != null) ||
        (readPaths
          ? readPaths.length > 0 || turnItemNeedsDetailFetch(item)
          : turnItemHasDetail(item) || workEntry.questionAnswer !== undefined)),
    fetchesDetail: turnItemNeedsDetailFetch(item),
    getFullDetail,
    getCopyText,
    icon: workEntry.toolSurface ?? itemIcon(item),
    logo: toolPresentation?.logo ?? null,
    toolLike: itemIsToolLike(item),
    prominent: itemIsProminent(item) || (item.type === "error" && item.status === "failed"),
    status:
      item.type === "error" && item.failure.class === "usage_limit"
        ? itemStatus(item)
        : workEntryDisplayIndicatesToolFailure(workEntry)
          ? "failure"
          : itemStatus(item),
    lifecycleStatus: itemLifecycleStatus(item),
    workEntry,
    projectedItem: row,
  };
}

function isEmptyMessage(entry: RawThreadFeedEntry): boolean {
  return (
    entry.type === "message" &&
    entry.message.text.trim().length === 0 &&
    entry.message.attachments.length === 0
  );
}

function activityNeedsAttention(activity: ThreadFeedActivity): boolean {
  const item = activity.projectedItem.item;
  return (
    (activity.status === "failure" && !activity.toolLike) ||
    activity.lifecycleStatus === "declined" ||
    ((item.type === "approval_request" || item.type === "user_input_request") &&
      activity.lifecycleStatus === "inProgress")
  );
}

/**
 * `onRestart` hears each entry after which no group is open, with the grouped
 * length so far: the entries before it group the same whatever follows.
 */
function groupAdjacentActivities(
  entries: ReadonlyArray<RawThreadFeedEntry>,
  childrenByRun: ReadonlyMap<RunId, ReadonlySet<string>>,
  onRestart?: (entryIndex: number, groupedLength: number) => void,
): ThreadFeedEntry[] {
  const grouped: ThreadFeedEntry[] = [];
  let firstActivityEntry: Extract<RawThreadFeedEntry, { readonly type: "activity" }> | null = null;
  let openGroupActivities: ThreadFeedActivity[] = [];
  const flushGroup = () => {
    if (firstActivityEntry === null) return;
    const cached = activityGroupsCache.get(firstActivityEntry.activity);
    if (
      cached &&
      cached.activities.length === openGroupActivities.length &&
      cached.activities.every((activity, index) => activity === openGroupActivities[index])
    ) {
      grouped.push(cached);
    } else {
      const group: ThreadFeedActivityGroup = {
        type: "activity-group",
        id: firstActivityEntry.id,
        createdAt: firstActivityEntry.createdAt,
        runId: firstActivityEntry.runId,
        activities: openGroupActivities,
      };
      activityGroupsCache.set(firstActivityEntry.activity, group);
      grouped.push(group);
    }
    firstActivityEntry = null;
    openGroupActivities = [];
  };

  for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
    const entry = entries[entryIndex]!;
    if (entry.type === "activity") {
      const item = entry.activity.projectedItem.item;
      if (
        item.type === "dynamic_tool" &&
        item.runId !== null &&
        (item.status === "running" || item.status === "completed") &&
        resolveT3McpToolDefinition(item.toolName)?.summaryAction === "delegate" &&
        !workEntryDisplayIndicatesToolFailure(entry.activity.workEntry)
      ) {
        const output = compactDynamicToolOutput(item.output);
        if (
          !output?.isError &&
          output?.taskId !== undefined &&
          childrenByRun.get(item.runId)?.has(output.taskId)
        )
          continue;
      }
    }
    if (isEmptyMessage(entry)) {
      continue;
    }

    if (entry.type !== "activity") {
      flushGroup();
      grouped.push(entry);
      onRestart?.(entryIndex, grouped.length);
      continue;
    }

    const isStandaloneActivity =
      entry.activity.workEntry.questionAnswer !== undefined ||
      activityNeedsAttention(entry.activity) ||
      entry.activity.projectedItem.item.type === "compaction" ||
      entry.activity.projectedItem.item.type === "handoff" ||
      entry.activity.projectedItem.item.type === "notification";
    if (
      isStandaloneActivity ||
      entry.activity.prominent ||
      (entry.activity.projectedItem.item.type === "subagent") !==
        (firstActivityEntry?.activity.projectedItem.item.type === "subagent") ||
      firstActivityEntry?.runId !== entry.runId ||
      (entry.activity.projectedItem.item.type === "subagent" &&
        firstActivityEntry?.activity.projectedItem.item.providerTurnId !==
          entry.activity.projectedItem.item.providerTurnId) ||
      (entry.activity.projectedItem.item.type !== "subagent" &&
        firstActivityEntry?.activity.attemptId !== entry.activity.attemptId)
    ) {
      flushGroup();
    }
    firstActivityEntry ??= entry;
    openGroupActivities.push(entry.activity);
    if (isStandaloneActivity || entry.activity.prominent) {
      flushGroup();
    }
  }
  flushGroup();
  return grouped;
}

function computeElapsedMs(startIso: string, endIso: string): number | null {
  const start = Date.parse(startIso);
  const end = Date.parse(endIso);
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : null;
}

function maxIsoTimestamp(left: string | null, right: string | null): string | null {
  if (left === null) return right;
  if (right === null) return left;
  return Date.parse(right) > Date.parse(left) ? right : left;
}

function unsettledRunId(latestRun: ThreadFeedLatestRun | null): RunId | null {
  return threadFeedRunIsUnsettled(latestRun) ? latestRun.runId : null;
}

export function threadFeedRunIsUnsettled(
  run: ThreadFeedLatestRun | null,
): run is ThreadFeedLatestRun {
  return (
    run !== null &&
    (run.status === "preparing" ||
      run.status === "starting" ||
      run.status === "running" ||
      run.status === "waiting")
  );
}

function threadFeedActivityIsVisible(
  activity: Pick<ThreadFeedActivity, "prominent" | "status" | "toolLike"> &
    Partial<Pick<ThreadFeedActivity, "lifecycleStatus">>,
): boolean {
  return (
    activity.prominent ||
    activity.lifecycleStatus === "stopped" ||
    activity.lifecycleStatus === "declined" ||
    activity.lifecycleStatus === "idle" ||
    !(activity.toolLike && activity.status === "neutral")
  );
}

export function failedFeedRunIds(
  feed: ReadonlyArray<ThreadFeedEntry>,
  latestRun: ThreadFeedLatestRun | null,
) {
  const failed = new Set<RunId>();
  if (latestRun?.status === "failed") failed.add(latestRun.runId);
  for (const entry of feed) {
    if (entry.type !== "activity-group") continue;
    for (const activity of entry.activities) {
      const item = activity.projectedItem.item;
      if (
        item.type === "error" &&
        item.status === "failed" &&
        item.parentItemId === null &&
        item.runId !== null
      )
        failed.add(item.runId);
    }
  }
  return failed;
}

export function threadFeedEntryMatchesSource(
  entry: {
    readonly type: string;
    readonly id: string;
    readonly activities?: ReadonlyArray<ThreadFeedActivity>;
  },
  sourceId: string,
): boolean {
  if (entry.type === "message") return entry.id === sourceId;
  if (entry.type !== "activity-group") return false;
  const item = entry.activities?.[0]?.projectedItem.item;
  return item?.type === "proposed_plan" && item.id === sourceId;
}

/**
 * The key a run fold uses for the source `entryId`: its run, or for an
 * imported message with no run, the runless key of the user message before
 * it, or the segment after its run's last steer when `presented` shows that
 * fold. Null for user messages, which never fold.
 */
export function messageFoldRunId(
  feed: ReadonlyArray<ThreadFeedEntry>,
  entryId: string,
  presented: ReadonlyArray<{ readonly type: string; readonly runId?: RunId | null }>,
): RunId | null {
  let runlessKey: RunId | null = null;
  const lastSteerIdByRunId = new Map<RunId, string>();
  for (const entry of feed) {
    if (entry.type === "message" && entry.message.role === "user") {
      if (entry.id === entryId) return null;
      if (isSteerMessage(entry.message) && entry.message.runId != null) {
        lastSteerIdByRunId.set(entry.message.runId, entry.id);
      }
      runlessKey = entry.message.runId == null ? RunId.make(`runless:${entry.id}`) : null;
    } else if (threadFeedEntryMatchesSource(entry, entryId)) {
      const runId = feedEntryFoldRunId(entry, runlessKey);
      const steerId = runId === null ? undefined : lastSteerIdByRunId.get(runId);
      if (runId === null || steerId === undefined) return runId;
      // Tool visibility can drop all output before the steer, leaving no split.
      const steerKey = steerFoldRunId(runId, steerId);
      return presented.some((row) => row.type === "run-fold" && row.runId === steerKey)
        ? steerKey
        : runId;
    }
  }
  return null;
}

function steerFoldRunId(runId: RunId, steerEntryId: string): RunId {
  return RunId.make(`${runId}:steer:${steerEntryId}`);
}

function finalAnswerIds(feed: ReadonlyArray<ThreadFeedEntry>): ReadonlySet<MessageId> {
  const ids = new Set<MessageId>();
  for (const entry of feed) {
    if (
      entry.type === "message" &&
      entry.message.role === "assistant" &&
      entry.message.projectedItem?.item.type === "assistant_message" &&
      entry.message.projectedItem.item.phase === "final_answer"
    ) {
      ids.add(entry.message.id);
    }
  }
  return ids;
}

function feedEntryToTurnFoldReplyEntries(entry: ThreadFeedEntry): TurnFoldReplyEntry[] {
  if (entry.type === "message" && entry.message.role === "assistant") {
    const assistantItem =
      entry.message.projectedItem?.item.type === "assistant_message"
        ? entry.message.projectedItem.item
        : undefined;
    return [
      {
        kind: "assistant",
        id: entry.id,
        text: entry.message.text,
        phase: assistantItem?.phase,
        delivery: assistantItem?.delivery,
      },
    ];
  }
  if (entry.type === "activity-group") {
    return entry.activities.map((activity) =>
      activity.workEntry.questionAnswer !== undefined
        ? { kind: "question-answer" }
        : turnItemFoldReplyEntry(activity.projectedItem.item),
    );
  }
  return [turnItemFoldReplyEntry(undefined)];
}

interface FeedRunGroup {
  entries: ThreadFeedEntry[];
  /** An imported V1 turn, keyed by its prompt instead of a run. */
  runless: boolean;
  startBoundary: string | null;
  /** Each steer after the run has output starts a segment at this index into `entries`. */
  steerSegments: Array<{ startIndex: number; steer: ThreadFeedEntry }>;
}

/** Groups each run's output under the run it folds with. Also returns the last prompt's runless key. */
function groupFeedEntriesByRun(feed: ReadonlyArray<ThreadFeedEntry>): {
  groupsByRunId: Map<RunId, FeedRunGroup>;
  runlessKey: RunId | null;
} {
  const promptIndexByRunId = new Map<RunId, number>();
  for (const [index, entry] of feed.entries()) {
    if (
      entry.type !== "message" ||
      entry.message.role !== "user" ||
      isSteerMessage(entry.message)
    ) {
      continue;
    }
    const runId = entry.message.runId;
    if (runId != null && !promptIndexByRunId.has(runId)) promptIndexByRunId.set(runId, index);
  }
  const groupsByRunId = new Map<RunId, FeedRunGroup>();
  let runlessKey: RunId | null = null;
  let responseKey: RunId | null = null;
  let pendingUserBoundary: string | null = null;
  for (const [index, entry] of feed.entries()) {
    if (entry.type === "message" && entry.message.role === "user") {
      const steerGroup =
        isSteerMessage(entry.message) && entry.message.runId != null
          ? groupsByRunId.get(entry.message.runId)
          : undefined;
      if (steerGroup && steerGroup.entries.length > 0) {
        // Back-to-back steers split once, after the last of them.
        if (steerGroup.steerSegments.at(-1)?.startIndex === steerGroup.entries.length) {
          steerGroup.steerSegments.pop();
        }
        steerGroup.steerSegments.push({ startIndex: steerGroup.entries.length, steer: entry });
      }
      pendingUserBoundary = entry.message.createdAt;
      runlessKey = entry.message.runId == null ? RunId.make(`runless:${entry.id}`) : null;
      responseKey = entry.message.runId ?? runlessKey;
      continue;
    }
    const ownRunId = feedEntryFoldRunId(entry, runlessKey);
    if (!ownRunId) continue;
    // Resumed subagents keep their original turn position and fold, leaving later run folds under their own prompts.
    const runId =
      responseKey !== null && (promptIndexByRunId.get(ownRunId) ?? -1) > index
        ? responseKey
        : ownRunId;
    let group = groupsByRunId.get(runId);
    if (!group) {
      // A prompt starts only its own run. After a gap in the history the run's prompt can
      // be unloaded, and the last prompt above the gap is not when this run began.
      group = {
        entries: [],
        runless: runId === runlessKey,
        startBoundary: responseKey === runId ? pendingUserBoundary : null,
        steerSegments: [],
      };
      pendingUserBoundary = null;
      groupsByRunId.set(runId, group);
    }
    group.entries.push(entry);
  }
  return { groupsByRunId, runlessKey };
}

function feedRunGroupIsStreaming(group: FeedRunGroup): boolean {
  return group.entries.some((entry) => entry.type === "message" && entry.message.streaming);
}

/**
 * Replies the shared fold rules keep visible in settled runs. Pass the feed
 * before tool visibility filtering: hidden tools still count as work.
 */
function deriveFeedFoldRetainedAssistantIds(
  feed: ReadonlyArray<ThreadFeedEntry>,
): ReadonlySet<string> {
  const retained = new Set<string>();
  for (const group of groupFeedEntriesByRun(feed).groupsByRunId.values()) {
    if (feedRunGroupIsStreaming(group)) continue;
    const steerIndexes = new Set(group.steerSegments.map((segment) => segment.startIndex));
    const replies: TurnFoldReplyEntry[] = [];
    for (let index = 0; index <= group.entries.length; index += 1) {
      if (steerIndexes.has(index)) replies.push({ kind: "steer" });
      const entry = group.entries[index];
      if (entry !== undefined) replies.push(...feedEntryToTurnFoldReplyEntries(entry));
    }
    for (const id of selectRetainedTurnFoldAssistantIds(replies)) retained.add(id);
  }
  return retained;
}

function activityBlockId(runId: RunId, boundary: PresentedSourceEntry | null, boundaryId: string) {
  return boundary?.type === "message" && isSteerMessage(boundary.message)
    ? steerFoldRunId(runId, boundaryId)
    : RunId.make(`${runId}:after:${boundaryId}`);
}

interface ActivityBlock {
  readonly id: RunId;
  readonly runId: RunId | null;
  readonly startedAt: string;
  readonly entries: ThreadFeedActivityGroup[];
  readonly followsSteer: boolean;
  endedAt: string | null;
  interrupted: boolean;
}

function activityBlocks(
  feed: readonly PresentedSourceEntry[],
  activeRunId: RunId | null,
  activeWorkStartedAt: string | null,
): ActivityBlock[] {
  const blocks: ActivityBlock[] = [];
  const startedRuns = new Set<RunId>();
  const promptIndexByRun = new Map<RunId, number>();
  const latestCompactionByRun = new Map<RunId | null, ThreadFeedActivityGroup>();
  for (const [index, entry] of feed.entries()) {
    if (entry.type === "activity-group" && isContextCompactionActivityGroup(entry))
      latestCompactionByRun.set(entry.runId, entry);
    if (
      entry.type === "message" &&
      entry.message.runId !== null &&
      entry.message.role === "user" &&
      !isSteerMessage(entry.message) &&
      !promptIndexByRun.has(entry.message.runId)
    )
      promptIndexByRun.set(entry.message.runId, index);
  }
  let responseRunId: RunId | null = null;
  let boundary: PresentedSourceEntry | null = null;
  let current: ActivityBlock | null = null;
  let runlessPrompt: ThreadFeedMessage | null = null;
  for (const [index, entry] of feed.entries()) {
    if (
      entry.type !== "activity-group" ||
      staysOutOfFold(entry, activeRunId, latestCompactionByRun.get(entry.runId) === entry)
    ) {
      if (current !== null) {
        current.endedAt = entry.createdAt;
        if (
          entry.type === "activity-group" &&
          (entry.runId === null || current.runId === null || entry.runId === current.runId) &&
          entry.activities.some(
            ({ projectedItem }) => projectedItem.item.type === "run_interrupt_result",
          )
        ) {
          current.interrupted = true;
        }
      }
      current = null;
      boundary = entry;
      if (entry.type === "message" && entry.message.role === "user") {
        runlessPrompt = entry.message.runId === null ? entry.message : null;
        responseRunId =
          entry.message.runId ?? (runlessPrompt ? RunId.make(`runless:${runlessPrompt.id}`) : null);
      }
      continue;
    }
    const ownRunId = entry.runId ?? (runlessPrompt ? responseRunId : null);
    // A resumed subagent can remain at its original location before its new run's prompt.
    const runId =
      ownRunId !== null && responseRunId !== null && (promptIndexByRun.get(ownRunId) ?? -1) > index
        ? responseRunId
        : ownRunId;
    if (current === null || current.runId !== runId) {
      const priorBlock: ActivityBlock | null = current;
      if (priorBlock !== null) priorBlock.endedAt = entry.createdAt;
      const followsSameRun = runId !== null && startedRuns.has(runId);
      const boundaryId = priorBlock?.entries[0]?.id ?? boundary?.id ?? entry.id;
      const id: RunId =
        runId === null
          ? RunId.make(`work:${entry.id}`)
          : followsSameRun
            ? activityBlockId(runId, priorBlock ? null : boundary, boundaryId)
            : runId;
      const isPrompt =
        boundary?.type === "message" &&
        boundary.message.role === "user" &&
        !isSteerMessage(boundary.message) &&
        (boundary.message.runId === runId || boundary.message === runlessPrompt);
      const boundaryAt =
        boundary?.type === "message" && boundary.message.role === "assistant"
          ? boundary.message.updatedAt
          : boundary?.createdAt;
      const followsCommentary =
        boundary?.type === "message" &&
        boundary.message.role === "assistant" &&
        (boundary.message.runId === ownRunId || boundary.message.runId === runId);
      const startedAt: string =
        runId === activeRunId && !followsSameRun && isPrompt
          ? (activeWorkStartedAt ?? entry.createdAt)
          : boundaryAt &&
              boundaryAt <= entry.createdAt &&
              (isPrompt || followsSameRun || followsCommentary)
            ? boundaryAt
            : entry.createdAt;
      current = {
        id,
        runId,
        startedAt,
        entries: [],
        endedAt: null,
        interrupted: false,
        followsSteer:
          boundary?.type === "message" && isSteerMessage(boundary.message) && priorBlock === null,
      };
      blocks.push(current);
      if (runId !== null) startedRuns.add(runId);
    }
    current.entries.push(entry);
  }
  return blocks;
}

function isInterruptedActivityBlock(
  block: ActivityBlock,
  latestRun: ThreadFeedLatestRun | null,
): boolean {
  return (
    block.interrupted ||
    (block.endedAt === null &&
      latestRun?.runId === block.runId &&
      (latestRun.status === "interrupted" || latestRun.status === "cancelled"))
  );
}

function settledActivityLabel(
  block: ActivityBlock,
  latestRun: ThreadFeedLatestRun | null,
  resolve: MessageResolver,
) {
  const activities = block.entries.flatMap((entry) => entry.activities);
  const lastTimestamp = activities.reduce<string | null>(
    (latest, { projectedItem }) =>
      maxIsoTimestamp(latest, DateTime.formatIso(projectedItem.item.updatedAt)),
    null,
  );
  const runCompletedAt = latestRun?.runId === block.runId ? latestRun?.completedAt : null;
  const end =
    block.endedAt !== null
      ? lastTimestamp !== null && lastTimestamp < block.endedAt
        ? lastTimestamp
        : block.endedAt
      : maxIsoTimestamp(lastTimestamp, runCompletedAt ?? null);
  const elapsed = end === null ? null : computeElapsedMs(block.startedAt, end);
  const duration = elapsed !== null && elapsed >= 1000 ? formatDuration(elapsed, resolve) : null;
  if (isInterruptedActivityBlock(block, latestRun)) {
    return duration
      ? resolve(msg`You stopped after ${{ duration }}`)
      : resolve(msg("You stopped this response"));
  }
  if (activities.every(({ projectedItem }) => projectedItem.item.deferredWork !== undefined))
    return resolve(msg("Earlier work"));
  const thoughtOnly = activities.every(
    (activity) =>
      activity.workEntry.itemType === "reasoning" || activity.projectedItem.item.deferredWork,
  );
  const worked = block.followsSteer
    ? duration
      ? resolve(msg`Continued for ${{ duration }}`)
      : resolve(msg("Continued"))
    : thoughtOnly
      ? duration
        ? resolve(msg`Thought for ${{ duration }}`)
        : resolve(msg("Thought"))
      : duration
        ? resolve(msg`Worked for ${{ duration }}`)
        : resolve(msg("Worked"));
  const changedFiles = changedFileCount(activities);
  return changedFiles > 0
    ? resolve(
        msg`${{ worked }} · ${plural(
          { count: changedFiles },
          {
            one: part`changed ${{ count: changedFiles }} file`,
            other: part`changed ${{ count: changedFiles }} files`,
          },
        )}`,
      )
    : worked;
}

function changedFileCount(activities: ReadonlyArray<ThreadFeedActivity>): number {
  const paths = new Set<string>();
  for (const activity of activities) {
    if (
      activity.lifecycleStatus !== "completed" ||
      activity.status === "failure" ||
      toolGroupAction(activity.workEntry) !== "edit"
    )
      continue;
    for (const path of activity.workEntry.changedFiles ??
      collectToolFilePaths(activity.workEntry.toolData))
      paths.add(path);
  }
  return paths.size;
}

const supersededReasoningGroups = new WeakMap<ThreadFeedActivityGroup, ThreadFeedActivityGroup>();
const trailingReasoningGroups = new WeakMap<ThreadFeedActivityGroup, ThreadFeedActivityGroup>();

type PresentedSourceEntry = Exclude<
  ThreadFeedEntry,
  { readonly type: "run-fold" | "work-toggle" | "thinking" | "viewed-images" }
>;

function settleSupersededReasoning(entry: PresentedSourceEntry, tail: boolean) {
  if (entry.type !== "activity-group") return entry;
  const cache = tail ? trailingReasoningGroups : supersededReasoningGroups;
  const cached = cache.get(entry);
  if (cached) return cached;
  const activities = entry.activities.map((activity, index) =>
    activity.workEntry.itemType === "reasoning" &&
    activity.lifecycleStatus === "inProgress" &&
    (!tail || index < entry.activities.length - 1)
      ? {
          ...activity,
          lifecycleStatus: "completed" as const,
          status: "success" as const,
          workEntry: { ...activity.workEntry, toolLifecycleStatus: "completed" as const },
        }
      : activity,
  );
  const settled = activities.some((activity, index) => activity !== entry.activities[index])
    ? { ...entry, activities }
    : entry;
  cache.set(entry, settled);
  return settled;
}

interface ThreadFeedPresentationBuild {
  readonly feed: ReadonlyArray<ThreadFeedEntry>;
  readonly latestRun: ThreadFeedLatestRun | null;
  readonly expandedRunIds: ReadonlySet<RunId>;
  readonly expandedWorkGroupIds: ReadonlySet<string>;
  readonly activeWorkStartedAt: string | null;
  readonly runlessWorkActive: boolean;
  readonly display: ThreadFeedDisplay;
  readonly locale: string | undefined;
  readonly rows: ReadonlyArray<ThreadFeedEntry>;
  /** Feed entry `entry` is a user message whose rows start at `rowsLength`. */
  readonly restarts: ReadonlyArray<{ readonly entry: number; readonly rowsLength: number }>;
  /** Where each run's entries begin, so a reused prefix never shares a run with the rest. */
  readonly firstEntryByRun: ReadonlyMap<RunId, number>;
}

function latestRunsEqual(left: ThreadFeedLatestRun | null, right: ThreadFeedLatestRun | null) {
  return (
    left === right ||
    (left !== null &&
      right !== null &&
      left.runId === right.runId &&
      left.status === right.status &&
      left.startedAt === right.startedAt &&
      left.completedAt === right.completedAt &&
      left.turnEnded === right.turnEnded &&
      // The English label stands for its message, which is a new object on every derivation.
      left.providerStartingLabel === right.providerStartingLabel &&
      left.providerStarting?.driver === right.providerStarting?.driver)
  );
}

/** Actionable cards and explicit conversation content stay visible between activity blocks. */
function staysOutOfFold(
  entry: ThreadFeedActivityGroup,
  activeRunId: RunId | null,
  latestCompaction: boolean,
): boolean {
  return entry.activities.some((activity) => {
    const item = activity.projectedItem.item;
    return (
      activity.prominent ||
      activityNeedsAttention(activity) ||
      activity.workEntry.questionAnswer !== undefined ||
      (item.type === "compaction" && latestCompaction) ||
      item.type === "handoff" ||
      item.type === "notification" ||
      (entry.runId !== activeRunId &&
        (isLiveSubagentTurnItem(item) || isRunningBackgroundCommand(activity)))
    );
  });
}

function feedEntryFoldRunId(entry: ThreadFeedEntry, runlessKey: RunId | null): RunId | null {
  if (entry.type === "message") {
    return entry.message.role === "assistant" ? (entry.message.runId ?? runlessKey) : null;
  }
  return entry.type === "activity-group" ||
    entry.type === "html-render" ||
    entry.type === "sent-message" ||
    entry.type === "mcp-app"
    ? (entry.runId ?? runlessKey)
    : null;
}

function feedEntryRunId(entry: ThreadFeedEntry): RunId | null {
  return entry.type === "message" ? (entry.message.runId ?? null) : entry.runId;
}

function isUserMessageEntry(entry: ThreadFeedEntry | undefined): boolean {
  return entry?.type === "message" && entry.message.role === "user";
}

/**
 * A user message starts every fold and is never hidden or grouped, so the
 * rows before it depend only on the entries before it, their runs, and the
 * shared inputs. Returns the user message entry to restart from, or null to
 * present the whole feed.
 */
function presentationRestart(
  previous: ThreadFeedPresentationBuild | null,
  feed: ReadonlyArray<ThreadFeedEntry>,
  latestRun: ThreadFeedLatestRun | null,
  expandedRunIds: ReadonlySet<RunId>,
  expandedWorkGroupIds: ReadonlySet<string>,
  activeWorkStartedAt: string | null,
  runlessWorkActive: boolean,
  display: ThreadFeedDisplay,
  locale: string | undefined,
): { readonly entry: number; readonly rowsLength: number; readonly index: number } | null {
  if (
    previous === null ||
    previous.locale !== locale ||
    !latestRunsEqual(previous.latestRun, latestRun) ||
    previous.activeWorkStartedAt !== activeWorkStartedAt ||
    runlessWorkActive ||
    previous.runlessWorkActive !== runlessWorkActive ||
    previous.display.toolCallVisibility !== display.toolCallVisibility ||
    previous.display.revealedMessageId !== display.revealedMessageId ||
    previous.display.windowsHost !== display.windowsHost ||
    !setsEqual(previous.expandedRunIds, expandedRunIds) ||
    !setsEqual(previous.expandedWorkGroupIds, expandedWorkGroupIds)
  ) {
    return null;
  }
  const firstChanged = firstChangedIndex(previous.feed, feed);
  let index = previous.restarts.length - 1;
  while (index >= 0 && previous.restarts[index]!.entry > firstChanged) index -= 1;
  const restart = previous.restarts[index];
  if (restart === undefined || !isUserMessageEntry(feed[restart.entry])) return null;
  for (let entryIndex = restart.entry; entryIndex < feed.length; entryIndex += 1) {
    const runId = feedEntryRunId(feed[entryIndex]!);
    const firstEntry = runId === null ? undefined : previous.firstEntryByRun.get(runId);
    if (firstEntry !== undefined && firstEntry < restart.entry) return null;
  }
  // The reused rows hold the live run's fold, which a rebuilt tail would add again.
  const liveRunId = unsettledRunId(latestRun);
  const liveRunStart = liveRunId === null ? undefined : previous.firstEntryByRun.get(liveRunId);
  if (liveRunStart !== undefined && liveRunStart < restart.entry) return null;
  return { ...restart, index };
}

const visibleActivityGroups = new WeakMap<
  ThreadFeedActivityGroup,
  { readonly visibility: ToolCallVisibility; readonly group: ThreadFeedActivityGroup | null }
>();

function zenKeepsActivity(activity: ThreadFeedActivity): boolean {
  const item = activity.projectedItem.item;
  return (
    activity.prominent ||
    activityNeedsAttention(activity) ||
    activity.status === "failure" ||
    activity.workEntry.questionAnswer !== undefined ||
    item.type === "compaction" ||
    item.type === "handoff" ||
    item.type === "notification" ||
    (item.type === "error" && item.status !== "completed")
  );
}

function activityGroupForVisibility(
  entry: ThreadFeedActivityGroup,
  visibility: ToolCallVisibility,
): ThreadFeedActivityGroup | null {
  const cached = visibleActivityGroups.get(entry);
  if (cached?.visibility === visibility) return cached.group;
  const activities = entry.activities.filter((activity) =>
    visibility === "zen"
      ? zenKeepsActivity(activity)
      : activityNeedsAttention(activity) ||
        activity.status === "failure" ||
        !workEntryHiddenByToolCallVisibility(activity.workEntry, visibility) ||
        // Keep deferred-turn anchors so their fold stays reachable even when tool calls are hidden.
        activity.projectedItem.item.deferredWork?.deferredTurn === true,
  );
  const group =
    activities.length === 0
      ? null
      : activities.length === entry.activities.length
        ? entry
        : { ...entry, activities };
  visibleActivityGroups.set(entry, { visibility, group });
  return group;
}

function isSteerMessage(message: ThreadFeedMessage): boolean {
  return (
    message.role === "user" &&
    (message.inputIntent === "steer" || message.inputIntent === "promoted_queued_to_steer")
  );
}

function startsResponse(entry: ThreadFeedEntry): boolean {
  return (
    (entry.type === "message" && entry.message.role === "user" && !isSteerMessage(entry.message)) ||
    (entry.type === "activity-group" &&
      entry.activities.some((activity) => activity.projectedItem.item.type === "notification"))
  );
}

function zenAnswerMessageIds(
  feed: ReadonlyArray<ThreadFeedEntry>,
  start: number,
  answering: boolean,
  answeringRunId: RunId | null,
  foldRetainedAssistantIds: ReadonlySet<string>,
): ReadonlySet<MessageId> {
  const replies: Array<{ readonly message: ThreadFeedMessage; readonly index: number }> = [];
  const lastReplyByResponse = new Map<string, MessageId>();
  const keptAnswers = new Set(finalAnswerIds(feed));
  let userMessages = 0;
  let awaitingReply = false;
  let candidate: MessageId | null = null;
  let answeringFrom = answering ? start : feed.length;
  for (let index = start; index < feed.length; index += 1) {
    const entry = feed[index]!;
    if (
      entry.type === "activity-group" &&
      entry.activities.every((activity) => activity.workEntry.itemType === "reasoning")
    ) {
      continue;
    }
    const reply =
      entry.type === "message" && entry.message.role === "assistant" ? entry.message : null;
    if (candidate !== null && reply !== null) keptAnswers.add(candidate);
    candidate = null;
    if (answering && startsResponse(entry)) answeringFrom = index + 1;
    if (entry.type === "message" && entry.message.role === "user") {
      userMessages += 1;
      awaitingReply = isSteerMessage(entry.message);
    } else if (reply !== null) {
      replies.push({ message: reply, index });
      const isAsync =
        reply.projectedItem?.item.type === "assistant_message" &&
        reply.projectedItem.item.delivery === "async";
      if (!isAsync) {
        lastReplyByResponse.set(reply.runId ?? `runless:${userMessages}`, reply.id);
        if (awaitingReply) {
          candidate = reply.id;
          awaitingReply = false;
        }
      }
    }
  }
  const terminal = new Set(lastReplyByResponse.values());
  return new Set(
    replies
      .filter(
        ({ message, index }) =>
          keptAnswers.has(message.id) ||
          ((terminal.has(message.id) || foldRetainedAssistantIds.has(message.id)) &&
            index < answeringFrom &&
            (answeringRunId === null || message.runId !== answeringRunId)),
      )
      .map(({ message }) => message.id),
  );
}

function liveAnswerPreview(feed: ReadonlyArray<ThreadFeedEntry>): string | null {
  for (let index = feed.length - 1; index >= 0; index -= 1) {
    const entry = feed[index]!;
    if (startsResponse(entry)) return null;
    if (entry.type === "message" && entry.message.role === "assistant") {
      const line = compactWorkEntryText(liveThoughtLine(entry.message.text));
      if (line !== "") return line;
    }
  }
  return null;
}

export interface ThreadFeedPlanStep {
  readonly runId: RunId | null;
  readonly text: string;
}

/** The step the latest todo list is working on, if that list is still running. */
export function runningPlanStep(
  items: ReadonlyArray<{ readonly item: OrchestrationV2TurnItem }>,
): ThreadFeedPlanStep | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!.item;
    if (item.type !== "todo_list") continue;
    // Claude marks every todo list item completed and tracks progress only on its steps.
    const step = item.steps.find((candidate) => candidate.status === "running");
    if (!step) return null;
    if (cachedPlanStep?.runId !== item.runId || cachedPlanStep.text !== step.text) {
      cachedPlanStep = { runId: item.runId, text: step.text };
    }
    return cachedPlanStep;
  }
  return null;
}

let cachedPlanStep: ThreadFeedPlanStep | null = null;

export interface ThreadFeedDisplay {
  readonly toolCallVisibility: ToolCallVisibility;
  readonly revealedMessageId: MessageId | null;
  /** The running step of a run's todo list, which the feed itself drops. */
  readonly activePlanStep?: ThreadFeedPlanStep | null;
  /** Bare commands run in cmd or PowerShell, where `\` separates paths. */
  readonly windowsHost?: boolean;
}

const DEFAULT_THREAD_FEED_DISPLAY: ThreadFeedDisplay = {
  toolCallVisibility: "showAll",
  revealedMessageId: null,
};

export function deriveThreadFeedPresentation(
  feed: ReadonlyArray<ThreadFeedEntry>,
  latestRun: ThreadFeedLatestRun | null,
  expandedRunIds: ReadonlySet<RunId>,
  expandedWorkGroupIds: ReadonlySet<string> = new Set(),
  activeWorkStartedAt: string | null = null,
  runlessWorkActive = false,
  cache?: ThreadFeedCache,
  display: ThreadFeedDisplay = DEFAULT_THREAD_FEED_DISPLAY,
  resolve: MessageResolver = m,
  locale?: string,
): ThreadFeedEntry[] {
  const previous = cache?.presentation ?? null;
  const restart = presentationRestart(
    previous,
    feed,
    latestRun,
    expandedRunIds,
    expandedWorkGroupIds,
    activeWorkStartedAt,
    runlessWorkActive,
    display,
    locale,
  );
  const start = restart?.entry ?? 0;
  const result: ThreadFeedEntry[] =
    restart === null ? [] : previous!.rows.slice(0, restart.rowsLength);
  const restarts = restart === null ? [] : previous!.restarts.slice(0, restart.index);
  const firstEntryByRun = new Map<RunId, number>();
  if (restart !== null) {
    for (const [runId, entry] of previous!.firstEntryByRun) {
      if (entry < start) firstEntryByRun.set(runId, entry);
    }
  }
  const tailStart = result.length;
  const lastEntryByRun = new Map<RunId, number>();

  const retainedFeed: PresentedSourceEntry[] = [];
  const retainedFeedIndices: number[] = [];
  const { toolCallVisibility, revealedMessageId } = display;
  const windowsHost = display.windowsHost ?? false;
  const activeRunId = unsettledRunId(latestRun);
  const isWorking =
    activeWorkStartedAt !== null &&
    latestRun?.status !== "preparing" &&
    (activeRunId !== null || runlessWorkActive);
  const zen = toolCallVisibility === "zen";
  const answering = isWorking && latestRun?.turnEnded !== true;
  const foldRetainedAssistantIds = deriveFeedFoldRetainedAssistantIds(
    start === 0 ? feed : feed.slice(start),
  );
  const zenAnswerIds = zen
    ? zenAnswerMessageIds(
        feed,
        start,
        answering,
        answering ? activeRunId : null,
        foldRetainedAssistantIds,
      )
    : null;
  for (let index = start; index < feed.length; index += 1) {
    let entry = feed[index]!;
    if (
      entry.type === "run-fold" ||
      entry.type === "work-toggle" ||
      entry.type === "thinking" ||
      entry.type === "viewed-images"
    )
      continue;
    const runId = feedEntryRunId(entry);
    if (runId !== null) {
      if (!firstEntryByRun.has(runId)) firstEntryByRun.set(runId, index);
      lastEntryByRun.set(runId, index);
    }
    if (entry.type === "activity-group" && toolCallVisibility !== "showAll") {
      const shown = activityGroupForVisibility(entry, toolCallVisibility);
      if (shown === null) continue;
      entry = shown;
    } else if (
      zenAnswerIds !== null &&
      entry.type === "message" &&
      entry.message.role === "assistant" &&
      entry.message.id !== revealedMessageId &&
      !zenAnswerIds.has(entry.message.id)
    ) {
      continue;
    }
    retainedFeed.push(entry);
    retainedFeedIndices.push(index);
  }
  const sourceFeed = retainedFeed.map((entry, index) =>
    settleSupersededReasoning(entry, index === retainedFeed.length - 1),
  );
  const liveSource =
    activeRunId === null && runlessWorkActive
      ? sourceFeed.slice(sourceFeed.findLastIndex(isUserMessageEntry) + 1)
      : sourceFeed;
  const liveOperation =
    answering && (activeRunId !== null || runlessWorkActive)
      ? findLiveOperation(liveSource, activeRunId)
      : null;
  // A bare `/compact` turn is the compaction itself: its compaction row stands in for the prompt
  // and the live activity row. An answered "compact before continuing?" question folds into the
  // compaction it asked for.
  const compactionCommandRunIds = new Set<RunId>();
  const compactionItemRunIds = new Set<RunId>();
  for (const entry of feed) {
    if (
      entry.type === "message" &&
      entry.message.runId !== null &&
      isCompactionCommandMessage(entry.message)
    ) {
      compactionCommandRunIds.add(entry.message.runId);
    } else if (
      entry.type === "activity-group" &&
      entry.runId !== null &&
      isContextCompactionActivityGroup(entry)
    ) {
      compactionItemRunIds.add(entry.runId);
    }
  }
  const newest = sourceFeed.at(-1);
  const assistantStreaming =
    newest?.type === "message" && newest.message.role === "assistant" && newest.message.streaming;
  const runlessPrompt =
    activeRunId === null && runlessWorkActive
      ? sourceFeed.findLast((entry) => isUserMessageEntry(entry) && feedEntryRunId(entry) === null)
      : undefined;
  const liveRunId =
    activeRunId ?? (runlessPrompt ? RunId.make(`runless:${runlessPrompt.id}`) : null);
  const showsLiveWork =
    answering &&
    liveRunId !== null &&
    !compactionCommandRunIds.has(liveRunId) &&
    !hasPendingRuntimeRequest(sourceFeed, activeRunId) &&
    !sourceFeed.some(
      (entry) =>
        entry.type === "activity-group" &&
        entry.runId === activeRunId &&
        isContextCompactionActivityGroup(entry) &&
        entry.activities[0]?.projectedItem.item.status === "running",
    );
  const liveActivity = liveOperation?.entry.activities.find(
    (activity) => activity.id === liveOperation.activityId,
  );
  const waitingOn = activeRunId === null ? 0 : runningSubagentsAtRunTail(feed, activeRunId);
  const liveLabel =
    waitingOn > 0
      ? waitingOnSubagentsLabel(waitingOn, resolve)
      : (activeRunId !== null &&
          display.activePlanStep?.runId === activeRunId &&
          display.activePlanStep.text) ||
        (answering ? liveIntentLabel(liveSource, activeRunId) : undefined) ||
        (liveActivity
          ? activeOperationLabel(liveActivity, liveOperation?.count ?? 1, windowsHost, resolve)
          : answering
            ? recentActivityLabel(liveSource, activeRunId, windowsHost, resolve)
            : undefined);
  const blocks = zen
    ? []
    : activityBlocks(sourceFeed, answering ? liveRunId : null, activeWorkStartedAt);
  const lastBlock = blocks.at(-1);
  const activeBlock =
    showsLiveWork && lastBlock?.runId === liveRunId && lastBlock.entries.at(-1) === newest
      ? lastBlock
      : undefined;
  const failedRunId = latestRun?.status === "failed" ? latestRun.runId : null;
  const showsRunError =
    failedRunId !== null &&
    sourceFeed.some(
      (entry) =>
        entry.type === "activity-group" &&
        entry.runId === failedRunId &&
        entry.activities.some(
          ({ projectedItem }) =>
            projectedItem.item.type === "error" && projectedItem.item.status === "failed",
        ),
    );
  const failedBlock =
    failedRunId !== null && !showsRunError
      ? blocks.findLast((block) => block.runId === failedRunId)
      : undefined;

  const blockByEntry = new Map<string, ActivityBlock>();
  for (const block of blocks) for (const entry of block.entries) blockByEntry.set(entry.id, block);

  for (let sourceIndex = 0; sourceIndex < sourceFeed.length; sourceIndex += 1) {
    const entry = sourceFeed[sourceIndex]!;
    const feedIndex = retainedFeedIndices[sourceIndex]!;
    if (isUserMessageEntry(entry)) restarts.push({ entry: feedIndex, rowsLength: result.length });
    const block = blockByEntry.get(entry.id);
    if (block && entry.type === "activity-group") {
      const expanded = expandedRunIds.has(block.id);
      const isFirstEntry = entry === block.entries[0];
      if (isFirstEntry) {
        const live = block === activeBlock;
        const activities = block.entries.flatMap((group) => group.activities);
        const deferredWorkItemIds = activities.flatMap(({ projectedItem }) =>
          projectedItem.item.deferredWork ? [String(projectedItem.sourceItemId)] : [],
        );
        const failed = block === failedBlock;
        const interrupted = !live && !failed && isInterruptedActivityBlock(block, latestRun);
        if (live) {
          // The live row is the block's disclosure and leads its details.
          result.push(
            liveRunFoldRow(
              block.id,
              liveRunId!,
              activeWorkStartedAt ?? block.startedAt,
              liveLabel,
              false,
              resolve,
              expanded,
            ),
          );
        } else {
          const label = failed
            ? resolve(msg({ context: "thread status" })`Failed`)
            : settledActivityLabel(block, latestRun, resolve);
          const nextRow = {
            type: "run-fold" as const,
            id: `run-fold:${block.id}`,
            runId: block.id,
            activityRunId: block.runId,
            createdAt: entry.createdAt,
            historyEndOrdinal: expanded
              ? feedEntryHistoryEndOrdinal(entry)
              : activities.at(-1)?.projectedItem.item.ordinal,
            label,
            expanded,
            ...(deferredWorkItemIds.length > 0 ? { deferredWorkItemIds } : {}),
            ...(failed ? { failed } : {}),
            ...(interrupted ? { interrupted } : {}),
          };
          const cached = runFoldRowsCache.get(entry);
          if (
            cached &&
            cached.id === nextRow.id &&
            cached.activityRunId === nextRow.activityRunId &&
            cached.historyEndOrdinal === nextRow.historyEndOrdinal &&
            cached.label === label &&
            cached.expanded === expanded &&
            cached.failed === nextRow.failed &&
            cached.interrupted === nextRow.interrupted &&
            cached.deferredWorkItemIds?.join("|") === nextRow.deferredWorkItemIds?.join("|")
          ) {
            result.push(cached);
          } else {
            runFoldRowsCache.set(entry, nextRow);
            result.push(nextRow);
          }
        }
      }
      if (expanded) appendCompactActivityDetails(result, entry);
      continue;
    }
    if (
      (entry.type === "message" &&
        entry.message.runId !== null &&
        compactionItemRunIds.has(entry.message.runId) &&
        isCompactionCommandMessage(entry.message)) ||
      (entry.type === "activity-group" &&
        entry.runId !== null &&
        compactionItemRunIds.has(entry.runId) &&
        isResumeCompactionAnswerGroup(entry))
    ) {
      continue;
    }
    appendPresentedFeedEntry(
      result,
      entry,
      expandedWorkGroupIds,
      isWorking && activeRunId === feedEntryRunId(entry),
      zen && liveOperation?.entry === entry ? liveOperation : null,
      windowsHost,
      resolve,
      locale,
    );
  }
  if (
    !zen &&
    showsLiveWork &&
    liveRunId !== null &&
    activeWorkStartedAt !== null &&
    activeBlock === undefined
  ) {
    const previous = blocks.findLast((block) => block.runId === liveRunId);
    const foldId = previous && newest ? activityBlockId(liveRunId, newest, newest.id) : liveRunId;
    const startingLabel =
      latestRun?.providerStartingLabelMsg === undefined
        ? latestRun?.providerStartingLabel
        : resolve(latestRun.providerStartingLabelMsg);
    const currentOperation = liveLabel ?? startingLabel;
    result.push(
      liveRunFoldRow(
        foldId,
        liveRunId,
        activeWorkStartedAt,
        currentOperation,
        assistantStreaming,
        resolve,
      ),
    );
  }
  const latestRow = result.findLast((row) => row.type !== "run-fold");
  const replyIsStreaming =
    latestRow?.type === "message" &&
    latestRow.message.role === "assistant" &&
    latestRow.message.streaming;
  if (
    (zen || liveRunId === null) &&
    isWorking &&
    activeWorkStartedAt !== null &&
    latestRun?.turnEnded !== true &&
    !replyIsStreaming &&
    (activeRunId === null || !compactionCommandRunIds.has(activeRunId)) &&
    !hasPendingRuntimeRequest(sourceFeed, activeRunId) &&
    !result.some(
      (row) =>
        (row.type === "work-toggle" && row.shimmer) ||
        (row.type === "activity-group" &&
          isContextCompactionActivityGroup(row) &&
          row.runId === activeRunId &&
          row.activities[0]?.projectedItem.item.status === "running"),
    )
  ) {
    const waitingOn = activeRunId === null ? 0 : runningSubagentsAtRunTail(feed, activeRunId);
    result.push(
      thinkingRow(
        activeWorkStartedAt,
        activeRunId,
        waitingOn > 0
          ? waitingOnSubagentsLabel(waitingOn, resolve)
          : zen
            ? liveAnswerPreview(feed)
            : null,
        latestRun?.providerStartingLabelMsg === undefined
          ? latestRun?.providerStartingLabel
          : resolve(latestRun.providerStartingLabelMsg),
        latestRun?.providerStarting?.driver,
      ),
    );
  }
  // Reused rows are final: the user message after them never continues a work log.
  for (let index = tailStart; index < result.length; index += 1) {
    const row = result[index]!;
    if (!isWorkLogFeedRow(row) || !isWorkLogFeedRow(result[index + 1])) continue;
    let continued = continuedWorkLogRows.get(row);
    if (!continued) {
      continued = { ...row, continuesWorkLog: true };
      continuedWorkLogRows.set(row, continued);
    }
    result[index] = continued;
  }
  // A run that crosses a user message made the rows before it from entries
  // after it, so a later build cannot restart there even once those entries
  // are gone. Only runs of this build's own entries can cross its restarts.
  const crossings = Array.from({ length: feed.length - start + 1 }, () => 0);
  for (const [runId, last] of lastEntryByRun) {
    const first = firstEntryByRun.get(runId)!;
    if (first >= last) continue;
    crossings[first - start + 1]! += 1;
    crossings[last - start + 1]! -= 1;
  }
  let crossingRuns = 0;
  let crossingIndex = 0;
  const cleanRestarts = restarts.filter((candidate) => {
    if (candidate.entry < start) return true;
    while (crossingIndex <= candidate.entry - start) {
      crossingRuns += crossings[crossingIndex]!;
      crossingIndex += 1;
    }
    return crossingRuns === 0;
  });
  if (cache) {
    cache.presentation = {
      feed,
      latestRun,
      expandedRunIds,
      expandedWorkGroupIds,
      activeWorkStartedAt,
      runlessWorkActive,
      display,
      locale,
      rows: result,
      restarts: cleanRestarts,
      firstEntryByRun,
    };
  }
  return result;
}

const continuedWorkLogRows = new WeakMap<ThreadFeedEntry, ThreadFeedEntry>();

function isWorkLogFeedRow(row: ThreadFeedEntry | undefined): boolean {
  return (
    row !== undefined &&
    (row.type === "work-toggle" ||
      row.type === "thinking" ||
      (row.type === "activity-group" &&
        !isContextCompactionActivityGroup(row) &&
        !isContextHandoffActivityGroup(row) &&
        row.activities.every(
          (activity) =>
            !activity.prominent &&
            activity.projectedItem.item.type !== "notification" &&
            activity.projectedItem.item.type !== "subagent",
        )))
  );
}

export const LIVE_ACTIVITY_ROW_ID = "live-activity-row";

/** Reads the feed before tool visibility filters it, so hidden newer parent work still counts. */
function runningSubagentsAtRunTail(feed: ReadonlyArray<ThreadFeedEntry>, runId: RunId): number {
  let running = 0;
  for (let index = feed.length - 1; index >= 0; index -= 1) {
    const entry = feed[index]!;
    // The run's own finished reply is the parent parking on the children, not new work.
    if (
      entry.type === "message" &&
      entry.message.role === "assistant" &&
      !entry.message.streaming &&
      entry.message.runId === runId
    ) {
      continue;
    }
    if (entry.type !== "activity-group" || entry.runId !== runId) break;
    const items = entry.activities.map((activity) => activity.projectedItem.item);
    if (items.some((item) => item.type !== "subagent")) break;
    running += items.filter(isLiveSubagentTurnItem).length;
  }
  return running;
}

let cachedLiveRunFoldRow: Extract<ThreadFeedEntry, { readonly type: "run-fold" }> | null = null;

function liveRunFoldRow(
  foldId: RunId,
  runId: RunId,
  startedAt: string,
  currentOperation: string | undefined,
  quiet: boolean,
  resolve: MessageResolver,
  expanded?: boolean,
) {
  const label = resolve(msg("Working"));
  // Keyed by run, so the row stays mounted as summary rows and replies appear around it.
  const id = `run-fold:${runId}:live`;
  if (
    cachedLiveRunFoldRow?.id !== id ||
    cachedLiveRunFoldRow.runId !== foldId ||
    cachedLiveRunFoldRow.workingSince !== startedAt ||
    cachedLiveRunFoldRow.label !== label ||
    cachedLiveRunFoldRow.currentOperation !== currentOperation ||
    (cachedLiveRunFoldRow.quiet ?? false) !== quiet ||
    cachedLiveRunFoldRow.expanded !== (expanded ?? false) ||
    cachedLiveRunFoldRow.canExpand !== (expanded !== undefined)
  ) {
    cachedLiveRunFoldRow = {
      type: "run-fold",
      id,
      runId: foldId,
      activityRunId: runId,
      createdAt: startedAt,
      label,
      expanded: expanded ?? false,
      canExpand: expanded !== undefined,
      workingSince: startedAt,
      ...(currentOperation ? { currentOperation } : {}),
      ...(quiet ? { quiet } : {}),
    };
  }
  return cachedLiveRunFoldRow;
}

function thinkingRow(
  createdAt: string,
  runId: RunId | null,
  label: string | null,
  providerStartingLabel: string | undefined,
  providerStartingDriver: string | undefined,
) {
  if (
    cachedThinkingRow?.createdAt !== createdAt ||
    cachedThinkingRow.runId !== runId ||
    (cachedThinkingRow.label ?? null) !== label ||
    cachedThinkingRow.providerStartingLabel !== providerStartingLabel ||
    cachedThinkingRow.providerStartingDriver !== providerStartingDriver
  ) {
    cachedThinkingRow = {
      type: "thinking",
      id: LIVE_ACTIVITY_ROW_ID,
      createdAt,
      runId,
      ...(label === null ? {} : { label }),
      ...(providerStartingLabel === undefined ? {} : { providerStartingLabel }),
      ...(providerStartingLabel === undefined || providerStartingDriver === undefined
        ? {}
        : { providerStartingDriver }),
    };
  }
  return cachedThinkingRow;
}

const compactDetailRows = new WeakMap<ThreadFeedActivity, ThreadFeedActivityGroup>();
const compactActivityImages = new WeakMap<ThreadFeedActivityGroup, ThreadFeedEntry | null>();

function isVisibleThoughtActivity(activity: ThreadFeedActivity): boolean {
  return (
    activity.workEntry.itemType === "reasoning" &&
    !activity.projectedItem.item.deferredWork &&
    Boolean(activity.detail?.trim())
  );
}

function appendCompactActivityDetails(result: ThreadFeedEntry[], entry: ThreadFeedActivityGroup) {
  const activities = entry.activities.filter(
    (activity) =>
      !activity.projectedItem.item.deferredWork &&
      (activity.workEntry.itemType !== "reasoning" || isVisibleThoughtActivity(activity)),
  );
  if (activities.length === 0) return;
  if (activities.every(({ projectedItem }) => projectedItem.item.type === "subagent")) {
    result.push(activities.length === entry.activities.length ? entry : { ...entry, activities });
  } else {
    for (const activity of activities) {
      let row = compactDetailRows.get(activity);
      if (row === undefined) {
        row = {
          ...entry,
          id: `work-detail:${activity.id}`,
          createdAt: activity.createdAt,
          activities: [{ ...activity, groupedToolDetail: true }],
        };
        compactDetailRows.set(activity, row);
      }
      result.push(row);
    }
  }
  let images = compactActivityImages.get(entry);
  if (images === undefined) {
    const viewed = workEntriesViewedImages(activities.map((activity) => activity.workEntry));
    images =
      viewed.length === 0
        ? null
        : {
            type: "viewed-images",
            id: `work-images:${entry.id}`,
            createdAt: entry.createdAt,
            runId: entry.runId,
            images: viewed,
          };
    compactActivityImages.set(entry, images);
  }
  if (images !== null) result.push(images);
}

const LIVE_INTENT_MAX_LENGTH = 120;

/**
 * The agent's own words for what it is doing: the headline or first sentence of its newest
 * thought or progress note. Text still streaming counts once its first sentence is complete.
 */
export function intentHeadline(text: string, complete: boolean): string | undefined {
  // A headline sits at the start; long thoughts are rescanned on every live update.
  const trimmed = text.slice(0, 1000).trimStart();
  const newline = trimmed.indexOf("\n");
  const line = newline === -1 ? trimmed : trimmed.slice(0, newline);
  const lineComplete = complete || newline !== -1;
  const bold = /^\s*(?:#+\s*)?\*\*(.+?)\*\*\s*:?\s*$/u.exec(line);
  if (bold) return compactIntent(bold[1]!);
  const plain = line
    .replace(/^\s*(?:#+|[-*>]|\d+\.)\s+/u, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/(\*\*|__|`)/gu, "");
  const sentence = /^(.+?[.!?…])(?=\s|$)/u.exec(plain)?.[1];
  if (sentence !== undefined) return compactIntent(sentence);
  return lineComplete ? compactIntent(plain) : undefined;
}

function compactIntent(value: string): string | undefined {
  const text = value.replace(/\s+/gu, " ").replace(/:$/u, "").trim();
  return text ? truncate(text, LIVE_INTENT_MAX_LENGTH) : undefined;
}

function liveIntentLabel(
  feed: ReadonlyArray<ThreadFeedEntry>,
  runId: RunId | null,
): string | undefined {
  if (runId === null) return undefined;
  for (let index = feed.length - 1; index >= 0; index -= 1) {
    const entry = feed[index]!;
    if (entry.type === "message") {
      if (entry.message.role === "user" && !isSteerMessage(entry.message)) return undefined;
      if (entry.message.role !== "assistant" || entry.message.runId !== runId) continue;
      const headline = intentHeadline(entry.message.text, !entry.message.streaming);
      if (headline) return headline;
      continue;
    }
    if (entry.type !== "activity-group" || entry.runId !== runId) continue;
    for (let activityIndex = entry.activities.length - 1; activityIndex >= 0; activityIndex -= 1) {
      const activity = entry.activities[activityIndex]!;
      if (activity.workEntry.itemType !== "reasoning" || activity.projectedItem.item.deferredWork)
        continue;
      const running = activity.projectedItem.item.status === "running";
      const headline = activity.detail ? intentHeadline(activity.detail, !running) : undefined;
      if (headline) return headline;
      // A thought still forming is newer than any earlier note: the row says "Thinking".
      if (running) return undefined;
    }
  }
  return undefined;
}

/** Plain-language names for common work, so the live row never shows a path or program. */
function friendlyToolPhrase(
  activity: ThreadFeedActivity,
  presentTense: boolean,
  resolve: MessageResolver,
): string | null {
  const category = activityGroupCategory(activity);
  const exploration = category === "exploration" ? explorationAction(activity) : null;
  if (category === "test") return resolve(presentTense ? msg("Running tests") : msg("Ran tests"));
  if (exploration === "read" || category === "read")
    return resolve(presentTense ? msg("Reading files") : msg("Read files"));
  if (exploration !== null || category === "code-search")
    return resolve(presentTense ? msg("Searching the code") : msg("Searched the code"));
  if (category === "search")
    return resolve(presentTense ? msg("Searching the web") : msg("Searched the web"));
  if (category === "edit")
    return resolve(presentTense ? msg("Editing files") : msg("Edited files"));
  if (category === "command")
    return resolve(presentTense ? msg("Running a command") : msg("Ran a command"));
  if (category === "browser")
    return resolve(presentTense ? msg("Using the browser") : msg("Used the browser"));
  return null;
}

/** Names the latest finished step, so a live row never sits on a bare "Working". */
function recentActivityLabel(
  feed: ReadonlyArray<ThreadFeedEntry>,
  runId: RunId | null,
  windowsHost: boolean,
  resolve: MessageResolver,
): string | undefined {
  for (let index = feed.length - 1; index >= 0; index -= 1) {
    const entry = feed[index]!;
    if (entry.type === "message" && entry.message.role === "user" && !isSteerMessage(entry.message))
      return undefined;
    if (entry.type !== "activity-group" || entry.runId !== runId) continue;
    for (let activityIndex = entry.activities.length - 1; activityIndex >= 0; activityIndex -= 1) {
      const activity = entry.activities[activityIndex]!;
      const item = activity.projectedItem.item;
      if (item.deferredWork || item.type === "subagent") continue;
      if (
        activity.toolLike &&
        activity.workEntry.itemType !== "reasoning" &&
        activity.lifecycleStatus !== "inProgress" &&
        activity.lifecycleStatus !== "declined"
      ) {
        return (
          friendlyToolPhrase(activity, false, resolve) ??
          liveToolActivitySummary(activity, false, windowsHost, resolve)
        );
      }
    }
  }
  return undefined;
}

function activeOperationLabel(
  activity: ThreadFeedActivity,
  count: number,
  windowsHost: boolean,
  resolve: MessageResolver,
): string {
  const friendly = friendlyToolPhrase(activity, true, resolve);
  if (friendly !== null) return friendly;
  const operation = liveToolActivitySummary(activity, true, windowsHost, resolve);
  return count > 1
    ? resolve(msg`${{ names: operation }} and ${{ count: count - 1 }} more`)
    : operation;
}

function appendPresentedFeedEntry(
  result: ThreadFeedEntry[],
  entry: Exclude<
    ThreadFeedEntry,
    { readonly type: "run-fold" | "work-toggle" | "thinking" | "viewed-images" }
  >,
  expandedWorkGroupIds: ReadonlySet<string>,
  isWorking: boolean,
  liveOperation: LiveOperation | null,
  windowsHost: boolean,
  resolve: MessageResolver,
  locale: string | undefined,
): void {
  if (entry.type !== "activity-group") {
    result.push(entry);
    return;
  }
  if (
    isContextCompactionActivityGroup(entry) ||
    isContextHandoffActivityGroup(entry) ||
    isUserInputActivityGroup(entry) ||
    entry.activities[0]?.projectedItem.item.type === "subagent"
  ) {
    result.push(entry);
    return;
  }

  let cached = presentedActivityGroupsCache.get(entry);
  if (
    !cached ||
    cached.isWorking !== isWorking ||
    cached.liveOperation?.activityId !== liveOperation?.activityId ||
    cached.liveOperation?.count !== liveOperation?.count ||
    cached.windowsHost !== windowsHost ||
    cached.locale !== locale ||
    cached.rows.some(
      (row) => row.type === "work-toggle" && expandedWorkGroupIds.has(row.groupId) !== row.expanded,
    )
  ) {
    const rows: ThreadFeedEntry[] = [];
    appendActivityGroupRows(
      rows,
      entry,
      expandedWorkGroupIds,
      isWorking,
      liveOperation,
      windowsHost,
      resolve,
    );
    cached = { isWorking, liveOperation, windowsHost, locale, rows };
    presentedActivityGroupsCache.set(entry, cached);
  }
  for (const row of cached.rows) {
    result.push(row);
  }
}

interface LiveOperation {
  readonly entry: ThreadFeedActivityGroup;
  readonly activityId: string;
  readonly count: number;
}

function isRunningBackgroundCommand(activity: ThreadFeedActivity): boolean {
  const item = activity.projectedItem.item;
  return (
    item.type === "command_execution" &&
    item.status === "running" &&
    (item.monitor === true || item.completionWake === "always" || item.deferredWork !== undefined)
  );
}

function findLiveOperation(
  feed: ReadonlyArray<ThreadFeedEntry>,
  runId: RunId | null,
): LiveOperation | null {
  let head: { entry: ThreadFeedActivityGroup; activityId: string } | null = null;
  let count = 0;
  for (let index = feed.length - 1; index >= 0; index -= 1) {
    const entry = feed[index]!;
    if (entry.type !== "activity-group" || entry.runId !== runId) continue;
    for (let activityIndex = entry.activities.length - 1; activityIndex >= 0; activityIndex -= 1) {
      const activity = entry.activities[activityIndex]!;
      const item = activity.projectedItem.item;
      if (
        item.status !== "running" ||
        activityNeedsAttention(activity) ||
        !activity.toolLike ||
        item.type === "reasoning" ||
        item.type === "subagent"
      )
        continue;
      head ??= { entry, activityId: activity.id };
      count += 1;
    }
  }
  return head === null ? null : { ...head, count };
}

function hasPendingRuntimeRequest(
  feed: ReadonlyArray<ThreadFeedEntry>,
  runId: RunId | null,
): boolean {
  return feed.some(
    (entry) =>
      entry.type === "activity-group" &&
      entry.runId === runId &&
      entry.activities.some(
        (activity) => activity.lifecycleStatus === "inProgress" && activityNeedsAttention(activity),
      ),
  );
}

function appendActivityGroupRows(
  result: ThreadFeedEntry[],
  entry: ThreadFeedActivityGroup,
  expandedWorkGroupIds: ReadonlySet<string>,
  isWorking: boolean,
  liveOperation: LiveOperation | null,
  windowsHost: boolean,
  resolve: MessageResolver,
): void {
  const groups: Array<{
    readonly anchor: ThreadFeedActivity;
    readonly category: ReturnType<typeof activityGroupCategory> | "standalone";
    readonly activities: ThreadFeedActivity[];
  }> = [];
  let current: (typeof groups)[number] | null = null;
  let reasoning: (typeof groups)[number] | null = null;
  for (const activity of entry.activities) {
    const item = activity.projectedItem.item;
    const visible =
      activityNeedsAttention(activity) ||
      threadFeedActivityIsVisible(activity) ||
      isRunningBackgroundCommand(activity) ||
      (isWorking && activity.lifecycleStatus === "inProgress");
    if (activity.prominent || activityNeedsAttention(activity) || item.type === "notification") {
      current = null;
      reasoning = null;
      if (visible)
        groups.push({ anchor: activity, category: "standalone", activities: [activity] });
      continue;
    }
    const category = activityGroupCategory(activity);
    if (category === "reasoning") {
      if (reasoning === null) {
        reasoning = { anchor: activity, category, activities: [] };
        groups.push(reasoning);
      }
      if (visible) reasoning.activities.push(activity);
      continue;
    }
    if (current === null || current.category !== category) {
      current = { anchor: activity, category, activities: [] };
      groups.push(current);
    }
    if (visible) current.activities.push(activity);
  }
  for (const { anchor, category, activities } of groups) {
    if (activities.length === 0) continue;
    if (category === "standalone") {
      result.push(
        entry.activities.length === 1
          ? entry
          : {
              type: "activity-group",
              id: anchor.id,
              createdAt: anchor.createdAt,
              runId: anchor.runId,
              activities,
            },
      );
      continue;
    }
    const groupId = `work-group:${anchor.id}`;
    appendToolGroupRows(
      result,
      anchor,
      activities,
      category,
      groupId,
      expandedWorkGroupIds.has(groupId),
      isWorking,
      liveOperation,
      windowsHost,
      resolve,
    );
    const images = workEntriesViewedImages(activities.map((activity) => activity.workEntry));
    if (images.length > 0) {
      result.push({
        type: "viewed-images",
        id: `${groupId}:viewed-images`,
        createdAt: anchor.createdAt,
        runId: anchor.runId,
        images,
      });
    }
  }
}

function simpleToolCommand(activity: ThreadFeedActivity): string | null {
  const command = activity.workEntry.command;
  if (!command) return null;
  const text = commandDisplayText(command).trim();
  return /[;&|<>\n\r\x60$]/u.test(text) ? null : text;
}

function shellReadPath(command: string): string | null {
  const match =
    /^(?:cat|(?:head|tail)(?:\s+-n\s+\d+)?|sed\s+-n\s+['"]\d+(?:,\d+)?p['"])\s+(?:--\s+)?(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_./@+,:=-]+))$/u.exec(
      command,
    );
  const path = match?.[1] ?? match?.[2] ?? match?.[3];
  return path === undefined || path.startsWith("-") ? null : path;
}

function explorationAction(activity: ThreadFeedActivity): "read" | "search" | "list" | null {
  const item = activity.projectedItem.item;
  const action = toolGroupAction(activity.workEntry);
  if (action === "read") return "read";
  if (action === "code-search") {
    return item.type === "dynamic_tool" &&
      /^(?:ls|list_directory|list_files)$/iu.test(item.toolName ?? "")
      ? "list"
      : "search";
  }
  const command = simpleToolCommand(activity);
  if (command === null) return null;
  if (shellReadPath(command) !== null) return "read";
  if (/^(?:ls|rg\s+--files)(?:\s|$)/u.test(command)) return "list";
  if (/^(?:rg|grep)(?:\s|$)/u.test(command)) return "search";
  if (
    /^find(?:\s|$)/u.test(command) &&
    !/(?:^|\s)-(?:delete|exec|execdir|ok|okdir|fls|fprint|fprint0|fprintf)(?:\s|$)/u.test(command)
  )
    return "search";
  return null;
}

function activityGroupCategory(activity: ThreadFeedActivity) {
  if (activity.workEntry.itemType === "reasoning") return "reasoning";
  if (explorationAction(activity) !== null) return "exploration";
  const action = toolGroupAction(activity.workEntry);
  if (action === "command") {
    const command = simpleToolCommand(activity);
    if (
      command !== null &&
      /^(?:(?:vp|cargo|go|npm|pnpm|yarn|bun|swift)\s+test|(?:vitest|pytest|jest))(?:\s|$)/u.test(
        command,
      ) &&
      !/(?:^|\s)(?:-h|--help|-v|--version|--dry-run|--list|--listTests|--collect-only)(?:\s|$)/u.test(
        command,
      )
    )
      return "test";
  }
  return action;
}

function explorationSummary(
  activities: ReadonlyArray<ThreadFeedActivity>,
  live: boolean,
  resolve: MessageResolver,
): string {
  const paths = new Set<string>();
  let searches = 0;
  let explored = false;
  for (const activity of activities) {
    if (activity.lifecycleStatus !== "completed" || activity.status === "failure") continue;
    explored = true;
    const action = explorationAction(activity);
    if (action === "read") {
      const command = simpleToolCommand(activity);
      const path = command === null ? null : shellReadPath(command);
      if (path !== null) paths.add(path);
      else for (const path of collectToolFilePaths(activity.projectedItem.item)) paths.add(path);
    } else if (action === "search") {
      searches += 1;
    }
  }
  if (paths.size > 0 && searches > 0) {
    return resolve(
      msg`${plural(
        { files: paths.size },
        {
          one: part`Explored ${{ files: paths.size }} file`,
          other: part`Explored ${{ files: paths.size }} files`,
        },
      )}, ${plural(
        { searches },
        { one: part`${{ searches }} search`, other: part`${{ searches }} searches` },
      )}`,
    );
  }
  if (paths.size > 0) {
    return resolve(
      msg`${plural(
        { count: paths.size },
        {
          one: part`Explored ${{ count: paths.size }} file`,
          other: part`Explored ${{ count: paths.size }} files`,
        },
      )}`,
    );
  }
  if (searches > 0) {
    return resolve(
      msg`${plural(
        { count: searches },
        {
          one: part`Explored with ${{ count: searches }} search`,
          other: part`Explored with ${{ count: searches }} searches`,
        },
      )}`,
    );
  }
  if (explored) return resolve(msg("Explored files"));
  if (live) return resolve(msg("Exploring"));
  return resolve(
    msg`${plural(
      { count: activities.length },
      {
        one: part`Used ${{ count: activities.length }} tool`,
        other: part`Used ${{ count: activities.length }} tools`,
      },
    )}`,
  );
}

function appendToolGroupRows(
  result: ThreadFeedEntry[],
  anchor: ThreadFeedActivity,
  activities: ReadonlyArray<ThreadFeedActivity>,
  category: ReturnType<typeof activityGroupCategory>,
  groupId: string,
  expanded: boolean,
  isWorking: boolean,
  liveOperation: LiveOperation | null,
  windowsHost: boolean,
  resolve: MessageResolver,
): void {
  const active = activities.find((activity) => activity.id === liveOperation?.activityId);
  const latestActivity = active ?? activities.at(-1)!;
  const live = activities.some(
    (activity) =>
      isRunningBackgroundCommand(activity) ||
      (isWorking && activity.lifecycleStatus === "inProgress"),
  );
  const workEntries = activities.map((activity) => activity.workEntry);
  const summary =
    category === "reasoning"
      ? resolve(msg("Thought process"))
      : category === "exploration"
        ? explorationSummary(activities, live, resolve)
        : category === "test"
          ? resolve(live ? msg("Tests") : msg("Ran tests"))
          : category === "command" && live
            ? resolve(
                msg`${plural(
                  { count: activities.length },
                  {
                    one: part`${{ count: activities.length }} command`,
                    other: part`${{ count: activities.length }} commands`,
                  },
                )}`,
              )
            : summarizeToolGroup(workEntries, resolve).summary;
  const operation = active
    ? category === "test"
      ? resolve(msg("Running tests"))
      : liveToolActivitySummary(active, true, windowsHost, resolve)
    : null;
  const currentOperation =
    operation !== null && liveOperation !== null && liveOperation.count > 1
      ? resolve(msg`${{ names: operation }} and ${{ count: liveOperation.count - 1 }} more`)
      : operation;
  const primarySourceActivity = activities.find(
    (activity) => activity.workEntry.toolSource !== undefined,
  );
  const primarySourceKey = primarySourceActivity?.workEntry.toolSource?.key;
  const primarySourceIcon = primarySourceKey
    ? (activities.find(
        (activity) =>
          activity.workEntry.toolSource?.key === primarySourceKey &&
          activity.workEntry.toolIcon !== undefined,
      )?.workEntry.toolIcon ?? primarySourceActivity?.workEntry.toolSource?.icon)
    : undefined;
  const groupToolSurface =
    primarySourceActivity?.workEntry.toolSurface ??
    latestActivity.workEntry.toolSurface ??
    activities.findLast((activity) => activity.workEntry.toolSurface !== undefined)?.workEntry
      .toolSurface;
  const groupToolIcon =
    primarySourceIcon ??
    latestActivity.workEntry.toolIcon ??
    activities.findLast((activity) => activity.workEntry.toolIcon !== undefined)?.workEntry
      .toolIcon;
  const summaryToolIcon = live
    ? resolveWorkEntryToolPresentation(latestActivity.workEntry, undefined, resolve)?.icon
    : undefined;
  result.push({
    type: "work-toggle",
    id: `work-toggle:${groupId}`,
    historyEndOrdinal: activities.at(-1)?.projectedItem.item.ordinal,
    createdAt: anchor.createdAt,
    runId: anchor.runId,
    groupId,
    hiddenCount: activities.length,
    expanded,
    summary,
    summaryKind: category === "exploration" ? "read" : toolGroupSummaryKind(workEntries),
    ...(groupToolSurface ? { toolSurface: groupToolSurface } : {}),
    ...(groupToolIcon ? { toolIcon: groupToolIcon } : {}),
    ...(primarySourceKey ? { toolSourceKey: primarySourceKey } : {}),
    ...(summaryToolIcon ? { summaryToolIcon } : {}),
    ...(currentOperation ? { currentOperation } : {}),
    hasFailure: (() => {
      const lastToolLike = activities.findLast((activity) => activity.toolLike);
      return (
        lastToolLike !== undefined && workEntryDisplayIndicatesToolFailure(lastToolLike.workEntry)
      );
    })(),
    live,
    shimmer: active !== undefined,
  });
  if (!expanded) return;
  result.push({
    type: "activity-group",
    id: `work-details:${groupId}`,
    createdAt: activities[0]!.createdAt,
    runId: activities[0]!.runId,
    activities: activities.map((activity) => ({
      ...activity,
      groupedToolDetail: true,
    })),
  });
}

function liveToolActivitySummary(
  activity: ThreadFeedActivity,
  presentTense: boolean,
  windowsHost: boolean,
  resolve: MessageResolver,
): string {
  const status = liveActivityToolStatus(activity.lifecycleStatus, presentTense);
  const presentation = resolveWorkEntryToolPresentation(
    { ...activity.workEntry, toolLifecycleStatus: status },
    undefined,
    resolve,
  );
  if (presentation) return presentation.displayName;
  const command = activity.workEntry.command?.trim();
  if (command) {
    const program = commandProgramName(command, windowsHost);
    if (program === null || program === undefined) {
      return status === "inProgress"
        ? resolve(msg("Running command"))
        : status === "failed"
          ? resolve(msg("Failed command"))
          : status === "declined"
            ? resolve(msg("Declined command"))
            : status === "stopped"
              ? resolve(msg("Stopped command"))
              : resolve(msg("Ran command"));
    }
    return status === "inProgress"
      ? resolve(msg`Running ${{ program }}`)
      : status === "failed"
        ? resolve(msg`Failed ${{ program }}`)
        : status === "declined"
          ? resolve(msg`Declined ${{ program }}`)
          : status === "stopped"
            ? resolve(msg`Stopped ${{ program }}`)
            : resolve(msg`Ran ${{ program }}`);
  }
  return (
    commandlessCommandLabel(activity.workEntry, status, resolve) ??
    compactWorkEntryText(activity.detail ?? activity.summary)
  );
}

interface ThreadFeedBuild {
  readonly rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly locale: string | undefined;
  readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt> | undefined;
  readonly nodes: ReadonlyArray<OrchestrationV2ExecutionNode> | undefined;
  readonly foldedAnswerRunIdByMessageId: ReadonlyMap<string, RunId | null>;
  readonly delegatedChildrenByRun: ReadonlyMap<RunId, ReadonlySet<string>>;
  readonly feed: ReadonlyArray<ThreadFeedEntry>;
  /** Grouping is empty before `row`: the rows before it produced `feed.slice(0, feedLength)`. */
  readonly restarts: ReadonlyArray<{ readonly row: number; readonly feedLength: number }>;
}

/**
 * Keep one cache per on-screen feed across renders to reuse unchanged prefixes during streaming.
 * Sharing it between threads would make their results evict each other.
 */
export interface ThreadFeedCache {
  feedBuild: ThreadFeedBuild | null;
  presentation: ThreadFeedPresentationBuild | null;
}

export function createThreadFeedCache(): ThreadFeedCache {
  return { feedBuild: null, presentation: null };
}

function setsEqual<T>(left: ReadonlySet<T>, right: ReadonlySet<T>): boolean {
  if (left.size !== right.size) return false;
  for (const value of left) if (!right.has(value)) return false;
  return true;
}

function mapsEqual<K, V>(left: ReadonlyMap<K, V>, right: ReadonlyMap<K, V>): boolean {
  if (left.size !== right.size) return false;
  for (const [key, value] of left) {
    if (!right.has(key) || right.get(key) !== value) return false;
  }
  return true;
}

function setMapsEqual<K, V>(
  left: ReadonlyMap<K, ReadonlySet<V>>,
  right: ReadonlyMap<K, ReadonlySet<V>>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [key, values] of left) {
    const other = right.get(key);
    if (other === undefined || !setsEqual(values, other)) return false;
  }
  return true;
}

/** Index of the first entry that differs, or the shorter length when one extends the other. */
function firstChangedIndex<T>(previous: ReadonlyArray<T>, next: ReadonlyArray<T>): number {
  const limit = Math.min(previous.length, next.length);
  let index = 0;
  while (index < limit && previous[index] === next[index]) index += 1;
  return index;
}

export function buildThreadFeed(
  visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  options?: {
    readonly anchoredMessages?: ReadonlyArray<LocalThreadMessage>;
    readonly attempts?: ReadonlyArray<OrchestrationV2RunAttempt>;
    readonly nodes?: ReadonlyArray<OrchestrationV2ExecutionNode>;
    readonly cache?: ThreadFeedCache;
    readonly resolve?: MessageResolver;
    /** Keys the caches; text comes from `resolve`. */
    readonly locale?: string;
  },
): ReadonlyArray<ThreadFeedEntry> {
  const anchoredMessages = options?.anchoredMessages ?? [];
  const resolve = options?.resolve ?? m;
  const locale = options?.locale;
  const attemptByRootNodeId = new Map(
    (options?.attempts ?? []).map((attempt) => [attempt.rootNodeId, attempt] as const),
  );
  const nodeById = new Map((options?.nodes ?? []).map((node) => [node.id, node] as const));
  const resolveAttemptId = (item: OrchestrationV2TurnItem): RunAttemptId | null => {
    if (item.nodeId === null || item.runId === null) return null;
    let nodeId: OrchestrationV2ExecutionNode["id"] | null = item.nodeId;
    const visited = new Set<OrchestrationV2ExecutionNode["id"]>();
    while (nodeId !== null && !visited.has(nodeId)) {
      visited.add(nodeId);
      const directAttempt = attemptByRootNodeId.get(nodeId);
      if (directAttempt?.runId === item.runId) return directAttempt.id;
      const node = nodeById.get(nodeId);
      if (node === undefined) return null;
      const rootAttempt = attemptByRootNodeId.get(node.rootNodeId);
      if (rootAttempt?.runId === item.runId) return rootAttempt.id;
      nodeId = node.parentNodeId;
    }
    return null;
  };
  // Thread-wide facts that change rows anywhere in the feed. A cached prefix
  // is reused only while these match the build that produced it.
  // An answer that started a later run stays a normal message at that run's position.
  const foldedAnswerRunIdByMessageId = new Map<string, RunId | null>();
  const delegatedChildrenByRun = new Map<RunId, Set<string>>();
  for (const { item } of visibleTurnItems) {
    if (item.type === "user_input_request" && item.questionAnswer) {
      foldedAnswerRunIdByMessageId.set(`async-answer:${item.questionAnswer.requestId}`, item.runId);
    } else if (item.type === "subagent" && item.origin === "app_owned" && item.runId !== null) {
      const children = delegatedChildrenByRun.get(item.runId) ?? new Set<string>();
      children.add(item.subagentId);
      delegatedChildrenByRun.set(item.runId, children);
    }
  }

  const cache = options?.cache;
  const previous = cache?.feedBuild ?? null;
  let restartIndex = -1;
  if (
    previous !== null &&
    anchoredMessages.length === 0 &&
    previous.locale === locale &&
    previous.attempts === options?.attempts &&
    previous.nodes === options?.nodes &&
    mapsEqual(previous.foldedAnswerRunIdByMessageId, foldedAnswerRunIdByMessageId) &&
    setMapsEqual(previous.delegatedChildrenByRun, delegatedChildrenByRun)
  ) {
    const firstChanged = firstChangedIndex(previous.rows, visibleTurnItems);
    restartIndex = previous.restarts.length - 1;
    while (restartIndex >= 0 && previous.restarts[restartIndex]!.row > firstChanged) {
      restartIndex -= 1;
    }
  }
  // Unchanged rows rebuild the same feed; returning it keeps the screen's props equal.
  if (restartIndex !== -1 && previous!.rows === visibleTurnItems) return previous!.feed;
  const restart = restartIndex === -1 ? null : previous!.restarts[restartIndex]!;
  const prefix = restart === null ? [] : previous!.feed.slice(0, restart.feedLength);
  const restarts = restart === null ? [] : previous!.restarts.slice(0, restartIndex + 1);

  const entries: RawThreadFeedEntry[] = [];
  const entryRows: number[] = [];
  // A stopped compaction's own row already says it stopped. A `/compact` run stopped
  // before its provider started has no such row, so it keeps the interrupted one.
  const compactPromptRunIds = new Set<RunId>();
  const compactedRunIds = new Set<RunId>();
  for (const { item } of visibleTurnItems) {
    if (item.runId === null) continue;
    if (item.type === "user_message" && isCompactionCommandMessage({ role: "user", ...item })) {
      compactPromptRunIds.add(item.runId);
    } else if (item.type === "compaction") {
      compactedRunIds.add(item.runId);
    }
  }
  let allTurnItems: ReadonlyArray<OrchestrationV2TurnItem> | undefined;
  for (let index = restart?.row ?? 0; index < visibleTurnItems.length; index += 1) {
    const row = visibleTurnItems[index]!;
    const item = row.item;
    if (turnItemIsWorkspacePreparation(item) && !item.deferredWork) continue;
    if (item.type === "todo_list" || item.type === "checkpoint") continue;
    if (
      item.type === "system_notice" &&
      (item.mcpSignIn !== undefined ||
        (item.nativeItemRef?.driver === "codex" &&
          item.nativeItemRef.nativeId?.startsWith("mcp-startup-failed:") === true))
    )
      continue;
    if (turnItemIsWithdrawnReply(item)) continue;
    if (
      item.type === "user_message" &&
      item.inputIntent === "queued_turn" &&
      item.status === "pending"
    )
      continue;
    if (
      item.type === "user_message" &&
      foldedAnswerRunIdByMessageId.get(item.messageId) === item.runId
    )
      continue;
    if (
      item.type === "run_interrupt_request" ||
      (item.type === "run_interrupt_result" &&
        item.runId !== null &&
        compactPromptRunIds.has(item.runId) &&
        compactedRunIds.has(item.runId))
    ) {
      continue;
    }
    const attemptId = resolveAttemptId(item);
    const resolvedApprovalPrompt =
      item.type === "approval_request" &&
      item.requestKind === "command" &&
      isGenericCommandApprovalDetail(item.prompt)
        ? resolveApprovalItemCommandDetail(
            item,
            (allTurnItems ??= visibleTurnItems.map((candidate) => candidate.item)),
          )
        : undefined;
    const cached = projectedEntriesCache.get(row);
    if (
      cached?.attemptId === attemptId &&
      cached.locale === locale &&
      cached.resolvedApprovalPrompt === resolvedApprovalPrompt
    ) {
      for (const entry of cached.entries) {
        entries.push(entry);
        entryRows.push(index);
      }
      continue;
    }
    const createdAt = DateTime.formatIso(item.startedAt ?? item.updatedAt);
    const render =
      item.type === "dynamic_tool" && item.status === "completed"
        ? htmlRenderFromToolItem(item)
        : undefined;
    if (render) {
      const entry: RawThreadFeedEntry = {
        type: "html-render",
        id: `html-render:${row.visibility}:${row.sourceThreadId}:${row.sourceItemId}`,
        historyEndOrdinal: item.ordinal,
        createdAt,
        runId: item.runId,
        render,
      };
      projectedEntriesCache.set(row, { attemptId, locale, entries: [entry] });
      entries.push(entry);
      entryRows.push(index);
      continue;
    }
    const sentMessage =
      item.type === "dynamic_tool" && item.status === "completed"
        ? sentMessageFromToolItem(item)
        : undefined;
    if (sentMessage !== undefined) {
      const entry: RawThreadFeedEntry = {
        type: "sent-message",
        id: `sent-message:${row.visibility}:${row.sourceThreadId}:${row.sourceItemId}`,
        historyEndOrdinal: item.ordinal,
        createdAt,
        runId: item.runId,
        text: sentMessage,
      };
      projectedEntriesCache.set(row, { attemptId, locale, entries: [entry] });
      entries.push(entry);
      entryRows.push(index);
      continue;
    }
    if (item.type === "user_message" || item.type === "assistant_message") {
      const updatedAt = DateTime.formatIso(item.updatedAt);
      const entry: RawThreadFeedEntry = {
        type: "message",
        id: item.messageId,
        createdAt,
        message: {
          id: item.messageId,
          role: item.type === "user_message" ? "user" : "assistant",
          text: item.text,
          ...(item.type === "user_message" && item.context ? { context: item.context } : {}),
          attachments: item.attachments ?? [],
          runId: item.runId,
          streaming: item.type === "assistant_message" && item.streaming,
          ...(item.type === "user_message"
            ? {
                inputIntent: item.inputIntent,
                createdBy: item.createdBy,
                creationSource: item.creationSource,
                ...(item.scheduledTaskId ? { scheduledTaskId: item.scheduledTaskId } : {}),
                ...(item.senderThreadId ? { senderThreadId: item.senderThreadId } : {}),
                ...(item.linkedSender ? { linkedSender: item.linkedSender } : {}),
                ...(item.idleCompaction ? { idleCompaction: item.idleCompaction } : {}),
              }
            : {}),
          visibility: row.visibility,
          sourceThreadId: row.sourceThreadId,
          createdAt,
          updatedAt,
          projectedItem: row,
        },
      };
      projectedEntriesCache.set(row, { attemptId, locale, entries: [entry] });
      entries.push(entry);
      entryRows.push(index);
      continue;
    }
    const activity = toFeedActivity(row, attemptId, resolve, resolvedApprovalPrompt);
    const rowEntries: RawThreadFeedEntry[] = [
      { type: "activity", id: activity.id, createdAt, runId: item.runId, activity },
    ];
    // The card follows its tool activity: a feed restart resumes after a row's last entry.
    const app = item.type === "dynamic_tool" ? mcpAppFromToolItem(item) : undefined;
    if (app) {
      rowEntries.push({
        type: "mcp-app",
        id: `mcp-app:${row.visibility}:${row.sourceThreadId}:${row.sourceItemId}`,
        historyEndOrdinal: item.ordinal,
        createdAt,
        runId: item.runId,
        sourceThreadId: row.sourceThreadId,
        itemId: row.sourceItemId,
        revision: turnItemDetailRevision(item),
        app,
      });
    }
    projectedEntriesCache.set(row, {
      attemptId,
      locale,
      ...(resolvedApprovalPrompt !== undefined ? { resolvedApprovalPrompt } : {}),
      entries: rowEntries,
    });
    for (const entry of rowEntries) {
      entries.push(entry);
      entryRows.push(index);
    }
  }
  const retainedMessageIds = new Set([
    ...foldedAnswerRunIdByMessageId.keys(),
    ...entries.flatMap((entry) => (entry.type === "message" ? [entry.id] : [])),
  ]);
  const appendLocalMessage = (message: LocalThreadMessage): RawThreadFeedEntry => {
    const cached = localMessageEntriesCache.get(message);
    if (cached) return cached;
    const entry: Extract<RawThreadFeedEntry, { readonly type: "message" }> = {
      type: "message",
      id: message.id,
      createdAt: message.createdAt,
      message: {
        id: message.id,
        role: message.role === "assistant" ? "assistant" : "user",
        text: message.text,
        ...(message.context ? { context: message.context } : {}),
        attachments: message.attachments ?? [],
        runId: null,
        streaming: message.streaming,
        visibility: "local",
        sourceThreadId: ThreadId.make("local-feedback"),
        createdAt: message.createdAt,
        updatedAt: message.updatedAt,
      },
    };
    localMessageEntriesCache.set(message, entry);
    return entry;
  };
  for (const message of anchoredMessages) {
    if (retainedMessageIds.has(message.id)) continue;
    retainedMessageIds.add(message.id);
    const entry = appendLocalMessage(message);
    const insertionIndex = entries.findIndex(
      (candidate) => candidate.createdAt > message.createdAt,
    );
    if (insertionIndex === -1) entries.push(entry);
    else entries.splice(insertionIndex, 0, entry);
  }
  const grouped = groupAdjacentActivities(
    entries,
    delegatedChildrenByRun,
    // Anchored messages shift entries away from their rows; such a build is not reused.
    anchoredMessages.length > 0
      ? undefined
      : (entryIndex, groupedLength) =>
          restarts.push({
            row: entryRows[entryIndex]! + 1,
            feedLength: prefix.length + groupedLength,
          }),
  );
  const feed = prefix.length === 0 ? grouped : prefix.concat(grouped);
  if (cache) {
    cache.feedBuild =
      anchoredMessages.length > 0
        ? null
        : {
            rows: visibleTurnItems,
            locale,
            attempts: options?.attempts,
            nodes: options?.nodes,
            foldedAnswerRunIdByMessageId,
            delegatedChildrenByRun,
            feed,
            restarts,
          };
  }
  return feed;
}
