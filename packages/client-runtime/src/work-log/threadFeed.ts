import type { WorkflowAgentCounts } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import type { ThreadPendingApproval, ThreadPendingUserInput } from "../state/threadRequests.ts";
import { getProjectionArrayReplacementIndex } from "../state/orchestrationV2Projection.ts";
import type { CutOffRun, ThreadHistoryRow } from "../state/threadHistoryMerge.ts";
import { linkRequestTargetName } from "../linkRequest.ts";
import {
  selectRetainedTurnFoldAssistantIds,
  selectSupersededTurnFoldUpdateIds,
  turnItemFoldReplyEntry,
  wakeFoldTargets,
  type TurnFoldReplyEntry,
} from "../turnFoldReplies.ts";
import {
  turnItemIsWithdrawnReply,
  turnItemIsWorkspacePreparation,
} from "../state/turnItemPresentation.ts";
import { formatSubagentDisplayTitle, subagentGroupSummary } from "../state/subagentDisplay.ts";
import {
  isLiveSubagentTurnItem,
  changedWorkflowAgents,
  countLiveSubagentTurnItems,
  countSubagentTurnItems,
  createSubagentWakeMatcher,
  isMonitorWake,
  waitingOnSubagentsLabel,
} from "../state/subagentRuntime.ts";
import { extractToolActivityPresentation } from "./toolPresentation.ts";
import { getQuestionAnswerHistory, getQuestionTextPreview } from "./userInput.ts";
import {
  dynamicToolCallLines,
  toolCallLines,
  turnItemDetailRevision,
  turnItemHasDetail,
  turnItemNeedsDetailFetch,
  turnItemOutputText,
} from "./itemDetail.ts";
import { deriveUpdateSections } from "./updateSections.ts";
import { nodesKeepAttempts } from "./attemptNodes.ts";
import { commandDisplayText, commandProgramName, summarizeRunningCommand } from "./commandLabel.ts";
import {
  commandlessCommandLabel,
  workEntryCommandDescription,
  contextCompactionLabel,
  isCommandCompletion,
  providerErrorPresentation,
  codexReasoningHeading,
  liveThoughtLine,
  collapseWorkEntryWhitespace,
  workEntryDisplayIndicatesToolFailure,
  workEntryIsFoldableTrailingActivity,
  liveActivityToolStatus,
  toolGroupAction,
  workEntryFileAction,
  workEntryFileLabel,
  resolveWorkEntryToolPresentation,
  summarizeToolGroup,
  toolGroupSummaryKind,
  toolGroupSubjects,
  latestRunningWork,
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
import {
  type EnvironmentId,
  type MessageId,
  type RunAttemptId,
  type ScheduledTaskId,
  type TurnItemId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import {
  type OrchestrationV2Actor,
  type OrchestrationV2CreationSource,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2GetTurnItemInput,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2RunStatus,
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserMessageInputIntent,
  idleCompactionOf,
  isCompactionCommandMessage,
} from "@t3tools/contracts/orchestrationV2";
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
import { formatWholeSecondsDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { truncate } from "@t3tools/shared/String";
import type { HtmlRenderReference } from "@t3tools/shared/htmlRender";
import type { McpAppReference } from "@t3tools/shared/mcpApp";
import {
  compactDynamicToolOutput,
  homeWidgetIdFromToolItem,
  htmlRenderFromToolItem,
  sentMessageFromToolItem,
  mcpAppFromToolItem,
} from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import { mSource, msg, plural, part, type M, type Msg } from "gt-i18n";
import { runStopReasonLabel, systemNoticeLabel } from "../contractLabels.ts";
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
  readonly projectedItem: ThreadHistoryRow;
}

export interface ThreadFeedMessage {
  readonly context?:
    | import("@t3tools/contracts/composerContext").OrchestrationMessageContext
    | undefined;
  readonly id: MessageId;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly mediaSizes?:
    | import("@t3tools/contracts/orchestrationV2").OrchestrationV2MessageMediaSizes
    | undefined;
  readonly runId: RunId | null;
  readonly streaming: boolean;
  readonly inputIntent?: OrchestrationV2UserMessageInputIntent;
  readonly createdBy?: OrchestrationV2Actor;
  readonly creationSource?: OrchestrationV2CreationSource;
  readonly scheduledTaskId?: ScheduledTaskId;
  readonly senderThreadId?: ThreadId;
  readonly linkedSender?: import("@t3tools/contracts/orchestrationV2").OrchestrationV2LinkedSender;
  readonly idleCompaction?: import("@t3tools/contracts/orchestrationV2").OrchestrationV2IdleCompaction;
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
      readonly itemId: TurnItemId;
      readonly id: string;
      readonly createdAt: string;
      readonly runId: RunId | null;
      readonly render: HtmlRenderReference;
    }
  | {
      readonly type: "home-widget";
      readonly id: string;
      readonly createdAt: string;
      readonly runId: RunId | null;
      readonly widgetId: string;
    }
  | {
      readonly type: "sent-message";
      readonly id: string;
      readonly createdAt: string;
      readonly runId: RunId | null;
      /** Citations name the tool item, as sent messages have no message id. */
      readonly itemId: TurnItemId;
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

export interface ThreadFeedStreamingTextSource {
  readonly type: "assistant_message" | "reasoning";
  readonly itemId: TurnItemId;
}

type ThreadFeedEntryContent =
  | Extract<
      RawThreadFeedEntry,
      { type: "message" | "html-render" | "home-widget" | "sent-message" | "mcp-app" }
    >
  | {
      readonly type: "activity-group";
      readonly agentToggle?: {
        readonly groupId: string;
        readonly count: number;
        readonly expanded: boolean;
        readonly summary: string;
      };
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
      readonly subjects?: string | undefined;
      readonly toolSurface?: WorkLogPresentationEntry["toolSurface"];
      readonly toolIcon?: WorkLogPresentationEntry["toolIcon"];
      /** The group's tool source, so a client can show an icon the provider didn't send. */
      readonly toolSourceKey?: string;
      readonly summaryToolIcon?: NonNullable<
        ReturnType<typeof resolveWorkEntryToolPresentation>
      >["icon"];
      readonly hasFailure: boolean;
      readonly live: boolean;
      readonly shimmer: boolean;
      readonly inlineThought?: boolean;
      readonly thought?: string;
      readonly streamingThoughtItemId?: TurnItemId;
      readonly liveCommand?: {
        readonly threadId: ThreadId;
        readonly itemId: TurnItemId;
        readonly command: string;
        readonly description?: string;
      };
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
      readonly headline?: string;
      readonly updateEntryIds?: ReadonlySet<string>;
      readonly deferredWorkItemIds?: ReadonlyArray<string>;
      /** Only live turns with agents can toggle their work. */
      readonly workingSince?: string;
      readonly agents?: { readonly active: number; readonly total: number };
      readonly agentsOnly?: boolean;
      /** Every agent running in the thread, on the latest fold only. */
      readonly threadActiveAgents?: number;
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
      /** The label says the run waits on its foreground subagents, not a thought preview. */
      readonly waitingOnSubagents?: true;
      /** Shown instead of "Thinking" while the provider has not started a turn. */
      readonly providerStartingLabel?: string;
      /** The starting provider's driver, whose logo replaces the thinking icon. */
      readonly providerStartingDriver?: string;
      readonly streamingSource?: ThreadFeedStreamingTextSource;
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
  // Two UTF-16 units per code point plus lookahead for truncate's grapheme boundary.
  const prefix = value.slice(0, 1_024).replace(/\s+/gu, " ").trim();
  return truncate(
    value.length <= 1_024 || prefix.length >= 2 * (WORK_LOG_LABEL_MAX_LENGTH + 1)
      ? prefix
      : collapseWorkEntryWhitespace(value),
    WORK_LOG_LABEL_MAX_LENGTH,
  );
}

export function formatLiveThoughtPreview(markdown: string): string {
  return truncate(
    liveThoughtLine(markdown, undefined, WORK_LOG_LABEL_MAX_LENGTH),
    WORK_LOG_LABEL_MAX_LENGTH,
  );
}

export function workEntryRowLabel(
  entry: WorkLogPresentationEntry,
  expanded = false,
  resolve: M = mSource,
): string {
  if (entry.itemType === "fork") return entry.label;
  // A retry's message outlives its outcome, so the collapsed row shows its lifecycle instead.
  if (entry.structuredPayload?.type === "error" && entry.structuredPayload.retry !== undefined) {
    return expanded ? entry.detail || entry.label : entry.label;
  }
  if (entry.questionAnswer) {
    const heading = getQuestionTextPreview(entry.questionAnswer);
    if (heading) return compactWorkEntryText(heading);
  }
  if (expanded && entry.itemType === "reasoning")
    return entry.toolLifecycleStatus === "inProgress"
      ? resolve(msg("Thinking"))
      : resolve(msg("Thought"));
  const presentation = resolveWorkEntryToolPresentation(entry, undefined, resolve);
  if (presentation) return presentation.displayName;
  const description = workEntryCommandDescription(entry, resolve);
  if (description) return compactWorkEntryText(description);
  if (entry.command?.trim()) return compactWorkEntryText(commandDisplayText(entry.command));
  const commandless = commandlessCommandLabel(
    entry,
    liveActivityToolStatus(entry.toolLifecycleStatus, false),
    resolve,
  );
  if (commandless) return commandless;
  const fileLabel = workEntryFileLabel(entry, resolve);
  if (fileLabel) return compactWorkEntryText(fileLabel);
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
    readonly summarizeRunningCommands: boolean;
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
  resolve: M = mSource,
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
  locale?: string,
): string {
  if (item.type === "notification") return item.summary;
  if (item.type === "system_notice") return systemNoticeLabel(item.message, resolve);
  if (item.type === "compaction") return contextCompactionLabel(item, resolve, locale);
  if (item.type === "error") return providerErrorPresentation(item, resolve, locale).label;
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

function itemPreview(item: OrchestrationV2TurnItem, resolve: M, locale?: string): string | null {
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
      return systemNoticeLabel(item.message, resolve) || null;
    case "error":
      return providerErrorPresentation(item, resolve, locale).detail;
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

export function formatItemFullDetail(item: OrchestrationV2TurnItem, resolve: M = mSource): string {
  if (item.type === "user_input_request" && item.questionAnswer) {
    return getQuestionAnswerHistory(item.questionAnswer, item.questions, resolve)
      .entries.map(({ question, text, attachments }) =>
        [question, text, ...attachments.map((file) => file.name)].filter(Boolean).join("\n"),
      )
      .filter(Boolean)
      .join("\n\n");
  }
  if (item.type === "system_notice") return systemNoticeLabel(item.message, resolve);
  switch (item.type) {
    case "dynamic_tool": {
      const call = dynamicToolCallLines(item.input);
      return (
        call?.args?.map(({ key, text }) => `${key}: ${text}`).join("\n") ?? call?.argsText ?? ""
      );
    }
    case "file_change": {
      const paths = item.changes?.length
        ? item.changes.map(({ oldPath, path }) => (oldPath ? `${oldPath} → ${path}` : path))
        : [item.fileName];
      // Failed edits carry the provider's error in the diff field.
      if (item.status === "failed" && item.diffStr?.trim()) paths.push(item.diffStr);
      return paths.join("\n");
    }
    case "approval_request":
      return [item.prompt, item.reason].filter(Boolean).join("\n");
    case "checkpoint":
      return item.files
        .map((file) => `${file.path}  +${file.additions} -${file.deletions}`)
        .join("\n");
    case "subagent":
      return [item.prompt, item.progress, item.result].filter(Boolean).join("\n\n");
    case "todo_list":
      return item.steps
        .map((step) => `[${step.status === "completed" ? "x" : " "}] ${step.text}`)
        .join("\n");
    default:
      return itemPreview(item, resolve) ?? "";
  }
}

/** Expand lazily. A full item may already be in the timeline, especially on older hosts. */
export function workRowDetail(
  row: ThreadFeedActivity,
  fetched: OrchestrationV2TurnItem | null,
  resolve: M,
  streamsOutput = false,
) {
  const item = fetched ?? row.projectedItem.item;
  const isRead = item.type === "dynamic_tool" && toolGroupAction(row.workEntry) === "read";
  const call =
    item.type === "command_execution"
      ? toolCallLines({ command: item.input })
      : item.type === "dynamic_tool" && !isRead
        ? dynamicToolCallLines(item.input)
        : item.type === "file_search"
          ? toolCallLines({ args: { pattern: item.pattern } })
          : item.type === "web_search"
            ? toolCallLines({ args: { query: item.patterns?.join(", ") } })
            : null;
  const fullDetail =
    call || item.type === "notification" || (item.type === "dynamic_tool" && !isRead)
      ? null
      : !fetched
        ? row.getFullDetail()
        : isRead
          ? collectToolFilePaths(item).join("\n") || null
          : formatItemFullDetail(item, resolve);
  const output =
    streamsOutput || (row.fetchesDetail && !fetched)
      ? null
      : (turnItemOutputText(item) ?? (item.type === "notification" ? item.summary : null));
  const exitCode = item.type === "command_execution" && item.exitCode ? item.exitCode : null;
  return { call, fullDetail, output, exitCode };
}

export function formatItemCopyText(
  item: OrchestrationV2TurnItem,
  resolve: M = mSource,
  options?: { readonly isRead?: boolean },
): string {
  if (item.type === "proposed_plan") {
    return `${item.markdown.trimEnd()}\n`;
  }
  if (item.type === "user_input_request" && item.questionAnswer) {
    return formatItemFullDetail(item, resolve);
  }
  const summary = itemSummary(item, itemToolPresentation(item, resolve), resolve);
  const detail = item.type === "checkpoint" ? itemPreview(item, resolve) : null;
  const fullDetail =
    item.type === "dynamic_tool" && options?.isRead
      ? collectToolFilePaths(item).join("\n") || null
      : item.type === "notification"
        ? item.detail?.trim() || null
        : formatItemFullDetail(item, resolve);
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
  const resolve = input.resolve ?? mSource;
  if (input.fetchedItem !== null) {
    return formatItemCopyText(input.fetchedItem, resolve, {
      isRead: input.isRead,
    });
  }
  if (!input.row.fetchesDetail || input.row.projectedItem.item.type === "file_change") {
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
      ? formatItemCopyText(item, resolve, { isRead: input.isRead })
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

    const resolve = input.resolve ?? mSource;
    if (input.fetchedItem !== null) {
      input.onCopy(
        input.row.id,
        formatItemCopyText(input.fetchedItem, resolve, {
          isRead: input.isRead,
        }),
      );
      return Promise.resolve();
    }
    if (!input.row.fetchesDetail || input.row.projectedItem.item.type === "file_change") {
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
  locale: string | undefined,
): ThreadFeedActivity {
  const item = row.item;
  const toolPresentation = itemToolPresentation(item, resolve);
  const summary = itemSummary(item, toolPresentation, resolve, locale);
  const detail = item.type === "notification" ? null : itemPreview(item, resolve, locale);
  const createdAt = DateTime.formatIso(item.startedAt ?? item.updatedAt);
  const workEntry = toWorkLogEntry(item, createdAt, summary, detail, resolve);
  const readPaths =
    item.type === "dynamic_tool" && toolGroupAction(workEntry) === "read"
      ? collectToolFilePaths(item)
      : null;
  const getFullDetail = memoizeValue(() => {
    if (item.type === "proposed_plan") return item.markdown;
    if (readPaths) return readPaths.join("\n") || null;
    if (item.type === "notification") return item.detail?.trim() || null;
    if (item.type === "error" && item.retry !== undefined) return null;
    return formatItemFullDetail(item, resolve);
  });
  const getCopyText = memoizeValue(() => {
    if (item.type === "proposed_plan") return `${item.markdown.trimEnd()}\n`;
    if (workEntry.questionAnswer) return getFullDetail() ?? "";
    return [summary, item.type === "checkpoint" ? detail : null, getFullDetail()]
      .filter(
        (value, index, values): value is string =>
          Boolean(value) && values.indexOf(value) === index,
      )
      .join("\n");
  });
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
        ? readPaths.length > 0 ||
          turnItemNeedsDetailFetch(item) ||
          (item.type === "dynamic_tool" && item.output != null)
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

function singleToolCallLabel(
  activity: ThreadFeedActivity,
  expanded: boolean,
  resolve: M,
  summarizeRunningCommands = true,
): string {
  if (activity.workEntry.itemType === "reasoning")
    return expanded
      ? resolve(msg("Thought"))
      : compactWorkEntryText(activity.workEntry.detail ?? "") || resolve(msg("Thought"));
  const fileLabel = workEntryFileLabel(activity.workEntry, resolve);
  if (fileLabel) return compactWorkEntryText(fileLabel);
  const presentation = resolveWorkEntryToolPresentation(activity.workEntry, "completed", resolve);
  if (presentation) return presentation.displayName;
  const item = activity.projectedItem.item;
  const command = activity.workEntry.command?.trim();
  if (
    !expanded &&
    command &&
    item.type === "command_execution" &&
    toolGroupAction(activity.workEntry) !== "read"
  ) {
    return summarizeRunningCommands && canSummarizeCommand(activity)
      ? summarizeRunningCommand(command, resolve, item.description, true)
      : commandPreview(command);
  }
  const description = workEntryCommandDescription(activity.workEntry, resolve);
  if (description) return compactWorkEntryText(description);
  return command
    ? truncate(commandDisplayText(command), WORK_LOG_LABEL_MAX_LENGTH)
    : activity.summary;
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
  activeAttemptId: RunAttemptId | undefined,
  onRestart?: (entryIndex: number, groupedLength: number) => void,
): ThreadFeedEntry[] {
  const grouped: ThreadFeedEntry[] = [];
  const pendingSteers: ThreadFeedEntry[] = [];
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

    // An unread steer must not split a group of work the agent is still doing.
    if (entry.type === "message" && isPendingSteer(entry.message)) {
      pendingSteers.push(entry);
      continue;
    }
    if (entry.type !== "activity") {
      flushGroup();
      if (pendingSteers.length > 0 && entry.type === "message" && startsNewTurn(entry.message)) {
        grouped.push(...pendingSteers);
        pendingSteers.length = 0;
      }
      grouped.push(entry);
      if (pendingSteers.length === 0) onRestart?.(entryIndex, grouped.length);
      continue;
    }

    const isStandaloneActivity =
      entry.activity.workEntry.questionAnswer !== undefined ||
      entry.activity.projectedItem.item.type === "compaction" ||
      entry.activity.projectedItem.item.type === "handoff" ||
      (entry.activity.projectedItem.item.type === "notification" &&
        (entry.activity.attemptId !== activeAttemptId ||
          !isCommandCompletion(entry.activity.projectedItem.item)));
    if (
      isStandaloneActivity ||
      entry.activity.prominent ||
      (entry.activity.projectedItem.item.type === "subagent") !==
        (firstActivityEntry?.activity.projectedItem.item.type === "subagent") ||
      firstActivityEntry?.runId !== entry.runId ||
      firstActivityEntry?.activity.projectedItem.workAnchorId !==
        entry.activity.projectedItem.workAnchorId ||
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
  grouped.push(...pendingSteers);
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
  readonly headline?: string;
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
  cache?: ThreadFeedCache,
): ReadonlySet<RunId> {
  const cached = cache?.presentation;
  if (
    cached !== null &&
    cached !== undefined &&
    cached.feed === feed &&
    latestRunsEqual(cached.latestRun, latestRun)
  ) {
    return cached.failedRunIds;
  }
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
    readonly itemId?: string;
    readonly activities?: ReadonlyArray<ThreadFeedActivity>;
  },
  sourceId: string,
): boolean {
  if (entry.type === "message") return entry.id === sourceId;
  if (entry.type === "sent-message" || entry.type === "html-render")
    return entry.itemId === sourceId;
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
  presented: ReadonlyArray<{
    readonly type: string;
    readonly runId?: RunId | null;
    readonly updateEntryIds?: ReadonlySet<string>;
  }>,
  latestRun: ThreadFeedLatestRun | null = null,
  display: ThreadFeedFoldDisplay = DEFAULT_THREAD_FEED_DISPLAY,
): RunId | null {
  let runlessKey: RunId | null = null;
  const lastSteerIdByRunId = new Map<RunId, string>();
  const foldBackgroundUpdates = foldsBackgroundUpdates(display);
  const separateWakes = separateSubagentWakeRunIds(latestRun);
  const { groupsByRunId, wakeTargetByRunId: launches } = groupFeedEntriesByRun(
    feed,
    separateWakes,
    foldBackgroundUpdates,
  );
  // A wake may have only a post-steer fold, so its run ID need not appear in presented.
  let targets: ReadonlyMap<RunId, RunId> | undefined;
  if (launches.size > 0) {
    const retained = deriveFeedFoldRetainedAssistantIds(
      groupsByRunId,
      finalAnswerIds(feed),
      foldBackgroundUpdates,
    );
    targets = feedWakeFoldTargets(groupsByRunId, retained);
  }
  // Hiding tool calls can empty a prompt's run, which then takes no monitor wakes.
  const wakeTargetByRunId = foldBackgroundUpdates
    ? groupFeedEntriesByRun(
        feed.flatMap((entry) => shownFeedEntry(entry, display) ?? []),
        separateWakes,
        true,
      ).wakeTargetByRunId
    : launches;
  const foldKey = (runId: RunId) => targets?.get(runId) ?? wakeTargetByRunId.get(runId) ?? runId;
  for (const entry of feed) {
    if (entry.type === "message" && entry.message.role === "user") {
      if (entry.id === entryId) return null;
      if (isSteerMessage(entry.message) && entry.message.runId != null) {
        lastSteerIdByRunId.set(foldKey(entry.message.runId), entry.id);
      }
      runlessKey = entry.message.runId == null ? RunId.make(`runless:${entry.id}`) : null;
    } else if (threadFeedEntryMatchesSource(entry, entryId)) {
      const updates = presented.find((row) => row.updateEntryIds?.has(entry.id));
      if (updates?.runId) return updates.runId;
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
    entry.type === "home-widget" ||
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
        hasAttachments: entry.message.attachments.length > 0,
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
  /** Each wake run folded into this run starts at this index into `entries`. */
  wakeSegments: Array<{ startIndex: number; runId: RunId }>;
  /** Every folded wake notice's index into `entries`; one wake run can take several. */
  wakeNoticeIndexes: Set<number>;
}

/** Wakes that keep their own fold: the run still answering, and a latest run that did not complete. */
function separateSubagentWakeRunIds(latestRun: ThreadFeedLatestRun | null): ReadonlySet<RunId> {
  return latestRun === null || latestRun.status === "completed"
    ? new Set()
    : new Set([latestRun.runId]);
}

/**
 * Groups each run's output under the run it folds with. Also returns the last prompt's runless key
 * and the settled wakes that fold with the response above them.
 */
function groupFeedEntriesByRun(
  feed: ReadonlyArray<ThreadFeedEntry>,
  separateWakeRunIds: ReadonlySet<RunId> = new Set(),
  foldBackgroundUpdates = false,
  foldTargets?: ReadonlyMap<RunId, RunId>,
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
          ? groupsByRunId.get(
              foldTargets?.get(entry.message.runId) ??
                wakeTargetByRunId.get(entry.message.runId) ??
                entry.message.runId,
            )
          : undefined;
      if (steerGroup && steerGroup.entries.length > 0) {
        // Back-to-back steers split once, after the last of them.
        if (steerGroup.steerSegments.at(-1)?.startIndex === steerGroup.entries.length) {
          steerGroup.steerSegments.pop();
        }
        steerGroup.steerSegments.push({ startIndex: steerGroup.entries.length, steer: entry });
      }
      const steersPendingResponse =
        isSteerMessage(entry.message) && responseKey === entry.message.runId;
      if (!steersPendingResponse || pendingUserBoundary === null) {
        pendingUserBoundary = entry.message.createdAt;
      }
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
      (wakes.matches(entry.activities[0]?.projectedItem.item, previousKey) ||
        (foldBackgroundUpdates &&
          groupsByRunId.has(previousKey) &&
          isMonitorWake(entry.activities[0]?.projectedItem.item)))
    ) {
      wakeTargetByRunId.set(ownRunId, previousKey);
      if (foldTargets?.get(ownRunId) !== ownRunId) wakeEntryIds.add(entry.id);
    }
    // Resumed subagents keep their original turn position and fold, leaving later run folds under their own prompts.
    const resolvedRunId =
      responseKey !== null && (promptIndexByRunId.get(ownRunId) ?? -1) > index
        ? responseKey
        : ownRunId;
    previousKey = wakeTargetByRunId.get(resolvedRunId) ?? resolvedRunId;
    if (
      entry.type === "activity-group" &&
      entry.activities[0]?.projectedItem.item.type === "subagent"
    ) {
      for (const activity of entry.activities)
        wakes.record(activity.projectedItem.item, previousKey);
    }
    const runId = foldTargets?.get(resolvedRunId) ?? previousKey;
    let group = groupsByRunId.get(runId);
    if (!group) {
      // A prompt starts only its own run. After a gap in the history the run's prompt can
      // be unloaded, and the last prompt above the gap is not when this run began.
      group = {
        entries: [],
        runless: runId === runlessKey,
        startBoundary: responseKey === runId ? pendingUserBoundary : null,
        steerSegments: [],
        wakeSegments: [],
        wakeNoticeIndexes: new Set(),
      };
      pendingUserBoundary = null;
      groupsByRunId.set(runId, group);
    }
    if (resolvedRunId !== runId && group.wakeSegments.at(-1)?.runId !== resolvedRunId) {
      group.wakeSegments.push({ startIndex: group.entries.length, runId: resolvedRunId });
    }
    if (wakeEntryIds.has(entry.id)) group.wakeNoticeIndexes.add(group.entries.length);
    group.entries.push(entry);
  }
  return { groupsByRunId, runlessKey, wakeTargetByRunId, wakeEntryIds };
}

function feedWakeFoldTargets(
  groups: ReadonlyMap<RunId, FeedRunGroup>,
  retained: ReadonlySet<string>,
) {
  return wakeFoldTargets(groups, retained, (entry) =>
    entry.type === "message" ? (feedEntryToTurnFoldReplyEntries(entry)[0] ?? null) : null,
  );
}

function feedRunGroupIsStreaming(group: FeedRunGroup): boolean {
  return group.entries.some((entry) => entry.type === "message" && entry.message.streaming);
}

/**
 * Replies the shared fold rules keep visible in settled runs, with `answerIds`
 * that no newer update replaced. Pass the feed before tool visibility
 * filtering: hidden tools still count as work.
 */
function deriveFeedFoldRetainedAssistantIds(
  groupsByRunId: ReadonlyMap<RunId, FeedRunGroup>,
  answerIds: ReadonlySet<string>,
  foldBackgroundUpdates: boolean,
): ReadonlySet<string> {
  const retained = new Set(answerIds);
  for (const group of groupsByRunId.values()) {
    if (feedRunGroupIsStreaming(group)) continue;
    const steerIndexes = new Set(group.steerSegments.map((segment) => segment.startIndex));
    const wakeIndexes = foldBackgroundUpdates
      ? group.wakeNoticeIndexes
      : new Set(group.wakeSegments.map((segment) => segment.startIndex));
    const replies: TurnFoldReplyEntry[] = [];
    for (let index = 0; index <= group.entries.length; index += 1) {
      if (steerIndexes.has(index)) replies.push({ kind: "steer" });
      if (wakeIndexes.has(index)) {
        replies.push({ kind: foldBackgroundUpdates ? "background-wake" : "wake" });
      }
      const entry = group.entries[index];
      if (entry !== undefined) replies.push(...feedEntryToTurnFoldReplyEntries(entry));
    }
    const superseded = foldBackgroundUpdates
      ? selectSupersededTurnFoldUpdateIds(replies)
      : undefined;
    for (const id of superseded ?? []) retained.delete(id);
    for (const id of selectRetainedTurnFoldAssistantIds(replies, undefined, superseded)) {
      retained.add(id);
    }
  }
  return retained;
}

/** A note the agent sent alongside its turn, which is never the turn's answer. */
function isAsyncFeedMessage(message: ThreadFeedMessage): boolean {
  return (
    message.projectedItem?.item.type === "assistant_message" &&
    message.projectedItem.item.delivery === "async"
  );
}

/** The last reply of each response. Replies with no run, as in imported threads, answer the prompt above them. */
export function terminalAnswerIds(feed: ReadonlyArray<ThreadFeedEntry>): ReadonlySet<MessageId> {
  const lastAnswerByResponse = new Map<string, MessageId>();
  let runlessKey = "runless";
  for (const entry of feed) {
    if (entry.type !== "message") continue;
    const { message } = entry;
    if (message.role === "user") {
      runlessKey = `runless:${message.id}`;
    } else if (!isAsyncFeedMessage(message)) {
      lastAnswerByResponse.set(message.runId ?? runlessKey, message.id);
    }
  }
  return new Set(lastAnswerByResponse.values());
}

/** Whether a reply's response is still being written, so its footer has to wait. */
export function feedReplyIsInProgress(
  message: Pick<ThreadFeedMessage, "runId" | "streaming">,
  active: { readonly unsettledRunId: RunId | null; readonly runlessWorkActive: boolean },
): boolean {
  return (
    message.streaming ||
    (message.runId === null ? active.runlessWorkActive : message.runId === active.unsettledRunId)
  );
}

function isTerminalFeedMessage(entry: ThreadFeedEntry): boolean {
  return entry.type === "message" && !isAsyncFeedMessage(entry.message);
}

function deriveThreadFeedRunFolds(
  source: ReadonlyArray<ThreadFeedEntry>,
  feed: ReadonlyArray<ThreadFeedEntry>,
  latestRun: ThreadFeedLatestRun | null,
  runlessWorkActive: boolean,
  resolve: M,
  retainedAnswerIds: ReadonlySet<string>,
  foldTargets: ReadonlyMap<RunId, RunId>,
  foldAgents: boolean,
  cutOffRun: CutOffRun | undefined,
  foldBackgroundUpdates: boolean,
): ReadonlyMap<string, ThreadFeedRunFold> {
  const { groupsByRunId, runlessKey, wakeEntryIds } = groupFeedEntriesByRun(
    feed,
    separateSubagentWakeRunIds(latestRun),
    foldBackgroundUpdates,
    foldTargets,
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
    const stopped = hasItem((item) => item.type === "run_interrupt_result");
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
          if (foldAgents && isAgentGroup(entry)) return true;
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
            (!staysOutOfFold(entry) ||
              (wakeEntryIds.has(entry.id) &&
                // A wake that ended without a reply is still the newest update.
                (!foldBackgroundUpdates ||
                  (terminalEntry !== null && index < effectiveTerminalEntryIndex))))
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
    const runEnd =
      maxIsoTimestamp(
        terminalEntry?.type === "message" ? terminalEntry.message.updatedAt : null,
        lastEntryEnd,
      ) ?? lastEntryEnd;
    const cutOffStart = cutOffRun?.id === runId && cutOffRun.startedAt;
    // The cut off start goes first: a steer above the loaded work is a boundary too.
    const start = cutOffStart ? DateTime.formatIso(cutOffStart) : group.startBoundary;
    // Wake runs folded into this run count their own time, not the wait before them.
    const runSpans = [
      { runId, startIndex: 0, start: start ?? firstEntry.createdAt },
      ...group.wakeSegments.map((segment) => ({
        ...segment,
        start: group.entries[segment.startIndex]?.createdAt ?? firstEntry.createdAt,
      })),
    ];
    const elapsedMs = runSpans.reduce<number | null>((total, span, index) => {
      const nextStartIndex = runSpans[index + 1]?.startIndex;
      const spanMs =
        latestRun?.runId === span.runId && latestRun.startedAt && latestRun.completedAt
          ? computeElapsedMs(latestRun.startedAt, latestRun.completedAt)
          : computeElapsedMs(
              span.start,
              nextStartIndex === undefined
                ? runEnd
                : (group.entries
                    .slice(span.startIndex, nextStartIndex)
                    .map(feedEntryEnd)
                    .reduce<string | null>(maxIsoTimestamp, null) ?? span.start),
            );
      return total === null || spanMs === null ? null : total + spanMs;
    }, 0);
    const duration = elapsedMs === null ? null : formatWholeSecondsDuration(elapsedMs, resolve);
    const interrupted = stopped || (latestRunMatches && latestRun.status === "interrupted");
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
              ? resolve(
                  msg`Continued for ${{ duration: formatWholeSecondsDuration(segmentMs, resolve) }}`,
                )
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
  const earlierWork = new Map<string, Set<string>>();
  for (const entry of feed) {
    if (entry.type !== "activity-group" || covered.has(entry.id)) continue;
    const first = entry.activities[0]!.projectedItem;
    const owner = entry.runId === activeRunId ? first.workAnchorId : undefined;
    if (owner && owner !== first.sourceItemId) {
      earlierWork.get(owner)?.add(entry.id);
      continue;
    }
    const deferredWorkItemIds = entry.activities.flatMap((activity) =>
      activity.projectedItem.item.deferredWork ? [String(activity.projectedItem.sourceItemId)] : [],
    );
    if (!owner && deferredWorkItemIds.length === 0) continue;
    const hiddenEntryIds = new Set([entry.id]);
    if (owner) earlierWork.set(owner, hiddenEntryIds);
    foldsByAnchorId.set(entry.id, {
      runId: RunId.make(`deferred-work:${entry.id}`),
      createdAt: entry.createdAt,
      historyEndOrdinal: feedEntryHistoryEndOrdinal(entry),
      hiddenEntryIds,
      label: resolve(msg("Earlier work")),
      ...(deferredWorkItemIds.length > 0 && { deferredWorkItemIds }),
    });
  }
  const sections = deriveUpdateSections(
    feed,
    source,
    {
      runId: feedEntryRunId,
      message: (entry) =>
        entry.type === "message" && !isAsyncFeedMessage(entry.message) ? entry.message : undefined,
      items: (entry) =>
        entry.type === "activity-group"
          ? entry.activities.map((activity) => activity.projectedItem.item)
          : [],
    },
    foldsByAnchorId,
    resolve,
    (id) => id === activeRunId,
  );
  for (const { anchor, lastHidden, merged, fold } of sections) {
    for (const id of merged.keys()) foldsByAnchorId.delete(id);
    const deferredWorkItemIds = [...merged.values()].flatMap(
      (previous) => previous.deferredWorkItemIds ?? [],
    );
    foldsByAnchorId.set(anchor.id, {
      ...fold,
      historyEndOrdinal: feedEntryHistoryEndOrdinal(lastHidden),
      ...(deferredWorkItemIds.length ? { deferredWorkItemIds } : {}),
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
  readonly failedRunIds: ReadonlySet<RunId>;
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
    entry.type === "home-widget" ||
    entry.type === "sent-message" ||
    entry.type === "mcp-app" ||
    (entry.type === "activity-group" &&
      entry.activities.some(
        (activity) =>
          activity.prominent ||
          activity.workEntry.questionAnswer !== undefined ||
          (activity.projectedItem.item.type === "notification" && entry.activities.length === 1) ||
          activity.projectedItem.item.type === "handoff" ||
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
    previous.display.foldBackgroundUpdates !== display.foldBackgroundUpdates ||
    previous.display.revealedMessageId !== display.revealedMessageId ||
    previous.display.windowsHost !== display.windowsHost ||
    previous.display.summarizeRunningCommands !== display.summarizeRunningCommands ||
    previous.display.cutOffRun !== display.cutOffRun ||
    previous.display.hasSubagents !== display.hasSubagents ||
    previous.display.environmentId !== display.environmentId ||
    previous.display.childThreadInputs !== display.childThreadInputs ||
    !setsEqual(previous.expandedRunIds, expandedRunIds) ||
    !setsEqual(previous.expandedWorkGroupIds, expandedWorkGroupIds)
  ) {
    return null;
  }
  let firstChanged = firstChangedIndex(previous.feed, feed);
  const recounted = changedWorkflowAgents(previous.display.workflowAgents, display.workflowAgents);
  if (recounted.size > 0) {
    const launch = feed.findIndex(
      (entry) =>
        entry.type === "activity-group" &&
        entry.activities.some(
          ({ projectedItem: { item } }) =>
            item.type === "subagent" && recounted.has(item.subagentId),
        ),
    );
    if (launch >= 0) firstChanged = Math.min(firstChanged, launch);
  }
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

/** The entry with the tool calls `display` hides taken out, or null when that leaves nothing. */
function shownFeedEntry<Entry extends ThreadFeedEntry>(
  entry: Entry,
  display: ThreadFeedFoldDisplay,
): Entry | ThreadFeedActivityGroup | null {
  return entry.type !== "activity-group" ||
    display.toolCallVisibility === "showAll" ||
    (display.hasSubagents && isAgentGroup(entry))
    ? entry
    : activityGroupForVisibility(entry, display.toolCallVisibility);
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

function isPendingSteer(message: ThreadFeedMessage): boolean {
  return message.projectedItem?.item.status === "pending" && isSteerMessage(message);
}

function startsNewTurn(message: ThreadFeedMessage): boolean {
  return message.role === "user" && !isSteerMessage(message);
}

function startsResponse(feed: ReadonlyArray<ThreadFeedEntry>, index: number): boolean {
  const entry = feed[index]!;
  if (entry.type === "message") {
    return startsNewTurn(entry.message);
  }
  if (entry.type !== "activity-group") return false;
  return entry.activities.some((activity, activityIndex) => {
    const item = activity.projectedItem.item;
    if (item.type !== "notification") return false;
    // A report delivered during a turn doesn't start a new response. A wake after the answer does.
    if (!isCommandCompletion(item)) return true;
    if (activityIndex > 0) return false;
    const previous = feed[index - 1];
    return !previous || feedEntryRunId(previous) !== entry.runId;
  });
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
    if (answering && startsResponse(feed, index)) answeringFrom = index + 1;
    if (entry.type === "message" && entry.message.role === "user") {
      userMessages += 1;
      awaitingReply = isSteerMessage(entry.message);
    } else if (reply !== null) {
      replies.push({ message: reply, index });
      if (!isAsyncFeedMessage(reply)) {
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

function liveAnswerPreview(feed: ReadonlyArray<ThreadFeedEntry>): {
  readonly line: string | null;
  readonly streamingSource?: ThreadFeedStreamingTextSource;
} | null {
  let pendingStreamingSource: ThreadFeedStreamingTextSource | undefined;
  for (let index = feed.length - 1; index >= 0; index -= 1) {
    const entry = feed[index]!;
    if (startsResponse(feed, index)) {
      return pendingStreamingSource === undefined
        ? null
        : { line: null, streamingSource: pendingStreamingSource };
    }
    if (entry.type === "message") {
      if (entry.message.role !== "assistant") continue;
      const projected = entry.message.projectedItem;
      const streamingSource =
        entry.message.streaming && projected?.item.type === "assistant_message"
          ? {
              type: "assistant_message" as const,
              itemId: projected.item.id,
            }
          : undefined;
      const line = formatLiveThoughtPreview(entry.message.text);
      if (line === "") {
        pendingStreamingSource ??= streamingSource;
        continue;
      }
      const effectiveSource = pendingStreamingSource ?? streamingSource;
      return {
        line,
        ...(effectiveSource === undefined ? {} : { streamingSource: effectiveSource }),
      };
    }
    if (entry.type !== "activity-group") continue;
    for (let activityIndex = entry.activities.length - 1; activityIndex >= 0; activityIndex -= 1) {
      const activity = entry.activities[activityIndex]!;
      if (activity.workEntry.itemType !== "reasoning") continue;
      const item = activity.projectedItem.item;
      const streamingSource =
        activity.lifecycleStatus === "inProgress" && item.type === "reasoning" && item.streaming
          ? {
              type: "reasoning" as const,
              itemId: item.id,
            }
          : undefined;
      const line = formatLiveThoughtPreview(activity.workEntry.detail ?? "");
      if (line === "") {
        pendingStreamingSource ??= streamingSource;
        continue;
      }
      const effectiveSource = pendingStreamingSource ?? streamingSource;
      return {
        line,
        ...(effectiveSource === undefined ? {} : { streamingSource: effectiveSource }),
      };
    }
  }
  return pendingStreamingSource === undefined
    ? null
    : { line: null, streamingSource: pendingStreamingSource };
}

export interface ThreadFeedDisplay {
  readonly hasSubagents?: boolean;
  /** Every agent running in the thread; without it the latest fold counts only its own turn's. */
  readonly activeAgentCount?: number | undefined;
  readonly workflowAgents?: WorkflowAgentCounts | undefined;
  readonly environmentId?: EnvironmentId;
  readonly childThreadInputs?:
    | ReadonlyArray<{ readonly id: ThreadId; readonly environmentId: EnvironmentId }>
    | undefined;
  readonly toolCallVisibility: ToolCallVisibility;
  /** Labs: a brief background update folds once a newer reply replaces it. */
  readonly foldBackgroundUpdates?: boolean;
  readonly revealedMessageId: MessageId | null;
  /** Bare commands run in cmd or PowerShell, where `\` separates paths. */
  readonly windowsHost?: boolean;
  readonly summarizeRunningCommands?: boolean;
  readonly cutOffRun?: CutOffRun | undefined;
}

/** What decides which fold a message lands in. */
export type ThreadFeedFoldDisplay = Pick<
  ThreadFeedDisplay,
  "toolCallVisibility" | "foldBackgroundUpdates" | "hasSubagents"
>;

const DEFAULT_THREAD_FEED_DISPLAY: ThreadFeedDisplay = {
  toolCallVisibility: "showAll",
  revealedMessageId: null,
};

/** Zen has no fold to open, so it keeps the updates it always showed. */
function foldsBackgroundUpdates(display: ThreadFeedFoldDisplay): boolean {
  return display.foldBackgroundUpdates === true && display.toolCallVisibility !== "zen";
}

function isAgentGroup(entry: ThreadFeedEntry): entry is ThreadFeedActivityGroup {
  return (
    entry.type === "activity-group" && entry.activities[0]?.projectedItem.item.type === "subagent"
  );
}

function mobileAgentRows(
  agents: ThreadFeedActivity[],
  expanded: boolean,
  display: ThreadFeedDisplay,
  groupId: string,
  expandedGroups: ReadonlySet<string>,
  resolve: M,
) {
  const visible = new Set<ThreadFeedActivity>();
  const running: ThreadFeedActivity[] = [];
  const settled: ThreadFeedActivity[] = [];
  const items = agents.map(({ projectedItem }) => projectedItem.item);
  const active = countLiveSubagentTurnItems(items, display.workflowAgents);
  const total = countSubagentTurnItems(items, "total", display.workflowAgents);
  for (const activity of agents) {
    const { item } = activity.projectedItem;
    if (item.type !== "subagent") continue;
    const live = isLiveSubagentTurnItem(item);
    if (
      item.status === "failed" ||
      item.status === "waiting" ||
      display.childThreadInputs?.some(
        (child) =>
          child.id === (item.remoteChild?.threadId ?? item.childThreadId) &&
          child.environmentId === (item.remoteChild?.environmentId ?? display.environmentId),
      )
    ) {
      visible.add(activity);
    } else if (expanded) {
      (live ? running : settled).push(activity);
    }
  }
  // Select across the fold, then render at the original launch positions.
  const routine = [...running, ...settled];
  const showAll = expandedGroups.has(groupId);
  for (const activity of showAll ? routine : routine.slice(0, 2)) visible.add(activity);
  const toggle =
    routine.length > 2
      ? {
          groupId,
          count: routine.length - 2,
          expanded: showAll,
          summary: subagentGroupSummary(items, total, resolve).label,
        }
      : undefined;
  const last = toggle && agents.findLast((activity) => visible.has(activity));
  return { counts: { active, total }, visible, toggle, last };
}

export function deriveThreadFeedPresentation(
  feed: ReadonlyArray<ThreadFeedEntry>,
  latestRun: ThreadFeedLatestRun | null,
  expandedRunIds: ReadonlySet<RunId>,
  expandedWorkGroupIds: ReadonlySet<string> = new Set(),
  activeWorkStartedAt: string | null = null,
  runlessWorkActive = false,
  cache?: ThreadFeedCache,
  display: ThreadFeedDisplay = DEFAULT_THREAD_FEED_DISPLAY,
  resolve: M = mSource,
  locale?: string,
): ThreadFeedEntry[] {
  const pendingStart =
    feed.findLastIndex((entry) => entry.type !== "message" || !isPendingSteer(entry.message)) + 1;
  const pendingSteers = pendingStart < feed.length ? feed.slice(pendingStart) : [];
  if (pendingSteers.length > 0) feed = feed.slice(0, pendingStart);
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
  const pendingSecrets: ThreadFeedEntry[] = [];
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
  const summarizeRunningCommands = display.summarizeRunningCommands ?? true;
  const isWorking = activeWorkStartedAt !== null && latestRun?.status !== "preparing";
  const activeRunId = unsettledRunId(latestRun);
  const failedRunIds = failedFeedRunIds(feed, latestRun);
  const zen = toolCallVisibility === "zen";
  const foldBackgroundUpdates = foldsBackgroundUpdates(display);
  const answering = isWorking && latestRun?.turnEnded !== true;
  const { groupsByRunId, runlessKey } = groupFeedEntriesByRun(
    start === 0 ? feed : feed.slice(start),
    separateSubagentWakeRunIds(latestRun),
    foldBackgroundUpdates,
  );
  const foldRetainedAssistantIds = deriveFeedFoldRetainedAssistantIds(
    groupsByRunId,
    finalAnswerIds(start === 0 ? feed : feed.slice(start)),
    foldBackgroundUpdates,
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
    const shown = shownFeedEntry(entry, display);
    if (shown === null) continue;
    entry = shown;
    if (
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
  const sourceFeed: typeof retainedFeed = [];
  const sourceFeedIndices: number[] = [];
  for (let index = 0; index < retainedFeed.length; index += 1) {
    const entry = settleSupersededReasoning(
      retainedFeed[index]!,
      index === retainedFeed.length - 1,
    );
    const feedIndex = retainedFeedIndices[index]!;
    if (entry.type === "activity-group" && trailingActivityGroupIds.has(entry.id)) {
      for (const group of splitTrailingActivityGroup(entry)) {
        sourceFeed.push(group);
        sourceFeedIndices.push(feedIndex);
      }
    } else {
      sourceFeed.push(entry);
      sourceFeedIndices.push(feedIndex);
    }
  }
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
        feed,
        sourceFeed,
        latestRun,
        isWorking && runlessWorkActive,
        resolve,
        foldRetainedAssistantIds,
        feedWakeFoldTargets(groupsByRunId, foldRetainedAssistantIds),
        display.hasSubagents === true,
        display.cutOffRun,
        foldBackgroundUpdates,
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
  let liveFold =
    !zen &&
    isWorking &&
    activeWorkStartedAt !== null &&
    liveRunId !== null &&
    !compactionCommandRunIds.has(liveRunId)
      ? liveRunFoldRow(liveRunId, activeWorkStartedAt, resolve)
      : null;
  const agentsByRun = new Map<RunId, ReturnType<typeof mobileAgentRows>>();
  const agentRunByEntry = new Map<string, RunId>();
  if (display.hasSubagents) {
    const foldIds = new Set<RunId>();
    for (const fold of foldsByAnchorId.values()) foldIds.add(fold.runId);
    if (liveFold) foldIds.add(liveFold.runId);
    const byFold = new Map<RunId, ThreadFeedActivity[]>();
    for (const [runId, group] of groupsByRunId) {
      let fold: ThreadFeedRunFold | undefined;
      for (const entry of group.entries) {
        fold = foldsByAnchorId.get(entry.id) ?? fold;
        if (!isAgentGroup(entry)) continue;
        const foldId = fold?.hiddenEntryIds.has(entry.id) ? fold.runId : runId;
        agentRunByEntry.set(entry.id, foldId);
        const activities = byFold.get(foldId) ?? [];
        activities.push(...entry.activities);
        byFold.set(foldId, activities);
      }
    }
    for (const [runId, agents] of byFold) {
      agentsByRun.set(
        runId,
        mobileAgentRows(
          agents,
          !zen && (!foldIds.has(runId) || expandedRunIds.has(runId)),
          display,
          `agents:${runId}`,
          expandedWorkGroupIds,
          resolve,
        ),
      );
    }
  }
  const liveAgents = liveFold && agentsByRun.get(liveFold.runId);
  if (liveFold && liveAgents) {
    liveFold = {
      ...liveFold,
      expanded: expandedRunIds.has(liveFold.runId),
      agents: liveAgents.counts,
    };
  }
  let liveFoldPlaced = false;
  // Earlier turns can hold the run's own items (a subagent it continued), so wait for its prompt.
  let liveFoldReady =
    liveFold !== null &&
    activeRunId !== null &&
    !sourceFeed.some((entry) => isUserMessageEntry(entry) && feedEntryRunId(entry) === activeRunId);
  for (let sourceIndex = 0; sourceIndex < sourceFeed.length; sourceIndex += 1) {
    const entry = sourceFeed[sourceIndex]!;
    const feedIndex = sourceFeedIndices[sourceIndex]!;
    if (liveFold !== null && !liveFoldPlaced && feedEntryRunId(entry) === activeRunId) {
      if (isUserMessageEntry(entry)) {
        liveFoldReady = activeRunId !== null || entry === runlessPrompt;
      } else if (
        liveFoldReady &&
        (!staysOutOfFold(entry) || (liveAgents && isAgentGroup(entry))) &&
        !(entry.type === "activity-group" && isContextCompactionActivityGroup(entry))
      ) {
        result.push(liveFold);
        liveFoldPlaced = true;
      }
    }
    if (isUserMessageEntry(entry) && pendingSecrets.length === 0) {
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
      const agents = agentsByRun.get(fold.runId);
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
        row.headline !== fold.headline ||
        (row.updateEntryIds && !setsEqual(row.updateEntryIds, fold.hiddenEntryIds)) ||
        row.agents?.active !== agents?.counts.active ||
        row.agents?.total !== agents?.counts.total ||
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
          ...(fold.headline !== undefined && {
            headline: fold.headline,
            updateEntryIds: fold.hiddenEntryIds,
          }),
          ...(agents && { agents: agents.counts }),
          expanded,
        };
        runFoldRowsCache.set(entry, row);
      }
      result.push(row);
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
    const agentRun = agentRunByEntry.get(entry.id);
    if (agentRun !== undefined && entry.type === "activity-group") {
      const agents = agentsByRun.get(agentRun)!;
      const activities = entry.activities.filter((activity) => agents.visible.has(activity));
      if (activities.length) {
        if (agents.toggle && activities.at(-1) === agents.last) {
          result.push({ ...entry, activities, agentToggle: agents.toggle });
        } else {
          result.push(
            activities.length === entry.activities.length ? entry : { ...entry, activities },
          );
        }
      }
      continue;
    }
    if (
      liveFold?.agents &&
      !liveFold.expanded &&
      !fold &&
      entry.type === "activity-group" &&
      !entry.activities[0]?.projectedItem.workAnchorId &&
      entry.runId === activeRunId &&
      !staysOutOfFold(entry) &&
      entry.activities.every(
        ({ status, workEntry }) =>
          status !== "failure" &&
          (workEntry.itemType === "reasoning" ||
            workEntryHiddenByToolCallVisibility(workEntry, "hideAll")),
      )
    )
      continue;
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
      const card =
        visibleEntry.type === "activity-group"
          ? visibleEntry.activities[0]?.projectedItem
          : undefined;
      if (
        card?.visibility === "local" &&
        card.item.type === "secret_request" &&
        card.item.secretStatus === "pending"
      ) {
        pendingSecrets.push(visibleEntry);
        continue;
      }
      appendPresentedFeedEntry(
        result,
        visibleEntry,
        expandedWorkGroupIds,
        activeRunId,
        isWorking,
        isActiveTailGroup,
        visibleEntry.type === "activity-group" &&
          visibleEntry.runId !== null &&
          visibleEntry.runId !== activeRunId &&
          failedRunIds.has(visibleEntry.runId),
        windowsHost,
        summarizeRunningCommands,
        resolve,
        locale,
      );
    }
  }
  const lastContentRow = result.at(-1);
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
    const waitingItems = activeRunId === null ? [] : subagentsAtRunTail(feed, activeRunId);
    const waitingOn = countLiveSubagentTurnItems(waitingItems);
    const providerStartingLabel =
      latestRun?.providerStartingLabelMsg === undefined
        ? latestRun?.providerStartingLabel
        : resolve(latestRun.providerStartingLabelMsg);
    const waitAlreadyShown =
      waitingOn > 0 &&
      lastContentRow?.type === "activity-group" &&
      lastContentRow.runId === activeRunId &&
      countLiveSubagentTurnItems(
        lastContentRow.activities.map(({ projectedItem }) => projectedItem.item),
      ) === waitingOn;
    if (!waitAlreadyShown || providerStartingLabel !== undefined) {
      const zenPreview = waitingOn > 0 || !zen ? null : liveAnswerPreview(feed);
      result.push(
        thinkingRow(
          activeWorkStartedAt,
          activeRunId,
          waitingOn > 0
            ? waitingOnSubagentsLabel(
                display.workflowAgents?.size
                  ? countLiveSubagentTurnItems(waitingItems, display.workflowAgents)
                  : waitingOn,
                resolve,
              )
            : (zenPreview?.line ?? null),
          waitingOn > 0,
          providerStartingLabel,
          latestRun?.providerStarting?.driver,
          zenPreview?.streamingSource,
        ),
      );
    }
  }
  // Zen and pruned histories can have an agent family without a visible work fold.
  if (display.hasSubagents && !result.some((row) => row.type === "run-fold" && row.agents)) {
    const last = result.at(-1);
    const runId = RunId.make("runless:agents");
    result.push({
      type: "run-fold",
      id: "thread-agents",
      createdAt: last?.createdAt ?? latestRun?.startedAt ?? "",
      runId,
      agentsOnly: true,
      label: resolve(msg("Agents")),
      expanded: false,
    });
  }
  result.push(...pendingSecrets, ...pendingSteers);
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
      failedRunIds,
    };
  }
  return display.hasSubagents && display.activeAgentCount !== undefined
    ? withThreadActiveAgents(result, display.activeAgentCount)
    : result;
}

type ThreadFeedRunFoldRow = Extract<ThreadFeedEntry, { readonly type: "run-fold" }>;

const threadActiveAgentRows = new WeakMap<ThreadFeedRunFoldRow, ThreadFeedRunFoldRow>();

/** Leaves `rows` alone: the next build reuses them, and by then another fold can be the latest. */
function withThreadActiveAgents(rows: ThreadFeedEntry[], count: number): ThreadFeedEntry[] {
  const index = rows.findLastIndex((row) => row.type === "run-fold");
  const fold = rows[index];
  if (fold?.type !== "run-fold") return rows;
  let counted = threadActiveAgentRows.get(fold);
  if (counted?.threadActiveAgents !== count) {
    counted = { ...fold, threadActiveAgents: count };
    threadActiveAgentRows.set(fold, counted);
  }
  const next = rows.slice();
  next[index] = counted;
  return next;
}

/** A fold's agents link. An open fold lists its own agents, so it only counts ones running elsewhere. */
export function runFoldAgentsLink(
  fold: ThreadFeedRunFoldRow,
  resolve: M,
): { readonly label: string; readonly active: boolean } | null {
  const own = fold.agents?.active ?? 0;
  const running = fold.threadActiveAgents ?? own;
  if (running > (fold.expanded ? own : 0)) {
    return {
      label: resolve(
        msg`${plural(
          { count: running },
          {
            one: part`${{ count: running }} active agent`,
            other: part`${{ count: running }} active agents`,
          },
        )}`,
      ),
      active: true,
    };
  }
  if (fold.agentsOnly) return { label: fold.label, active: false };
  const count = fold.agents?.total ?? 0;
  if (fold.expanded || count === 0) return null;
  return {
    label: resolve(
      msg`${plural({ count }, { one: part`${{ count }} agent`, other: part`${{ count }} agents` })}`,
    ),
    active: false,
  };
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
function subagentsAtRunTail(feed: ReadonlyArray<ThreadFeedEntry>, runId: RunId) {
  const subagents: OrchestrationV2TurnItem[] = [];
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
    subagents.push(...items);
  }
  return subagents;
}

let cachedLiveRunFoldRow: Extract<ThreadFeedEntry, { readonly type: "run-fold" }> | null = null;

function liveRunFoldRow(runId: RunId, startedAt: string, resolve: M) {
  const label = resolve(msg("Working"));
  if (
    cachedLiveRunFoldRow?.runId !== runId ||
    cachedLiveRunFoldRow.workingSince !== startedAt ||
    cachedLiveRunFoldRow.label !== label
  ) {
    cachedLiveRunFoldRow = {
      type: "run-fold",
      id: `run-fold:${runId}`,
      createdAt: startedAt,
      runId,
      label,
      expanded: false,
      workingSince: startedAt,
    };
  }
  return cachedLiveRunFoldRow;
}

function thinkingRow(
  createdAt: string,
  runId: RunId | null,
  label: string | null,
  waitingOnSubagents: boolean,
  providerStartingLabel: string | undefined,
  providerStartingDriver: string | undefined,
  streamingSource?: ThreadFeedStreamingTextSource,
) {
  if (
    cachedThinkingRow?.createdAt !== createdAt ||
    cachedThinkingRow.runId !== runId ||
    (cachedThinkingRow.label ?? null) !== label ||
    (cachedThinkingRow.waitingOnSubagents ?? false) !== waitingOnSubagents ||
    cachedThinkingRow.providerStartingLabel !== providerStartingLabel ||
    cachedThinkingRow.providerStartingDriver !== providerStartingDriver ||
    cachedThinkingRow.streamingSource?.type !== streamingSource?.type ||
    cachedThinkingRow.streamingSource?.itemId !== streamingSource?.itemId
  ) {
    cachedThinkingRow = {
      type: "thinking",
      id: LIVE_ACTIVITY_ROW_ID,
      createdAt,
      runId,
      ...(label === null ? {} : { label }),
      ...(waitingOnSubagents ? { waitingOnSubagents: true as const } : {}),
      ...(providerStartingLabel === undefined ? {} : { providerStartingLabel }),
      ...(providerStartingLabel === undefined || providerStartingDriver === undefined
        ? {}
        : { providerStartingDriver }),
      ...(streamingSource === undefined ? {} : { streamingSource }),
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
  summarizeRunningCommands: boolean,
  resolve: M,
  locale: string | undefined,
): void {
  if (entry.type !== "activity-group") {
    result.push(entry);
    return;
  }
  const singleActivity = entry.activities.length === 1 ? entry.activities[0] : undefined;
  if (isContextCompactionActivityGroup(entry)) {
    const previous = result.at(-1);
    if (
      previous?.type === "activity-group" &&
      isContextCompactionActivityGroup(previous) &&
      previous.runId === entry.runId &&
      previous.activities[0]?.projectedItem.item.status !== "failed"
    ) {
      result[result.length - 1] = entry;
    } else {
      result.push(entry);
    }
    return;
  }
  if (
    isContextHandoffActivityGroup(entry) ||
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
    cached.summarizeRunningCommands !== summarizeRunningCommands ||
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
      summarizeRunningCommands,
      resolve,
      locale,
    );
    cached = {
      activeRunId,
      isWorking,
      activeTail,
      failedRun,
      windowsHost,
      summarizeRunningCommands,
      locale,
      rows,
    };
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
  summarizeRunningCommands: boolean,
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
      (threadFeedActivityIsVisible(activity) &&
        !turnItemIsWorkspacePreparation(activity.projectedItem.item)) ||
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
      summarizeRunningCommands,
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
    if (!activity.prominent && !severeProviderError) {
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
  summarizeRunningCommands: boolean,
  resolve: M,
  locale: string | undefined,
): void {
  const expanded = expandedWorkGroupIds.has(groupId);
  const latestActiveActivity = latestRunningWork(activities, (activity) =>
    isWorking && activity.lifecycleStatus === "inProgress" && activity.runId === activeRunId
      ? activity.workEntry
      : null,
  );
  const active = latestActiveActivity !== undefined;
  const live = activeTail || active;
  const latestActivity =
    latestActiveActivity ??
    activities.findLast((activity) => activity.projectedItem.item.type !== "notification") ??
    activities.at(-1)!;
  const shimmer = activeTail && (active || latestActivity.status === "success");
  const singleActivity = activities.length === 1 ? latestActivity : null;
  const heading = codexReasoningHeading(latestActivity.projectedItem.item);
  const entries = activities.map((activity) => activity.workEntry);
  const groupSummary = summarizeToolGroup(entries, resolve, locale);
  let thought = "";
  let streamingThoughtItemId: TurnItemId | undefined;
  if (live && !expanded) {
    for (let index = activities.length - 1; index >= 0; index -= 1) {
      const activity = activities[index]!;
      if (activity.workEntry.itemType !== "reasoning") continue;
      const item = activity.projectedItem.item;
      const ownStreamingItemId =
        activity.lifecycleStatus === "inProgress" && item.type === "reasoning" && item.streaming
          ? item.id
          : undefined;
      const preview = formatLiveThoughtPreview(activity.workEntry.detail ?? "");
      if (preview === "") {
        streamingThoughtItemId ??= ownStreamingItemId;
        continue;
      }
      thought = preview;
      streamingThoughtItemId ??= ownStreamingItemId;
      break;
    }
  }
  const command =
    live && !expanded && latestActivity.status !== "failure"
      ? latestActivity.workEntry.command?.trim()
      : undefined;
  const summary = command
    ? summarizeRunningCommands
      ? summarizeRunningCommand(
          command,
          resolve,
          latestActivity.projectedItem.item.type === "command_execution"
            ? latestActivity.projectedItem.item.description
            : undefined,
        )
      : commandPreview(command)
    : live
      ? (expanded || thought || streamingThoughtItemId !== undefined) &&
        latestActivity.workEntry.itemType === "reasoning"
        ? latestActivity.lifecycleStatus === "inProgress"
          ? resolve(msg("Thinking"))
          : resolve(msg("Thought"))
        : liveToolActivitySummary(latestActivity, live, windowsHost, resolve)
      : singleActivity !== null &&
          singleActivity.toolLike &&
          (toolGroupAction(singleActivity.workEntry) !== "edit" ||
            workEntryFileAction(singleActivity.workEntry))
        ? singleToolCallLabel(singleActivity, expanded, resolve, summarizeRunningCommands)
        : singleActivity !== null && !singleActivity.toolLike
          ? singleActivity.workEntry.label
          : groupSummary.summary;
  const id = shimmer ? LIVE_ACTIVITY_ROW_ID : `${live ? "work-live" : "work-toggle"}:${groupId}`;
  // A heading-only thought has no separate body to disclose.
  if (singleActivity !== null && (singleActivity.workEntry.itemType !== "reasoning" || heading)) {
    result.push({
      type: "activity-group",
      id,
      createdAt: singleActivity.createdAt,
      runId: singleActivity.runId,
      activities: [
        { ...singleActivity, live: shimmer, groupStandIn: { groupId, label: heading ?? summary } },
      ],
      // No trailing margin lets Thinking or a growing group replace the row without shifting the feed.
      continuesWorkLog: true,
    });
    return;
  }
  const headerActivities = live ? [latestActivity] : activities;
  const primarySourceActivity = headerActivities.find(
    (activity) => activity.workEntry.toolSource !== undefined,
  );
  const primarySourceKey = primarySourceActivity?.workEntry.toolSource?.key;
  const primarySourceIcon = primarySourceKey
    ? (headerActivities.find(
        (activity) =>
          activity.workEntry.toolSource?.key === primarySourceKey &&
          activity.workEntry.toolIcon !== undefined,
      )?.workEntry.toolIcon ?? primarySourceActivity?.workEntry.toolSource?.icon)
    : undefined;
  const groupToolSurface =
    primarySourceActivity?.workEntry.toolSurface ??
    latestActivity.workEntry.toolSurface ??
    headerActivities.findLast((activity) => activity.workEntry.toolSurface !== undefined)?.workEntry
      .toolSurface;
  const groupToolIcon =
    primarySourceIcon ??
    latestActivity.workEntry.toolIcon ??
    headerActivities.findLast((activity) => activity.workEntry.toolIcon !== undefined)?.workEntry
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
    summary: heading && live ? (expanded ? groupSummary.summary : heading) : summary,
    ...(heading && live && !expanded ? { inlineThought: true } : {}),
    summaryKind: toolGroupSummaryKind(headerActivities.map((activity) => activity.workEntry)),
    subjects: live ? undefined : toolGroupSubjects(entries),
    ...(groupToolSurface ? { toolSurface: groupToolSurface } : {}),
    ...(groupToolIcon ? { toolIcon: groupToolIcon } : {}),
    ...(primarySourceKey ? { toolSourceKey: primarySourceKey } : {}),
    ...(summaryToolIcon ? { summaryToolIcon } : {}),
    ...(thought ? { thought } : {}),
    ...(streamingThoughtItemId !== undefined ? { streamingThoughtItemId } : {}),
    ...(command && latestActivity.projectedItem.item.type === "command_execution"
      ? {
          liveCommand: {
            threadId: latestActivity.projectedItem.sourceThreadId,
            itemId: latestActivity.projectedItem.sourceItemId,
            command,
            ...(latestActivity.projectedItem.item.description !== undefined
              ? { description: latestActivity.projectedItem.item.description }
              : {}),
          },
        }
      : {}),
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
    activities: activities.map((activity) =>
      groupedDetailActivity(
        activity,
        isWorking &&
          activity.id === latestActivity.id &&
          activity.lifecycleStatus === "inProgress" &&
          activity.runId === activeRunId,
      ),
    ),
  });
}

// Rows are memoized on their activity, so an unchanged one keeps its copy between updates.
const groupedDetailActivities = new WeakMap<ThreadFeedActivity, ThreadFeedActivity>();

function groupedDetailActivity(activity: ThreadFeedActivity, live: boolean): ThreadFeedActivity {
  const known = groupedDetailActivities.get(activity);
  if (known?.live === live) return known;
  const detail = { ...activity, groupedToolDetail: true, live };
  groupedDetailActivities.set(activity, detail);
  return detail;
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
  const fileLabel = workEntryFileLabel(activity.workEntry, resolve);
  if (fileLabel) return compactWorkEntryText(fileLabel);
  const presentation = resolveWorkEntryToolPresentation(
    { ...activity.workEntry, toolLifecycleStatus: status },
    undefined,
    resolve,
  );
  if (presentation) return presentation.displayName;
  const description = workEntryCommandDescription(activity.workEntry, resolve);
  if (description) return compactWorkEntryText(description);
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
    readonly resolve?: M;
    /** Keys the caches; text comes from `resolve`. */
    readonly locale?: string;
  },
): ReadonlyArray<ThreadFeedEntry> {
  const anchoredMessages = options?.anchoredMessages ?? [];
  const resolve = options?.resolve ?? mSource;
  const locale = options?.locale;
  const cache = options?.cache;
  const previous = cache?.feedBuild ?? null;
  if (
    previous !== null &&
    previous.rows === visibleTurnItems &&
    anchoredMessages.length === 0 &&
    previous.locale === locale &&
    previous.attempts === options?.attempts &&
    previous.nodes === options?.nodes &&
    previous.restarts.length > 0
  ) {
    return previous.feed;
  }
  const hasAttempts = (options?.attempts?.length ?? 0) > 0;
  let attemptByRootNodeId:
    | Map<OrchestrationV2ExecutionNode["id"], OrchestrationV2RunAttempt>
    | undefined;
  let nodeById: Map<OrchestrationV2ExecutionNode["id"], OrchestrationV2ExecutionNode> | undefined;
  const resolveAttemptId = (item: OrchestrationV2TurnItem): RunAttemptId | null => {
    if (!hasAttempts || item.nodeId === null || item.runId === null) return null;
    if (attemptByRootNodeId === undefined) {
      attemptByRootNodeId = new Map();
      for (const attempt of options?.attempts ?? []) {
        attemptByRootNodeId.set(attempt.rootNodeId, attempt);
      }
      nodeById = new Map();
      for (const node of options?.nodes ?? []) {
        nodeById.set(node.id, node);
      }
    }
    const firstAttempt = attemptByRootNodeId.get(item.nodeId);
    if (firstAttempt?.runId === item.runId) return firstAttempt.id;
    let node = nodeById!.get(item.nodeId);
    if (node === undefined) return null;
    const firstRootAttempt = attemptByRootNodeId.get(node.rootNodeId);
    if (firstRootAttempt?.runId === item.runId) return firstRootAttempt.id;
    let nodeId = node.parentNodeId;
    if (nodeId === null) return null;
    const visited = new Set<OrchestrationV2ExecutionNode["id"]>([item.nodeId]);
    while (nodeId !== null && !visited.has(nodeId)) {
      visited.add(nodeId);
      const directAttempt = attemptByRootNodeId.get(nodeId);
      if (directAttempt?.runId === item.runId) return directAttempt.id;
      node = nodeById!.get(nodeId);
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
  // A stopped compaction's own row already says it stopped. A `/compact` run stopped
  // before its provider started has no such row, so it keeps the interrupted one.
  const compactPromptRunIds = new Set<RunId>();
  const compactedRunIds = new Set<RunId>();
  for (let i = 0; i < visibleTurnItems.length; i += 1) {
    const item = visibleTurnItems[i]!.item;
    if (item.type === "user_input_request" && item.questionAnswer) {
      foldedAnswerRunIdByMessageId.set(`async-answer:${item.questionAnswer.requestId}`, item.runId);
    } else if (item.type === "subagent" && item.origin === "app_owned" && item.runId !== null) {
      const children = delegatedChildrenByRun.get(item.runId);
      if (children !== undefined) children.add(item.subagentId);
      else delegatedChildrenByRun.set(item.runId, new Set([item.subagentId]));
    } else if (
      item.type === "user_message" &&
      item.runId !== null &&
      item.attachments.length === 0 &&
      isCompactionCommandMessage({ role: "user", text: item.text, attachments: item.attachments })
    ) {
      compactPromptRunIds.add(item.runId);
    } else if (item.type === "compaction" && item.runId !== null) {
      compactedRunIds.add(item.runId);
    }
  }

  let restartIndex = -1;
  if (
    previous !== null &&
    anchoredMessages.length === 0 &&
    previous.locale === locale &&
    previous.attempts === options?.attempts &&
    nodesKeepAttempts(previous.nodes, options?.nodes, previous.rows) &&
    mapsEqual(previous.foldedAnswerRunIdByMessageId, foldedAnswerRunIdByMessageId) &&
    setMapsEqual(previous.delegatedChildrenByRun, delegatedChildrenByRun)
  ) {
    const firstChanged =
      getProjectionArrayReplacementIndex(previous.rows, visibleTurnItems) ??
      firstChangedIndex(previous.rows, visibleTurnItems);
    restartIndex = previous.restarts.length - 1;
    while (restartIndex >= 0 && previous.restarts[restartIndex]!.row > firstChanged) {
      restartIndex -= 1;
    }
  }
  // Unchanged rows rebuild the same feed; returning it keeps the screen's props equal.
  if (restartIndex !== -1 && previous!.rows === visibleTurnItems) {
    cache!.feedBuild = { ...previous!, nodes: options?.nodes };
    return previous!.feed;
  }
  const restart = restartIndex === -1 ? null : previous!.restarts[restartIndex]!;
  const prefix = restart === null ? [] : previous!.feed.slice(0, restart.feedLength);
  const restarts = restart === null ? [] : previous!.restarts.slice(0, restartIndex + 1);

  const entries: RawThreadFeedEntry[] = [];
  const entryRows: number[] = [];
  for (let index = restart?.row ?? 0; index < visibleTurnItems.length; index += 1) {
    const row: ThreadHistoryRow = visibleTurnItems[index]!;
    const item = row.item;
    if (turnItemIsWorkspacePreparation(item) && !item.deferredWork && !row.workAnchorId) continue;
    if (item.type === "todo_list" || item.type === "checkpoint") continue;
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
    const cached = projectedEntriesCache.get(row);
    if (cached?.attemptId === attemptId && cached.locale === locale) {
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
        itemId: item.id,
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
    const homeWidgetId =
      item.type === "dynamic_tool" && item.status === "completed"
        ? homeWidgetIdFromToolItem(item)
        : undefined;
    if (homeWidgetId !== undefined) {
      const entry: RawThreadFeedEntry = {
        type: "home-widget",
        id: `home-widget:${row.visibility}:${row.sourceThreadId}:${row.sourceItemId}`,
        historyEndOrdinal: item.ordinal,
        createdAt,
        runId: item.runId,
        widgetId: homeWidgetId,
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
        itemId: item.id,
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
          ...(item.type === "assistant_message" && item.mediaSizes
            ? { mediaSizes: item.mediaSizes }
            : {}),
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
    const activity = toFeedActivity(row, attemptId, resolve, locale);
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
    projectedEntriesCache.set(row, { attemptId, locale, entries: rowEntries });
    for (const entry of rowEntries) {
      entries.push(entry);
      entryRows.push(index);
    }
  }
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
  if (anchoredMessages.length > 0) {
    const retainedMessageIds = new Set(foldedAnswerRunIdByMessageId.keys());
    for (const entry of entries) {
      if (entry.type === "message") retainedMessageIds.add(entry.id);
    }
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
  }
  const grouped = groupAdjacentActivities(
    entries,
    delegatedChildrenByRun,
    options?.attempts?.findLast((attempt) => attempt.status === "running")?.id,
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

function commandPreview(command: string) {
  return truncate(commandDisplayText(command), 200);
}

function canSummarizeCommand(row: ThreadFeedActivity) {
  return (
    row.status !== "failure" &&
    (row.lifecycleStatus === "completed" || (row.live && row.lifecycleStatus === "inProgress"))
  );
}

export function workRowCommandSummaryTarget(row: ThreadFeedActivity, environmentId: EnvironmentId) {
  const item = row.projectedItem.item;
  if (
    item.type !== "command_execution" ||
    !canSummarizeCommand(row) ||
    toolGroupAction(row.workEntry) === "read"
  )
    return null;
  return {
    command: item.input,
    description: item.description,
    environmentId,
    threadId: row.projectedItem.sourceThreadId,
    itemId: row.projectedItem.sourceItemId,
  };
}

export function workRowCommandLabel(
  row: ThreadFeedActivity,
  options?: {
    readonly summarize?: boolean;
    readonly expanded?: boolean;
    readonly modelSummary?: string | null;
    readonly resolve?: M;
  },
) {
  const item = row.projectedItem.item;
  const command = row.workEntry.command?.trim();
  if (
    !options?.expanded &&
    command &&
    item.type === "command_execution" &&
    toolGroupAction(row.workEntry) !== "read"
  ) {
    if (options?.summarize === false || !canSummarizeCommand(row)) return commandPreview(command);
    return summarizeRunningCommand(
      command,
      options?.resolve ?? mSource,
      options?.modelSummary ?? item.description,
      item.status === "completed",
    );
  }
  const liveCommand =
    row.groupedToolDetail && row.lifecycleStatus === "inProgress" ? command : undefined;
  return liveCommand ? commandPreview(liveCommand) : row.groupStandIn?.label;
}
