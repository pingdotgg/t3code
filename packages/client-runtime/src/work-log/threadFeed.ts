import type { ThreadPendingApproval, ThreadPendingUserInput } from "../state/threadRequests.ts";
import { linkRequestTargetName } from "../linkRequest.ts";
import { visibleSwitchRunId } from "../handoff.ts";
import {
  selectRetainedTurnFoldAssistantIds,
  turnItemFoldReplyEntry,
  type TurnFoldReplyEntry,
} from "../turnFoldReplies.ts";
import {
  turnItemIsWithdrawnReply,
  turnItemIsWorkspacePreparation,
} from "../state/turnItemPresentation.ts";
import { formatSubagentDisplayTitle } from "../state/subagentDisplay.ts";
import {
  isLiveSubagentTurnItem,
  createSubagentWakeMatcher,
  waitingOnSubagentsLabel,
} from "../state/subagentRuntime.ts";
import { extractToolActivityPresentation } from "./toolPresentation.ts";
import {
  turnItemDetailRevision,
  turnItemHasDetail,
  turnItemNeedsDetailFetch,
} from "./itemDetail.ts";
import { commandDisplayText, commandProgramName } from "./commandLabel.ts";
import {
  commandlessCommandLabel,
  contextCompactionLabel,
  formatSystemNoticeDisplayText,
  isDuplicateFailureMessage,
  liveThoughtLine,
  toolItemForDisplay,
  workEntryDisplayIndicatesToolFailure,
  workEntryIsFoldableTrailingActivity,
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
} from "./presentation.ts";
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
import {
  idleCompactionOf,
  isCompactionCommandMessage,
  isOrchestrationV2WorkActive,
  isThreadMoveMessage,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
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
import { mFallback, msg, plural, part, type M, type Msg } from "gt-i18n";
import { runStopReasonLabel } from "../contractLabels.ts";
import { IDLE_COMPACTION_TITLES, IDLE_COMPACTING_LABELS } from "../userMessage.ts";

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
  readonly live?: boolean;
  /** Lone calls carry the group header's label and id until a second call joins. */
  readonly groupStandIn?: { readonly groupId: string; readonly label: string };
  readonly repeatCount?: number;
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
  readonly compactionStopped?: boolean;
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

type SwitchHandoffRow = OrchestrationV2ProjectedTurnItem & {
  readonly item: Extract<OrchestrationV2TurnItem, { type: "handoff" }>;
};

type RawThreadFeedEntry = (
  | {
      readonly type: "message";
      readonly id: string;
      readonly createdAt: string;
      readonly message: ThreadFeedMessage;
      readonly switchHandoff?: SwitchHandoffRow;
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

export interface ThreadFeedWorkingWarning {
  readonly id: string;
  readonly title: string | null;
  readonly message: string;
  readonly repeatCount?: number;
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
      readonly thought?: string;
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
      /** Set while the run works: the row shows a live timer and does not toggle. */
      readonly workingSince?: string;
      /** Non-fatal warnings surfaced on the live Working fold header. */
      readonly warnings?: ReadonlyArray<ThreadFeedWorkingWarning>;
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
  resolve: M = mFallback,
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
        firstPath,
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
        ? entry.changedFiles[0]!
        : resolve(
            msg`${{ path: entry.changedFiles[0]! }} +${{ count: String(entry.changedFiles.length - 1) }} more`,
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
    readonly entries: ReadonlyArray<RawThreadFeedEntry>;
    readonly switchHandoff?: SwitchHandoffRow;
    readonly compactionStopped?: boolean;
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
    readonly activeRunId: RunId | null;
    readonly isWorking: boolean;
    readonly activeTail: boolean;
    readonly failedRun: boolean;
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
  resolve: M = mFallback,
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
    (item.type === "system_notice" && item.mcpSignIn !== undefined) ||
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

function itemIcon(item: OrchestrationV2TurnItem): ThreadFeedActivity["icon"] {
  if (item.type === "notification") {
    const source = item.source;
    switch (source.kind) {
      case "subagent":
      case "delegated_task":
        return "hammer";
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
      return item.requestKind === "permission" ? "lock" : "message";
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
  resolve: M,
): T3McpToolPresentation | null {
  if (item.type !== "dynamic_tool") {
    return null;
  }
  return (
    resolveT3McpToolPresentation(item.toolName, item.input, resolve) ??
    resolveT3McpToolPresentation(item.title, item.input, resolve)
  );
}

function itemSummary(
  item: OrchestrationV2TurnItem,
  toolPresentation: T3McpToolPresentation | null,
  resolve: M,
): string {
  if (item.type === "notification") return item.summary;
  if (item.type === "system_notice") {
    return formatSystemNoticeDisplayText(item.message, item.mcpSignIn);
  }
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

function itemPreview(item: OrchestrationV2TurnItem, resolve: M): string | null {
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
      return formatSystemNoticeDisplayText(item.message, item.mcpSignIn) || null;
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
  resolve: M,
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
  resolve: M = mFallback,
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
  readonly resolve?: M;
  readonly fetchTurnItem: WorkRowTurnItemFetcher;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}): Promise<string | null> {
  const resolve = input.resolve ?? mFallback;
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
  // oxlint-disable-next-line effecttsgo/global-timers -- Plain promise timeout for UI clipboard fetch, outside an Effect runtime.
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
      readonly resolve?: M;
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

    const resolve = input.resolve ?? mFallback;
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
  resolve: M,
): ThreadFeedActivity {
  const item = row.item;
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
      (readPaths
        ? readPaths.length > 0 || turnItemNeedsDetailFetch(item)
        : turnItemHasDetail(item) || workEntry.questionAnswer !== undefined),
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

function singleToolCallLabel(activity: ThreadFeedActivity, expanded: boolean, resolve: M): string {
  if (activity.workEntry.itemType === "reasoning")
    return expanded
      ? resolve(msg("Thought"))
      : compactWorkEntryText(activity.workEntry.detail ?? "") || resolve(msg("Thought"));
  const presentation = resolveWorkEntryToolPresentation(activity.workEntry, "completed", resolve);
  if (presentation) return presentation.displayName;
  const command = activity.workEntry.command?.trim();
  return command ? truncate(command, WORK_LOG_LABEL_MAX_LENGTH) : activity.summary;
}

function isEmptyMessage(entry: RawThreadFeedEntry): boolean {
  return (
    entry.type === "message" &&
    entry.message.text.trim().length === 0 &&
    entry.message.attachments.length === 0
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
      entry.activity.projectedItem.item.type === "compaction" ||
      entry.activity.projectedItem.item.type === "notification" ||
      entry.activity.projectedItem.item.type === "system_notice";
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

// Work cut short by Stop or a restart ends when it stopped, not when it started.
function feedEntryEnd(entry: ThreadFeedEntry): string {
  if (entry.type === "message") return entry.message.updatedAt;
  if (entry.type !== "activity-group") return entry.createdAt;
  return entry.activities.reduce((end, { createdAt, projectedItem: { item } }) => {
    const activityEnd =
      item.type !== "subagent" &&
      item.completedAt &&
      (item.status === "interrupted" || item.status === "cancelled")
        ? DateTime.formatIso(item.completedAt)
        : createdAt;
    return maxIsoTimestamp(end, activityEnd) ?? end;
  }, entry.createdAt);
}

function unsettledRunId(latestRun: ThreadFeedLatestRun | null): RunId | null {
  return threadFeedRunIsUnsettled(latestRun) ? latestRun.runId : null;
}

export function threadFeedRunIsUnsettled(
  run: ThreadFeedLatestRun | null,
): run is ThreadFeedLatestRun {
  if (run === null || run.status === "queued") return false;
  return (
    run.completedAt === null ||
    run.status === "preparing" ||
    run.status === "starting" ||
    run.status === "running" ||
    run.status === "waiting"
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

interface ThreadFeedRunFold {
  readonly deferredWorkItemIds?: ReadonlyArray<string>;
  readonly runId: RunId;
  readonly createdAt: string;
  readonly hiddenEntryIds: ReadonlySet<string>;
  readonly historyEndOrdinal: number | undefined;
  readonly label: string;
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
  latestRun: ThreadFeedLatestRun | null = null,
): RunId | null {
  let runlessKey: RunId | null = null;
  const lastSteerIdByRunId = new Map<RunId, string>();
  const { wakeTargetByRunId } = groupFeedEntriesByRun(feed, separateSubagentWakeRunIds(latestRun));
  // A wake that kept its own fold (still live, or a latest run that failed) opens that fold.
  const foldKey = (runId: RunId) =>
    presented.some((row) => row.type === "run-fold" && row.runId === runId)
      ? runId
      : (wakeTargetByRunId.get(runId) ?? runId);
  for (const entry of feed) {
    if (entry.type === "message" && entry.message.role === "user") {
      if (entry.id === entryId) return null;
      if (isSteerMessage(entry.message) && entry.message.runId != null) {
        lastSteerIdByRunId.set(foldKey(entry.message.runId), entry.id);
      }
      runlessKey = entry.message.runId == null ? RunId.make(`runless:${entry.id}`) : null;
    } else if (threadFeedEntryMatchesSource(entry, entryId)) {
      const ownRunId = feedEntryFoldRunId(entry, runlessKey);
      const runId = ownRunId === null ? null : foldKey(ownRunId);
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

/** Wakes that keep their own fold: the run still answering, and a latest run that did not complete. */
function separateSubagentWakeRunIds(latestRun: ThreadFeedLatestRun | null): ReadonlySet<RunId> {
  return latestRun === null || latestRun.status === "completed"
    ? new Set()
    : new Set([latestRun.runId]);
}

/**
 * Groups each run's output under the run it folds with. Also returns the last prompt's runless key
 * and the settled subagent wakes that fold with the response above them.
 */
function groupFeedEntriesByRun(
  feed: ReadonlyArray<ThreadFeedEntry>,
  separateWakeRunIds: ReadonlySet<RunId> = new Set(),
): {
  groupsByRunId: Map<RunId, FeedRunGroup>;
  runlessKey: RunId | null;
  wakeTargetByRunId: ReadonlyMap<RunId, RunId>;
  wakeEntryIds: ReadonlySet<string>;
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
  const wakeTargetByRunId = new Map<RunId, RunId>();
  const wakeEntryIds = new Set<string>();
  const wakes = createSubagentWakeMatcher();
  let previousKey: RunId | null = null;
  for (const [index, entry] of feed.entries()) {
    if (entry.type === "message" && entry.message.role === "user") {
      const steerGroup =
        isSteerMessage(entry.message) && entry.message.runId != null
          ? groupsByRunId.get(wakeTargetByRunId.get(entry.message.runId) ?? entry.message.runId)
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
      if (!isSteerMessage(entry.message)) previousKey = responseKey;
      continue;
    }
    const ownRunId = feedEntryFoldRunId(entry, runlessKey);
    if (!ownRunId) continue;
    if (
      previousKey !== null &&
      previousKey !== ownRunId &&
      !separateWakeRunIds.has(ownRunId) &&
      entry.type === "activity-group" &&
      wakes.matches(entry.activities[0]?.projectedItem.item, previousKey)
    ) {
      wakeTargetByRunId.set(ownRunId, previousKey);
      wakeEntryIds.add(entry.id);
    }
    // Resumed subagents keep their original turn position and fold, leaving later run folds under their own prompts.
    const resolvedRunId =
      responseKey !== null && (promptIndexByRunId.get(ownRunId) ?? -1) > index
        ? responseKey
        : ownRunId;
    const runId = wakeTargetByRunId.get(resolvedRunId) ?? resolvedRunId;
    if (
      entry.type === "activity-group" &&
      entry.activities[0]?.projectedItem.item.type === "subagent"
    ) {
      for (const activity of entry.activities) wakes.record(activity.projectedItem.item, runId);
    }
    previousKey = runId;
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
  return { groupsByRunId, runlessKey, wakeTargetByRunId, wakeEntryIds };
}

function feedRunGroupIsStreaming(group: FeedRunGroup): boolean {
  return group.entries.some((entry) => entry.type === "message" && entry.message.streaming);
}

/**
 * Replies the shared fold rules keep visible in settled runs. Pass the feed
 * before tool visibility filtering: hidden tools still count as work.
 */
function deriveFeedFoldRetainedAssistantIds(
  groupsByRunId: ReadonlyMap<RunId, FeedRunGroup>,
): ReadonlySet<string> {
  const retained = new Set<string>();
  for (const group of groupsByRunId.values()) {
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

function isTerminalFeedMessage(entry: ThreadFeedEntry): boolean {
  return (
    entry.type === "message" &&
    !(
      entry.message.projectedItem?.item.type === "assistant_message" &&
      entry.message.projectedItem.item.delivery === "async"
    )
  );
}

function deriveThreadFeedRunFolds(
  feed: ReadonlyArray<ThreadFeedEntry>,
  latestRun: ThreadFeedLatestRun | null,
  runlessWorkActive: boolean,
  resolve: M,
  retainedAnswerIds: ReadonlySet<string>,
): ReadonlyMap<string, ThreadFeedRunFold> {
  const { groupsByRunId, runlessKey, wakeEntryIds } = groupFeedEntriesByRun(
    feed,
    separateSubagentWakeRunIds(latestRun),
  );
  const activeRunId = unsettledRunId(latestRun);
  const foldsByAnchorId = new Map<string, ThreadFeedRunFold>();
  for (const [runId, group] of groupsByRunId) {
    const hasItem = (matches: (item: OrchestrationV2TurnItem) => boolean) =>
      group.entries.some(
        (entry) =>
          entry.type === "activity-group" &&
          entry.activities.some((activity) => matches(activity.projectedItem.item)),
      );
    const stopped =
      hasItem((item) => item.type === "run_interrupt_result") ||
      hasItem(
        (item) =>
          item.type === "compaction" &&
          (item.status === "cancelled" || item.status === "interrupted"),
      );
    if (
      runId === activeRunId ||
      (runlessWorkActive && runId === runlessKey) ||
      // A stopped run stays itemized only until a newer run starts.
      (stopped && (latestRun === null || latestRun.runId === runId)) ||
      feedRunGroupIsStreaming(group)
    ) {
      continue;
    }
    const terminalEntryIndex = group.entries.findLastIndex(isTerminalFeedMessage);
    const terminalEntry =
      terminalEntryIndex >= 0 ? (group.entries[terminalEntryIndex] ?? null) : null;
    const effectiveTerminalEntryIndex =
      terminalEntry !== null ? terminalEntryIndex : group.entries.length;
    // Folded dividers lose their place in the turn, so only the latest stays visible.
    const visibleCompactionId = group.entries.findLast(
      (entry) => entry.type === "activity-group" && isContextCompactionActivityGroup(entry),
    )?.id;
    const hiddenEntryIds = new Set(
      group.entries
        .filter((entry, index) => {
          if (entry === terminalEntry) return false;
          const isCompaction =
            entry.type === "activity-group" && isContextCompactionActivityGroup(entry);
          const isFoldableTrailingActivity =
            entry.type === "activity-group" &&
            entry.activities.every(
              (activity) =>
                activity.projectedItem.item.type !== "subagent" &&
                workEntryIsFoldableTrailingActivity(activity.workEntry),
            );
          if (!isCompaction && index > effectiveTerminalEntryIndex && !isFoldableTrailingActivity) {
            return false;
          }
          return (
            !(entry.type === "message" && retainedAnswerIds.has(entry.message.id)) &&
            entry.id !== visibleCompactionId &&
            (!staysOutOfFold(entry) || wakeEntryIds.has(entry.id))
          );
        })
        .map((entry) => entry.id),
    );
    const firstEntry = group.entries[0];
    const lastEntry = group.entries.at(-1);
    if (!firstEntry || !lastEntry) continue;
    const hidesNonCompactionWork = (entries: ReadonlyArray<ThreadFeedEntry>) =>
      entries.some(
        (entry) =>
          hiddenEntryIds.has(entry.id) &&
          !(entry.type === "activity-group" && isContextCompactionActivityGroup(entry)),
      );
    if (!hidesNonCompactionWork(group.entries)) continue;
    const latestRunMatches = latestRun?.runId === runId;
    const lastEntryEnd = feedEntryEnd(lastEntry);
    const elapsedMs =
      latestRunMatches && latestRun.startedAt && latestRun.completedAt
        ? computeElapsedMs(latestRun.startedAt, latestRun.completedAt)
        : computeElapsedMs(
            group.startBoundary ?? firstEntry.createdAt,
            maxIsoTimestamp(
              terminalEntry?.type === "message" ? terminalEntry.message.updatedAt : null,
              lastEntryEnd,
            ) ?? lastEntryEnd,
          );
    const duration = elapsedMs === null ? null : formatDuration(elapsedMs, resolve);
    const interrupted =
      stopped ||
      (latestRunMatches &&
        (latestRun.status === "interrupted" || latestRun.status === "cancelled"));
    const label = interrupted
      ? duration
        ? resolve(msg`You stopped after ${{ duration }}`)
        : resolve(msg("You stopped this response"))
      : duration
        ? resolve(msg`Worked for ${{ duration }}`)
        : resolve(msg("Worked"));
    // The top row keeps the whole turn's time. Work after a steer folds under
    // its own row below that steer, keyed apart so each segment opens alone.
    const segments = [
      {
        runId,
        entries: group.entries.slice(0, group.steerSegments[0]?.startIndex),
        label,
      },
      ...group.steerSegments.map(({ startIndex, steer }, index) => {
        const entries = group.entries.slice(startIndex, group.steerSegments[index + 1]?.startIndex);
        const segmentMs = computeElapsedMs(
          steer.createdAt,
          entries.map(feedEntryEnd).reduce<string | null>(maxIsoTimestamp, null) ?? steer.createdAt,
        );
        return {
          runId: steerFoldRunId(runId, steer.id),
          entries,
          label:
            segmentMs !== null
              ? resolve(msg`Continued for ${{ duration: formatDuration(segmentMs, resolve) }}`)
              : resolve(msg("Continued")),
        };
      }),
    ];
    for (const segment of segments) {
      const firstHiddenEntry = segment.entries.find((entry) => hiddenEntryIds.has(entry.id));
      if (!firstHiddenEntry || !hidesNonCompactionWork(segment.entries)) continue;
      const lastHiddenEntry = segment.entries.findLast((entry) => hiddenEntryIds.has(entry.id));
      const deferredWorkItemIds = segment.entries.flatMap((entry) =>
        entry.type === "activity-group"
          ? entry.activities.flatMap((activity) =>
              activity.projectedItem.item.deferredWork
                ? [String(activity.projectedItem.sourceItemId)]
                : [],
            )
          : [],
      );
      foldsByAnchorId.set(firstHiddenEntry.id, {
        ...(deferredWorkItemIds.length > 0 ? { deferredWorkItemIds } : {}),
        runId: segment.runId,
        createdAt: firstHiddenEntry.createdAt,
        historyEndOrdinal: lastHiddenEntry && feedEntryHistoryEndOrdinal(lastHiddenEntry),
        hiddenEntryIds: new Set(
          segment.entries.flatMap((entry) => (hiddenEntryIds.has(entry.id) ? [entry.id] : [])),
        ),
        label: segment.label,
      });
    }
  }
  const covered = new Set(
    [...foldsByAnchorId.values()].flatMap((fold) => [...fold.hiddenEntryIds]),
  );
  for (const entry of feed) {
    if (entry.type !== "activity-group" || covered.has(entry.id)) continue;
    const deferredWorkItemIds = entry.activities.flatMap((activity) =>
      activity.projectedItem.item.deferredWork ? [String(activity.projectedItem.sourceItemId)] : [],
    );
    if (deferredWorkItemIds.length === 0) continue;
    foldsByAnchorId.set(entry.id, {
      runId: RunId.make(`deferred-work:${entry.id}`),
      createdAt: entry.createdAt,
      historyEndOrdinal: feedEntryHistoryEndOrdinal(entry),
      hiddenEntryIds: new Set([entry.id]),
      label: resolve(msg("Earlier work")),
      deferredWorkItemIds,
    });
  }
  return foldsByAnchorId;
}

const supersededReasoningGroups = new WeakMap<ThreadFeedActivityGroup, ThreadFeedActivityGroup>();
const trailingReasoningGroups = new WeakMap<ThreadFeedActivityGroup, ThreadFeedActivityGroup>();

function settleSupersededReasoning(
  entry: Exclude<
    ThreadFeedEntry,
    { readonly type: "run-fold" | "work-toggle" | "thinking" | "viewed-images" }
  >,
  tail: boolean,
) {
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

/** Rows a fold leaves in view; the live fold skips them too, so settling keeps its place. */
function staysOutOfFold(entry: ThreadFeedEntry): boolean {
  return (
    entry.type === "html-render" ||
    entry.type === "sent-message" ||
    entry.type === "mcp-app" ||
    (entry.type === "activity-group" &&
      entry.activities.some(
        (activity) =>
          activity.prominent ||
          activity.workEntry.questionAnswer !== undefined ||
          activity.projectedItem.item.type === "notification" ||
          // A child still working outlives its settled launching run;
          // its group stays visible while any member is live.
          isLiveSubagentTurnItem(activity.projectedItem.item),
      ))
  );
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
    activity.workEntry.questionAnswer !== undefined ||
    item.type === "compaction" ||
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
      : !workEntryHiddenByToolCallVisibility(activity.workEntry, visibility) ||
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

const trailingActivityGroups = new WeakMap<
  ThreadFeedActivityGroup,
  ReadonlyArray<ThreadFeedActivityGroup>
>();

function splitTrailingActivityGroup(entry: ThreadFeedActivityGroup) {
  const cached = trailingActivityGroups.get(entry);
  if (cached) return cached;
  const groups: ThreadFeedActivity[][] = [];
  for (const activity of entry.activities) {
    const group = groups.at(-1);
    if (
      group &&
      workEntryIsFoldableTrailingActivity(group[0]!.workEntry) &&
      workEntryIsFoldableTrailingActivity(activity.workEntry)
    ) {
      group.push(activity);
    } else {
      groups.push([activity]);
    }
  }
  const split =
    groups.length === 1
      ? [entry]
      : groups.map((activities) => ({
          ...entry,
          id: activities[0]!.id,
          createdAt: activities[0]!.createdAt,
          activities,
        }));
  trailingActivityGroups.set(entry, split);
  return split;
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
    const texts =
      entry.type === "message"
        ? entry.message.role === "assistant"
          ? [entry.message.text]
          : []
        : entry.type === "activity-group"
          ? entry.activities
              .filter((activity) => activity.workEntry.itemType === "reasoning")
              .map((activity) => activity.workEntry.detail ?? "")
          : [];
    for (let textIndex = texts.length - 1; textIndex >= 0; textIndex -= 1) {
      const line = compactWorkEntryText(liveThoughtLine(texts[textIndex]!));
      if (line !== "") return line;
    }
  }
  return null;
}

const deduplicatedFeedSystemNotices = new WeakMap<
  ThreadFeedActivityGroup,
  {
    readonly count: number;
    readonly latest: ThreadFeedActivityGroup;
    readonly group: ThreadFeedActivityGroup;
  }
>();

function feedSystemNoticeDedupeKey(entry: ThreadFeedEntry): string | null {
  if (entry.type !== "activity-group" || entry.activities.length !== 1) return null;
  const activity = entry.activities[0]!;
  const item = activity.projectedItem.item;
  if (item.type !== "system_notice") return null;
  const level = item.level ?? "warning";
  const mcpSignIn =
    item.mcpSignIn !== undefined
      ? `${item.mcpSignIn.server}:${item.mcpSignIn.requested === true ? "req" : "opt"}`
      : "";
  return `${activity.runId ?? ""}\0${activity.attemptId ?? ""}\0${level}\0${mcpSignIn}\0${activity.summary.trim()}`;
}

type PresentableFeedEntry = Exclude<
  ThreadFeedEntry,
  { readonly type: "run-fold" | "work-toggle" | "thinking" | "viewed-images" }
>;

function deduplicateFeedSystemNotices(
  entries: ReadonlyArray<PresentableFeedEntry>,
  indices: ReadonlyArray<number>,
): {
  readonly entries: ReadonlyArray<PresentableFeedEntry>;
  readonly indices: ReadonlyArray<number>;
} {
  const indexByRunKey = new Map<string, number>();
  const groups: Array<{
    readonly first: ThreadFeedActivityGroup;
    latest: ThreadFeedActivityGroup;
    count: number;
    readonly outIndex: number;
  }> = [];
  const outEntries: PresentableFeedEntry[] = [];
  const outIndices: number[] = [];
  let lastRunlessKey: string | null = null;
  let lastRunlessGroup: (typeof groups)[number] | null = null;
  let collapsedAny = false;

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const sourceIndex = indices[i]!;
    const key = feedSystemNoticeDedupeKey(entry);
    if (key === null || entry.type !== "activity-group") {
      lastRunlessKey = null;
      lastRunlessGroup = null;
      outEntries.push(entry);
      outIndices.push(sourceIndex);
      continue;
    }
    if (entry.runId !== null) {
      lastRunlessKey = null;
      lastRunlessGroup = null;
      const existingGroupIndex = indexByRunKey.get(key);
      if (existingGroupIndex !== undefined) {
        const group = groups[existingGroupIndex]!;
        group.count += 1;
        group.latest = entry;
        collapsedAny = true;
        continue;
      }
      indexByRunKey.set(key, groups.length);
      groups.push({ first: entry, latest: entry, count: 1, outIndex: outEntries.length });
      outEntries.push(entry);
      outIndices.push(sourceIndex);
      continue;
    }
    if (lastRunlessKey === key && lastRunlessGroup !== null) {
      lastRunlessGroup.count += 1;
      lastRunlessGroup.latest = entry;
      collapsedAny = true;
      continue;
    }
    const nextGroup = { first: entry, latest: entry, count: 1, outIndex: outEntries.length };
    groups.push(nextGroup);
    lastRunlessKey = key;
    lastRunlessGroup = nextGroup;
    outEntries.push(entry);
    outIndices.push(sourceIndex);
  }

  if (!collapsedAny) return { entries, indices };

  for (const group of groups) {
    if (group.count <= 1) continue;
    const cached = deduplicatedFeedSystemNotices.get(group.first);
    if (cached && cached.count === group.count && cached.latest === group.latest) {
      outEntries[group.outIndex] = cached.group;
      continue;
    }
    const firstActivity = group.first.activities[0]!;
    const latestActivity = group.latest.activities[0]!;
    const merged: ThreadFeedActivityGroup = {
      ...group.first,
      activities: [
        {
          ...firstActivity,
          repeatCount: group.count,
          projectedItem: latestActivity.projectedItem,
          workEntry: {
            ...firstActivity.workEntry,
            ...(latestActivity.workEntry.structuredPayload !== undefined
              ? { structuredPayload: latestActivity.workEntry.structuredPayload }
              : {}),
          },
        },
      ],
    };
    deduplicatedFeedSystemNotices.set(group.first, {
      count: group.count,
      latest: group.latest,
      group: merged,
    });
    outEntries[group.outIndex] = merged;
  }
  return { entries: outEntries, indices: outIndices };
}

function withoutDuplicateFailureFeedReplies(
  entries: ReadonlyArray<PresentableFeedEntry>,
  indices: ReadonlyArray<number>,
): {
  readonly entries: ReadonlyArray<PresentableFeedEntry>;
  readonly indices: ReadonlyArray<number>;
} {
  const failuresByRunId = new Map<RunId, string[]>();
  const failuresByRunlessTurn = new Map<number, string[]>();
  let runlessTurn = 0;
  let hasFailures = false;
  for (const entry of entries) {
    if (startsResponse(entry)) {
      runlessTurn += 1;
      continue;
    }
    if (entry.type !== "activity-group") continue;
    for (const activity of entry.activities) {
      const item = activity.projectedItem.item;
      if (item.type !== "error" || item.status !== "failed" || item.parentItemId !== null) continue;
      hasFailures = true;
      if (item.runId !== null) {
        const list = failuresByRunId.get(item.runId) ?? [];
        list.push(item.failure.message);
        failuresByRunId.set(item.runId, list);
      } else {
        const list = failuresByRunlessTurn.get(runlessTurn) ?? [];
        list.push(item.failure.message);
        failuresByRunlessTurn.set(runlessTurn, list);
      }
    }
  }
  if (!hasFailures) return { entries, indices };
  const outEntries: PresentableFeedEntry[] = [];
  const outIndices: number[] = [];
  let droppedAny = false;
  runlessTurn = 0;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (startsResponse(entry)) {
      runlessTurn += 1;
    } else if (
      entry.type === "message" &&
      entry.message.role === "assistant" &&
      !entry.message.streaming &&
      entry.message.attachments.length === 0
    ) {
      const failures =
        entry.message.runId !== null
          ? failuresByRunId.get(entry.message.runId)
          : failuresByRunlessTurn.get(runlessTurn);
      if (
        failures?.some((failureMessage) =>
          isDuplicateFailureMessage(failureMessage, entry.message.text),
        )
      ) {
        droppedAny = true;
        continue;
      }
    }
    outEntries.push(entry);
    outIndices.push(indices[index]!);
  }
  return droppedAny ? { entries: outEntries, indices: outIndices } : { entries, indices };
}

export interface ThreadFeedDisplay {
  readonly toolCallVisibility: ToolCallVisibility;
  readonly revealedMessageId: MessageId | null;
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
  resolve: M = mFallback,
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

  const retainedFeed: Array<
    Exclude<
      ThreadFeedEntry,
      { readonly type: "run-fold" | "work-toggle" | "thinking" | "viewed-images" }
    >
  > = [];
  const retainedFeedIndices: number[] = [];
  const { toolCallVisibility, revealedMessageId } = display;
  const windowsHost = display.windowsHost ?? false;
  const isWorking = activeWorkStartedAt !== null && latestRun?.status !== "preparing";
  const activeRunId = unsettledRunId(latestRun);
  const failedRunIds = failedFeedRunIds(feed, latestRun);
  const zen = toolCallVisibility === "zen";
  const answering = isWorking && latestRun?.turnEnded !== true;
  const { groupsByRunId, runlessKey } = groupFeedEntriesByRun(
    start === 0 ? feed : feed.slice(start),
    separateSubagentWakeRunIds(latestRun),
  );
  const foldRetainedAssistantIds = deriveFeedFoldRetainedAssistantIds(groupsByRunId);
  const zenAnswerIds = zen
    ? zenAnswerMessageIds(
        feed,
        start,
        answering,
        answering ? activeRunId : null,
        foldRetainedAssistantIds,
      )
    : null;
  const trailingActivityGroupIds = new Set<string>();
  for (const [runId, group] of groupsByRunId) {
    if (
      runId === activeRunId ||
      (isWorking && runlessWorkActive && runId === runlessKey) ||
      feedRunGroupIsStreaming(group)
    )
      continue;
    const terminalIndex = group.entries.findLastIndex(isTerminalFeedMessage);
    if (terminalIndex < 0) continue;
    for (let index = terminalIndex + 1; index < group.entries.length; index += 1) {
      const entry = group.entries[index]!;
      if (
        entry.type === "activity-group" &&
        entry.activities[0]?.projectedItem.item.type !== "subagent"
      ) {
        trailingActivityGroupIds.add(entry.id);
      }
    }
  }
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
  const expandedFeed: typeof retainedFeed = [];
  const expandedFeedIndices: number[] = [];
  for (let index = 0; index < retainedFeed.length; index += 1) {
    const entry = settleSupersededReasoning(
      retainedFeed[index]!,
      index === retainedFeed.length - 1,
    );
    const feedIndex = retainedFeedIndices[index]!;
    if (entry.type === "activity-group" && trailingActivityGroupIds.has(entry.id)) {
      for (const group of splitTrailingActivityGroup(entry)) {
        expandedFeed.push(group);
        expandedFeedIndices.push(feedIndex);
      }
    } else {
      expandedFeed.push(entry);
      expandedFeedIndices.push(feedIndex);
    }
  }
  const dedupedNotices = deduplicateFeedSystemNotices(expandedFeed, expandedFeedIndices);
  const { entries: sourceFeed, indices: sourceFeedIndices } = withoutDuplicateFailureFeedReplies(
    dedupedNotices.entries,
    dedupedNotices.indices,
  );
  const activeTailGroup = sourceFeed.at(-1);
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
  const foldsByAnchorId = zen
    ? new Map<string, ThreadFeedRunFold>()
    : deriveThreadFeedRunFolds(
        sourceFeed,
        latestRun,
        isWorking && runlessWorkActive,
        resolve,
        new Set([...finalAnswerIds(sourceFeed), ...foldRetainedAssistantIds]),
      );
  const collapsedEntryIds = new Set<string>();
  for (const fold of foldsByAnchorId.values()) {
    if (!expandedRunIds.has(fold.runId)) {
      for (const entryId of fold.hiddenEntryIds) collapsedEntryIds.add(entryId);
    }
  }
  // The working run's fold row shows its live timer where "Worked for" lands once it settles.
  // Zen never folds, so it keeps only the Thinking row.
  // Runless work folds under its prompt's key once it settles, so the live row takes that key.
  const runlessPrompt =
    activeRunId === null && runlessWorkActive
      ? sourceFeed.findLast((entry) => isUserMessageEntry(entry) && feedEntryRunId(entry) === null)
      : undefined;
  const liveRunId =
    activeRunId ?? (runlessPrompt ? RunId.make(`runless:${runlessPrompt.id}`) : null);
  const hasLiveFold =
    !zen &&
    isWorking &&
    activeWorkStartedAt !== null &&
    liveRunId !== null &&
    !compactionCommandRunIds.has(liveRunId);
  const liveWarnings: ThreadFeedWorkingWarning[] = [];
  const liveWarningEntryIds = new Set<string>();
  if (hasLiveFold) {
    let seenLivePrompt =
      activeRunId !== null &&
      !sourceFeed.some(
        (entry) => isUserMessageEntry(entry) && feedEntryRunId(entry) === activeRunId,
      );
    for (const entry of sourceFeed) {
      if (feedEntryRunId(entry) !== activeRunId) continue;
      if (isUserMessageEntry(entry)) {
        seenLivePrompt = activeRunId !== null || entry === runlessPrompt;
        continue;
      }
      if (!seenLivePrompt) continue;
      const entryWarnings = feedEntryWorkingWarnings(entry);
      if (entryWarnings.length > 0) {
        liveWarnings.push(...entryWarnings);
        liveWarningEntryIds.add(entry.id);
      }
    }
  }
  const liveFold = hasLiveFold
    ? liveRunFoldRow(liveRunId, activeWorkStartedAt, liveWarnings, resolve)
    : null;
  let liveFoldPlaced = false;
  // Earlier turns can hold the run's own items (a subagent it continued), so wait for its prompt.
  let liveFoldReady =
    liveFold !== null &&
    activeRunId !== null &&
    !sourceFeed.some((entry) => isUserMessageEntry(entry) && feedEntryRunId(entry) === activeRunId);
  const latestRunStopped =
    latestRun !== null && (latestRun.status === "interrupted" || latestRun.status === "cancelled");
  for (let sourceIndex = 0; sourceIndex < sourceFeed.length; sourceIndex += 1) {
    const entry = sourceFeed[sourceIndex]!;
    const feedIndex = sourceFeedIndices[sourceIndex]!;
    if (liveFold !== null && !liveFoldPlaced && feedEntryRunId(entry) === activeRunId) {
      if (isUserMessageEntry(entry)) {
        liveFoldReady = activeRunId !== null || entry === runlessPrompt;
      } else if (
        liveFoldReady &&
        !staysOutOfFold(entry) &&
        !(entry.type === "activity-group" && isContextCompactionActivityGroup(entry))
      ) {
        result.push(liveFold);
        liveFoldPlaced = true;
      }
    }
    if (isUserMessageEntry(entry)) {
      restarts.push({ entry: feedIndex, rowsLength: result.length });
    }
    const isActiveTailGroup =
      isWorking &&
      (activeRunId !== null || runlessWorkActive) &&
      entry.type === "activity-group" &&
      activeTailGroup?.type === "activity-group" &&
      activeTailGroup.id === entry.id &&
      entry.runId === activeRunId;
    const fold = foldsByAnchorId.get(entry.id);
    if (fold) {
      const expanded = expandedRunIds.has(fold.runId);
      const historyEndOrdinal = expanded
        ? feedEntryHistoryEndOrdinal(entry)
        : fold.historyEndOrdinal;
      let row = runFoldRowsCache.get(entry);
      if (
        !row ||
        row.runId !== fold.runId ||
        row.createdAt !== fold.createdAt ||
        row.historyEndOrdinal !== historyEndOrdinal ||
        row.label !== fold.label ||
        row.expanded !== expanded ||
        row.deferredWorkItemIds?.join("|") !== fold.deferredWorkItemIds?.join("|")
      ) {
        row = {
          type: "run-fold",
          id: `run-fold:${fold.runId}`,
          ...(fold.deferredWorkItemIds ? { deferredWorkItemIds: fold.deferredWorkItemIds } : {}),
          createdAt: fold.createdAt,
          historyEndOrdinal,
          runId: fold.runId,
          label: fold.label,
          expanded,
        };
        runFoldRowsCache.set(entry, row);
      }
      result.push(row);
    }
    if (
      liveWarningEntryIds.has(entry.id) ||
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
    if (!collapsedEntryIds.has(entry.id)) {
      let visibleEntry: typeof entry | null = entry;
      if (
        visibleEntry.type === "activity-group" &&
        toolCallVisibility !== "showAll" &&
        toolCallVisibility !== "zen"
      ) {
        const activities = visibleEntry.activities.filter(
          (activity) =>
            !workEntryHiddenByToolCallVisibility(activity.workEntry, toolCallVisibility),
        );
        visibleEntry =
          activities.length === 0
            ? null
            : activities.length === visibleEntry.activities.length
              ? visibleEntry
              : { ...visibleEntry, activities };
      }
      if (visibleEntry === null) continue;
      const presentedEntry =
        latestRunStopped &&
        visibleEntry.type === "message" &&
        visibleEntry.message.runId === latestRun.runId &&
        isCompactionCommandMessage(visibleEntry.message) &&
        !visibleEntry.message.compactionStopped
          ? { ...visibleEntry, message: { ...visibleEntry.message, compactionStopped: true } }
          : latestRunStopped &&
              visibleEntry.type === "activity-group" &&
              visibleEntry.runId === latestRun.runId &&
              isContextCompactionActivityGroup(visibleEntry) &&
              isOrchestrationV2WorkActive(visibleEntry.activities[0]!.projectedItem.item.status)
            ? {
                ...visibleEntry,
                activities: [
                  {
                    ...visibleEntry.activities[0]!,
                    summary: resolve(msg("Context compaction stopped")),
                    lifecycleStatus: "stopped" as const,
                  },
                ],
              }
            : visibleEntry;
      appendPresentedFeedEntry(
        result,
        presentedEntry,
        expandedWorkGroupIds,
        activeRunId,
        isWorking,
        isActiveTailGroup,
        visibleEntry.type === "activity-group" &&
          visibleEntry.runId !== null &&
          visibleEntry.runId !== activeRunId &&
          failedRunIds.has(visibleEntry.runId),
        windowsHost,
        resolve,
        locale,
      );
    }
  }
  if (liveFold !== null && !liveFoldPlaced) result.push(liveFold);
  const latestRow = result.at(-1);
  const replyIsStreaming =
    latestRow?.type === "message" &&
    latestRow.message.role === "assistant" &&
    latestRow.message.streaming;
  if (
    isWorking &&
    activeWorkStartedAt !== null &&
    latestRun?.turnEnded !== true &&
    !replyIsStreaming &&
    (activeRunId === null || !compactionCommandRunIds.has(activeRunId)) &&
    !result.some(
      (row) =>
        row.id === LIVE_ACTIVITY_ROW_ID ||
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

function isNonActionableSystemWarningItem(item: OrchestrationV2TurnItem): boolean {
  return item.type === "system_notice" && item.mcpSignIn === undefined && item.level !== "info";
}

function feedEntryWorkingWarnings(
  entry: PresentableFeedEntry,
): ReadonlyArray<ThreadFeedWorkingWarning> {
  if (entry.type !== "activity-group" || entry.activities.length === 0) return [];
  if (
    !entry.activities.every((activity) =>
      isNonActionableSystemWarningItem(activity.projectedItem.item),
    )
  ) {
    return [];
  }
  return entry.activities.map((activity) => {
    const item = activity.projectedItem.item;
    const message = formatSystemNoticeDisplayText(
      item.type === "system_notice" ? item.message : activity.summary,
      undefined,
    );
    const rawTitle = item.type === "system_notice" ? item.title?.trim() : null;
    const title = rawTitle && rawTitle !== message.trim() ? rawTitle : null;
    return {
      id: activity.id,
      title,
      message,
      ...(activity.repeatCount !== undefined && activity.repeatCount > 1
        ? { repeatCount: activity.repeatCount }
        : {}),
    };
  });
}

function sameWorkingWarnings(
  left: ReadonlyArray<ThreadFeedWorkingWarning> | undefined,
  right: ReadonlyArray<ThreadFeedWorkingWarning>,
): boolean {
  const previous = left ?? [];
  return (
    previous.length === right.length &&
    previous.every(
      (warning, index) =>
        warning.id === right[index]!.id &&
        warning.title === right[index]!.title &&
        warning.message === right[index]!.message &&
        warning.repeatCount === right[index]!.repeatCount,
    )
  );
}

let cachedLiveRunFoldRow: Extract<ThreadFeedEntry, { readonly type: "run-fold" }> | null = null;

function liveRunFoldRow(
  runId: RunId,
  startedAt: string,
  warnings: ReadonlyArray<ThreadFeedWorkingWarning>,
  resolve: M,
) {
  const label = resolve(msg("Working"));
  if (
    cachedLiveRunFoldRow?.runId !== runId ||
    cachedLiveRunFoldRow.workingSince !== startedAt ||
    cachedLiveRunFoldRow.label !== label ||
    !sameWorkingWarnings(cachedLiveRunFoldRow.warnings, warnings)
  ) {
    cachedLiveRunFoldRow = {
      type: "run-fold",
      id: `run-fold:${runId}`,
      createdAt: startedAt,
      runId,
      label,
      expanded: false,
      workingSince: startedAt,
      ...(warnings.length > 0 ? { warnings } : {}),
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

function appendPresentedFeedEntry(
  result: ThreadFeedEntry[],
  entry: Exclude<
    ThreadFeedEntry,
    { readonly type: "run-fold" | "work-toggle" | "thinking" | "viewed-images" }
  >,
  expandedWorkGroupIds: ReadonlySet<string>,
  activeRunId: RunId | null,
  isWorking: boolean,
  activeTail: boolean,
  failedRun: boolean,
  windowsHost: boolean,
  resolve: M,
  locale: string | undefined,
): void {
  if (entry.type !== "activity-group") {
    result.push(entry);
    return;
  }
  const singleActivity = entry.activities.length === 1 ? entry.activities[0] : undefined;
  if (
    isContextCompactionActivityGroup(entry) ||
    isUserInputActivityGroup(entry) ||
    entry.activities[0]?.projectedItem.item.type === "subagent" ||
    (singleActivity !== undefined &&
      (singleActivity.prominent ||
        (singleActivity.projectedItem.item.type === "error" &&
          singleActivity.projectedItem.item.status === "failed") ||
        singleActivity.projectedItem.item.type === "notification"))
  ) {
    result.push(entry);
    return;
  }

  let cached = presentedActivityGroupsCache.get(entry);
  if (
    !cached ||
    cached.activeRunId !== activeRunId ||
    cached.isWorking !== isWorking ||
    cached.activeTail !== activeTail ||
    cached.failedRun !== failedRun ||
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
      activeRunId,
      isWorking,
      activeTail,
      failedRun,
      windowsHost,
      resolve,
      locale,
    );
    cached = { activeRunId, isWorking, activeTail, failedRun, windowsHost, locale, rows };
    presentedActivityGroupsCache.set(entry, cached);
  }
  for (const row of cached.rows) {
    result.push(row);
  }
}

function appendActivityGroupRows(
  result: ThreadFeedEntry[],
  entry: ThreadFeedActivityGroup,
  expandedWorkGroupIds: ReadonlySet<string>,
  activeRunId: RunId | null,
  isWorking: boolean,
  activeTail: boolean,
  failedRun: boolean,
  windowsHost: boolean,
  resolve: M,
  locale: string | undefined,
): void {
  const groupAnchorIdByActivityId = new Map<string, string>();
  let groupAnchorId: string | null = null;
  for (const activity of entry.activities) {
    const item = activity.projectedItem.item;
    if (activity.prominent || (item.type === "error" && item.status === "failed")) {
      groupAnchorId = null;
      continue;
    }
    groupAnchorId ??= activity.id;
    groupAnchorIdByActivityId.set(activity.id, groupAnchorId);
  }
  const activities = entry.activities.filter(
    (activity) =>
      threadFeedActivityIsVisible(activity) ||
      (activity.lifecycleStatus === "inProgress" &&
        (failedRun || (isWorking && activity.runId === activeRunId))),
  );
  if (activities.length === 0) {
    return;
  }

  let groupableRun: ThreadFeedActivity[] = [];
  const flushGroupableRun = (isTrailingRun: boolean) => {
    if (groupableRun.length === 0) return;
    const groupId = `work-group:${groupAnchorIdByActivityId.get(groupableRun[0]!.id) ?? groupableRun[0]!.id}`;
    appendToolGroupRows(
      result,
      entry,
      groupableRun,
      groupId,
      expandedWorkGroupIds,
      activeRunId,
      isWorking,
      activeTail && isTrailingRun,
      windowsHost,
      resolve,
      locale,
    );
    const images = workEntriesViewedImages(groupableRun.map((activity) => activity.workEntry));
    if (images.length > 0) {
      result.push({
        type: "viewed-images",
        id: `${groupId}:viewed-images`,
        createdAt: groupableRun[0]!.createdAt,
        runId: groupableRun[0]!.runId,
        images,
      });
    }
    groupableRun = [];
  };
  for (const activity of activities) {
    const item = activity.projectedItem.item;
    const severeProviderError = item.type === "error" && item.status === "failed";
    if (
      !activity.prominent &&
      !severeProviderError &&
      item.type !== "notification" &&
      item.type !== "system_notice"
    ) {
      groupableRun.push(activity);
      continue;
    }
    flushGroupableRun(false);
    result.push({
      type: "activity-group",
      id: activity.id,
      createdAt: activity.createdAt,
      runId: activity.runId,
      activities: [activity],
    });
  }
  flushGroupableRun(true);
}

function appendToolGroupRows(
  result: ThreadFeedEntry[],
  sourceGroup: Extract<ThreadFeedEntry, { readonly type: "activity-group" }>,
  activities: ReadonlyArray<ThreadFeedActivity>,
  groupId: string,
  expandedWorkGroupIds: ReadonlySet<string>,
  activeRunId: RunId | null,
  isWorking: boolean,
  activeTail: boolean,
  windowsHost: boolean,
  resolve: M,
  locale: string | undefined,
): void {
  const expanded = expandedWorkGroupIds.has(groupId);
  const latestActiveActivity = activities.findLast(
    (activity) =>
      isWorking && activity.lifecycleStatus === "inProgress" && activity.runId === activeRunId,
  );
  const active = latestActiveActivity !== undefined;
  const live = activeTail || active;
  const latestActivity = latestActiveActivity ?? activities.at(-1)!;
  const shimmer = activeTail && (active || latestActivity.status === "success");
  const singleActivity = activities.length === 1 ? latestActivity : null;
  const groupSummary = summarizeToolGroup(
    activities.map((activity) => activity.workEntry),
    resolve,
    locale,
  );
  const latestThought =
    live && !expanded
      ? activities.findLast(
          (activity) =>
            activity.workEntry.itemType === "reasoning" &&
            (activity.workEntry.detail?.trim() ?? "") !== "",
        )?.workEntry.detail
      : undefined;
  const thought = latestThought ? compactWorkEntryText(liveThoughtLine(latestThought)) : "";
  const summary = live
    ? (expanded || thought) && latestActivity.workEntry.itemType === "reasoning"
      ? latestActivity.lifecycleStatus === "inProgress"
        ? resolve(msg("Thinking"))
        : resolve(msg("Thought"))
      : liveToolActivitySummary(latestActivity, live, windowsHost, resolve)
    : singleActivity !== null &&
        singleActivity.toolLike &&
        toolGroupAction(singleActivity.workEntry) !== "edit"
      ? singleToolCallLabel(singleActivity, expanded, resolve)
      : singleActivity !== null && !singleActivity.toolLike
        ? singleActivity.workEntry.label
        : groupSummary.summary;
  const id = shimmer ? LIVE_ACTIVITY_ROW_ID : `${live ? "work-live" : "work-toggle"}:${groupId}`;
  // Lone calls replace the header and disclose directly; lone thoughts retain the header to show text on expansion.
  if (singleActivity !== null && singleActivity.workEntry.itemType !== "reasoning") {
    result.push({
      type: "activity-group",
      id,
      createdAt: singleActivity.createdAt,
      runId: singleActivity.runId,
      activities: [{ ...singleActivity, live: shimmer, groupStandIn: { groupId, label: summary } }],
      // No trailing margin lets Thinking or a growing group replace the row without shifting the feed.
      continuesWorkLog: true,
    });
    return;
  }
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
    id,
    historyEndOrdinal: activities.at(-1)?.projectedItem.item.ordinal,
    createdAt: sourceGroup.createdAt,
    runId: sourceGroup.runId,
    groupId,
    hiddenCount: activities.length,
    expanded,
    summary,
    summaryKind: toolGroupSummaryKind(
      (live ? [latestActivity] : activities).map((activity) => activity.workEntry),
    ),
    ...(groupToolSurface ? { toolSurface: groupToolSurface } : {}),
    ...(groupToolIcon ? { toolIcon: groupToolIcon } : {}),
    ...(primarySourceKey ? { toolSourceKey: primarySourceKey } : {}),
    ...(summaryToolIcon ? { summaryToolIcon } : {}),
    ...(thought ? { thought } : {}),
    hasFailure: (() => {
      const lastToolLike = activities.findLast((activity) => activity.toolLike);
      return (
        lastToolLike !== undefined && workEntryDisplayIndicatesToolFailure(lastToolLike.workEntry)
      );
    })(),
    live,
    shimmer,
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
      live:
        isWorking &&
        activity.id === latestActivity.id &&
        activity.lifecycleStatus === "inProgress" &&
        activity.runId === activeRunId,
    })),
  });
}

function liveToolActivitySummary(
  activity: ThreadFeedActivity,
  presentTense: boolean,
  windowsHost: boolean,
  resolve: M,
): string {
  const status = liveActivityToolStatus(activity.lifecycleStatus, presentTense);
  if (activity.workEntry.itemType === "reasoning") {
    return compactWorkEntryText(
      activity.workEntry.detail?.trim() ||
        (status === "inProgress" ? resolve(msg("Thinking")) : resolve(msg("Thought"))),
    );
  }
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
  readonly switchHandoffs: ReadonlyMap<OrchestrationV2ProjectedTurnItem, SwitchHandoffRow>;
  readonly delegatedChildrenByRun: ReadonlyMap<RunId, ReadonlySet<string>>;
  readonly stoppedCompactionRunIds: ReadonlySet<RunId>;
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

function isSwitchHandoffRow(row: OrchestrationV2ProjectedTurnItem): row is SwitchHandoffRow {
  return row.item.type === "handoff";
}

function attachFeedSwitchHandoffs(rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>) {
  const prompts = new Map<string, OrchestrationV2ProjectedTurnItem>();
  const handoffs = new Map<string, SwitchHandoffRow>();
  for (const row of rows) {
    const { item } = row;
    const runId = visibleSwitchRunId(item);
    if (runId === null) continue;
    const key = `${row.sourceThreadId}:${runId}`;
    if (isSwitchHandoffRow(row) && !handoffs.has(key)) {
      handoffs.set(key, row);
    } else if (
      item.type === "user_message" &&
      !isThreadMoveMessage({ id: item.messageId, linkedSender: item.linkedSender }) &&
      !prompts.has(key)
    ) {
      prompts.set(key, row);
    }
  }

  const byPrompt = new Map<OrchestrationV2ProjectedTurnItem, SwitchHandoffRow>();
  for (const [key, handoff] of handoffs) {
    const prompt = prompts.get(key);
    if (prompt === undefined) continue;
    byPrompt.set(prompt, handoff);
  }
  return byPrompt;
}

export function buildThreadFeed(
  visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  options?: {
    readonly anchoredMessages?: ReadonlyArray<LocalThreadMessage>;
    readonly attempts?: ReadonlyArray<OrchestrationV2RunAttempt>;
    readonly nodes?: ReadonlyArray<OrchestrationV2ExecutionNode>;
    readonly cache?: ThreadFeedCache;
    readonly resolve?: M;
    /** Keys the caches; text comes from `resolve`. */
    readonly locale?: string;
  },
): ReadonlyArray<ThreadFeedEntry> {
  const anchoredMessages = options?.anchoredMessages ?? [];
  const resolve = options?.resolve ?? mFallback;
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
  // A stopped compaction's own row already says it stopped, even if stopped before its provider emitted a compaction item.
  const compactPromptRunIds = new Set<RunId>();
  const interruptedRunIds = new Set<RunId>();
  const nonCompactionWorkRunIds = new Set<RunId>();
  for (const { item } of visibleTurnItems) {
    if (item.type === "user_input_request" && item.questionAnswer) {
      foldedAnswerRunIdByMessageId.set(`async-answer:${item.questionAnswer.requestId}`, item.runId);
    } else if (item.type === "subagent" && item.origin === "app_owned" && item.runId !== null) {
      const children = delegatedChildrenByRun.get(item.runId) ?? new Set<string>();
      children.add(item.subagentId);
      delegatedChildrenByRun.set(item.runId, children);
    }
    if (item.runId === null) continue;
    if (item.type === "user_message" && isCompactionCommandMessage({ role: "user", ...item })) {
      compactPromptRunIds.add(item.runId);
    } else if (item.type === "run_interrupt_result") {
      interruptedRunIds.add(item.runId);
    } else if (
      item.type !== "user_message" &&
      item.type !== "compaction" &&
      item.type !== "run_interrupt_request" &&
      item.type !== "todo_list" &&
      item.type !== "checkpoint" &&
      !turnItemIsWorkspacePreparation(item) &&
      !(
        item.type === "user_input_request" &&
        item.questionAnswer !== undefined &&
        claudeResumeCompactionAge(item.questionAnswer) !== null
      )
    ) {
      nonCompactionWorkRunIds.add(item.runId);
    }
  }
  const stoppedCompactionRunIds = new Set<RunId>();
  for (const { item } of visibleTurnItems) {
    if (item.runId === null) continue;
    if (compactPromptRunIds.has(item.runId) && interruptedRunIds.has(item.runId)) {
      stoppedCompactionRunIds.add(item.runId);
    } else if (
      item.type === "compaction" &&
      (item.status === "cancelled" ||
        item.status === "interrupted" ||
        (isOrchestrationV2WorkActive(item.status) && interruptedRunIds.has(item.runId)))
    ) {
      stoppedCompactionRunIds.add(item.runId);
    }
  }

  const switchHandoffs = attachFeedSwitchHandoffs(visibleTurnItems);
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
    mapsEqual(previous.switchHandoffs, switchHandoffs) &&
    setMapsEqual(previous.delegatedChildrenByRun, delegatedChildrenByRun) &&
    setsEqual(previous.stoppedCompactionRunIds, stoppedCompactionRunIds)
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
  for (let index = restart?.row ?? 0; index < visibleTurnItems.length; index += 1) {
    const row = visibleTurnItems[index]!;
    const item = row.item;
    if (turnItemIsWorkspacePreparation(item) && !item.deferredWork) continue;
    if (item.type === "todo_list" || item.type === "checkpoint" || item.type === "handoff")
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
    if (item.type === "user_message" && item.retryOfRunId !== undefined) continue;
    if (
      item.type === "run_interrupt_request" ||
      (item.type === "run_interrupt_result" &&
        item.runId !== null &&
        (compactPromptRunIds.has(item.runId) ||
          (stoppedCompactionRunIds.has(item.runId) && !nonCompactionWorkRunIds.has(item.runId))))
    ) {
      continue;
    }
    const attemptId = resolveAttemptId(item);
    const switchHandoff = switchHandoffs.get(row);
    const compactionStopped =
      item.runId !== null &&
      ((item.type === "user_message" &&
        compactPromptRunIds.has(item.runId) &&
        interruptedRunIds.has(item.runId)) ||
        (item.type === "compaction" &&
          isOrchestrationV2WorkActive(item.status) &&
          interruptedRunIds.has(item.runId)))
        ? true
        : undefined;
    const cached = projectedEntriesCache.get(row);
    if (
      cached?.attemptId === attemptId &&
      cached.locale === locale &&
      cached.switchHandoff === switchHandoff &&
      cached.compactionStopped === compactionStopped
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
        ...(switchHandoff ? { switchHandoff } : {}),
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
                ...(compactionStopped ? { compactionStopped: true } : {}),
              }
            : {}),
          visibility: row.visibility,
          sourceThreadId: row.sourceThreadId,
          createdAt,
          updatedAt,
          projectedItem: row,
        },
      };
      projectedEntriesCache.set(row, {
        attemptId,
        locale,
        entries: [entry],
        ...(switchHandoff ? { switchHandoff } : {}),
        ...(compactionStopped ? { compactionStopped } : {}),
      });
      entries.push(entry);
      entryRows.push(index);
      continue;
    }
    const baseActivity = toFeedActivity(row, attemptId, resolve);
    const activity = compactionStopped
      ? {
          ...baseActivity,
          summary: resolve(msg("Context compaction stopped")),
          lifecycleStatus: "stopped" as const,
        }
      : baseActivity;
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
      entries: rowEntries,
      ...(compactionStopped ? { compactionStopped } : {}),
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
            switchHandoffs,
            delegatedChildrenByRun,
            stoppedCompactionRunIds,
            feed,
            restarts,
          };
  }
  return feed;
}
