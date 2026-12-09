import * as DateTime from "effect/DateTime";
import { msg, plural, part } from "gt-react";
import {
  isThinReply,
  selectRetainedTurnFoldAssistantIds,
  turnItemFoldReplyEntry,
  type TurnFoldReplyEntry,
} from "@t3tools/client-runtime/turn-fold-replies";
import {
  worktreeSetupAgentStarted,
  worktreeSetupSettledTurn,
} from "@t3tools/client-runtime/worktree-setup";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import { changedFileTotals } from "@t3tools/client-runtime/state/thread-repositories";
import { isLiveSubagentTurnItem } from "@t3tools/client-runtime/state/subagentRuntime";
import * as Equal from "effect/Equal";
import { shallow } from "zustand/vanilla/shallow";
import { claudeResumeCompactionAge } from "@t3tools/shared/claudeCompaction";
import {
  IDLE_COMPACTING_LABELS,
  IDLE_COMPACTION_TITLES,
} from "@t3tools/client-runtime/user-message";
import type { HandoffTimelineRun } from "@t3tools/client-runtime/handoff";
import { renderCodexDirectivesForCopy } from "~/markdown/markdownText";
import {
  commandDisplayText,
  commandProgramName,
} from "@t3tools/client-runtime/work-log/command-label";
import {
  commandlessCommandLabel,
  formatSystemNoticeDisplayText,
  genericCommandStatusLabel,
  isDuplicateFailureMessage,
  liveActivityToolStatus,
  normalizeCompactToolLabel,
  resolveWorkEntryToolPresentation,
  summarizeToolGroup,
  toolGroupAction,
  toolGroupSummaryKind,
  contextCompactionTokenCounts,
  workEntriesViewedImages,
  type ToolGroupSummaryKind,
  type ViewedImage,
  liveThoughtLine,
  workEntryHiddenByToolCallVisibility,
  workEntryIsFoldableTrailingActivity,
} from "@t3tools/client-runtime/work-log/presentation";
import {
  deriveRevertTurnCountByUserMessageId,
  isStreamingMessageTextUpdate,
  isStreamingTurnItemTextUpdate,
  timelineEntryIsPersistentResourceCard,
  workEntryDisplayIndicatesToolFailure,
  workEntryIndicatesToolSuccess,
  workEntryIndicatesToolNeutralStatus,
  workLogEntryIsToolLike,
  type TimelineEntry,
  type WorkLogEntry,
} from "../../session-logic";
import { type ChatMessage, type ProposedPlan, type TurnDiffSummary } from "../../types";
import {
  idleCompactionOf,
  isCompactionCommandMessage,
  isOrchestrationV2WorkActive,
  type MessageId,
  type OrchestrationV2IdleCompaction,
  type OrchestrationV2Notification,
  type WorktreeSetupSnapshot,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
  type RunAttemptId,
  type RuntimeRequestId,
  RunId,
  type ScheduledTaskId,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import type { ThreadRunSummary } from "@t3tools/client-runtime/state/shell";
import type { ThreadHistoryGapSeam } from "@t3tools/client-runtime/state/threads";
import type { ToolCallVisibility } from "@t3tools/contracts/settings";
import { resolveT3McpToolDefinition } from "@t3tools/shared/t3McpToolPresentation";
import { commandRunsTests, compactDynamicToolOutput } from "@t3tools/shared/toolOutput";
import { htmlRenderReferencesEqual, type HtmlRenderReference } from "@t3tools/shared/htmlRender";
import { mcpAppReferencesEqual, type McpAppReference } from "@t3tools/shared/mcpApp";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { formatWorkspaceRelativePath } from "../../filePathDisplay";
import { m, type MessageResolver } from "../../i18n/messages";
import { collectToolFilePaths } from "@t3tools/shared/toolActivity";
import {
  dynamicToolTitle,
  formatReadToolLabel,
  formatSearchToolLabel,
} from "@t3tools/shared/toolActivityCopy";
import { isHostPath } from "@t3tools/shared/path";
import { formatTokens } from "@t3tools/shared/usageFormat";
import { formatWorkingDuration } from "./TimelineWorkGroupRows.logic";
import {
  EMPTY_SLASH_COMMAND_CATALOG,
  parseSlashCommandMessage,
  type SlashCommandCatalog,
  type SlashCommandMessage,
  type SlashCommandState,
} from "./timelineSlashCommands";

export function timelineEntryRunId(entry: TimelineEntry): RunId | null {
  if (entry.kind === "message") {
    return entry.message.role === "assistant" ? (entry.message.runId ?? null) : null;
  }
  if (entry.kind === "proposed-plan") {
    return entry.proposedPlan.runId;
  }
  if (entry.kind === "html-render" || entry.kind === "mcp-app" || entry.kind === "sent-message") {
    return entry.runId;
  }
  return entry.kind === "work" ? (entry.entry.runId ?? null) : null;
}

function workEntryIsActiveTurnActivity(entry: WorkLogEntry): boolean {
  return (
    entry.toolLifecycleStatus === "inProgress" ||
    (entry.toolLifecycleStatus === undefined &&
      (entry.sourceActivityKind === "task.progress" || workLogEntryIsToolLike(entry)))
  );
}

// Undefined leaves the label to the row, which knows the workspace root to shorten paths with.
function singleToolCallLabel(entry: WorkLogEntry, resolve: MessageResolver): string | undefined {
  if (entry.itemType === "reasoning") {
    return entry.detail?.trim().replace(/\s+/g, " ") || resolve(msg("Thought"));
  }
  const toolPresentation = resolveWorkEntryToolPresentation(entry, "completed", resolve);
  if (toolPresentation) return toolPresentation.displayName;
  const item = entry.structuredPayload;
  const title =
    item?.type === "dynamic_tool"
      ? dynamicToolTitle(item.toolName, item.input, item.title, resolve)
      : null;
  if (title) return title;
  if (entry.itemType === "web_search") return entry.toolTitle ?? resolve(msg("Web search"));
  return undefined;
}

function workEntryToolDataRecord(entry: WorkLogEntry): Record<string, unknown> | undefined {
  return entry.toolData !== null &&
    typeof entry.toolData === "object" &&
    !Array.isArray(entry.toolData)
    ? (entry.toolData as Record<string, unknown>)
    : undefined;
}

function workEntryReadRawPaths(entry: WorkLogEntry): readonly string[] {
  const fromChanged = entry.changedFiles ?? [];
  if (fromChanged.length > 0) return fromChanged;
  const structured = entry.structuredPayload;
  if (structured?.type === "dynamic_tool") {
    const structuredPaths = collectToolFilePaths({ input: structured.input });
    if (structuredPaths.length > 0) return structuredPaths;
  }
  return collectToolFilePaths(workEntryToolDataRecord(entry));
}

function workEntryReadPaths(entry: WorkLogEntry, workspaceRoot: string | undefined): string[] {
  return workEntryReadRawPaths(entry).map((filePath) =>
    formatWorkspaceRelativePath(filePath, workspaceRoot),
  );
}

/** Components pass `useMessages()` so the label follows a language switch. */
export function workEntryDisplayLabel(
  entry: WorkLogEntry,
  workspaceRoot: string | undefined,
  resolve: MessageResolver = m,
) {
  if (entry.itemType === "system_notice") {
    const item = entry.projectedItem?.item ?? entry.structuredPayload;
    return formatSystemNoticeDisplayText(
      entry.label,
      item?.type === "system_notice" ? item.mcpSignIn : undefined,
    );
  }
  if (entry.itemType === "reasoning" || entry.tone === "thinking") {
    const thought = entry.detail?.trim().replace(/\s+/g, " ");
    return thought || entry.label;
  }
  const toolPresentation = resolveWorkEntryToolPresentation(entry, undefined, resolve);
  if (toolPresentation) return toolPresentation.displayName;
  if (entry.command?.trim()) return commandDisplayText(entry.command);
  const commandless = commandlessCommandLabel(
    entry,
    liveActivityToolStatus(entry.toolLifecycleStatus, false),
    resolve,
  );
  if (commandless) return commandless;
  const action = toolGroupAction(entry);
  const isSearch = action === "file-search" || action === "code-search" || action === "search";
  if (isSearch) {
    const searchLabel =
      entry.itemType === "file_search"
        ? entry.label
        : formatSearchToolLabel(workEntryToolDataRecord(entry), resolve);
    if (searchLabel) return searchLabel;
  }
  const readPaths = action === "read" ? workEntryReadPaths(entry, workspaceRoot) : [];
  if (action === "read" && readPaths[0]) {
    return formatReadToolLabel(readPaths[0], readPaths.length - 1, resolve);
  }
  const providerRetry =
    entry.projectedItem?.item.type === "error" && entry.projectedItem.item.retry !== undefined;
  const item = entry.structuredPayload;
  const title =
    item?.type === "dynamic_tool"
      ? dynamicToolTitle(item.toolName, item.input, item.title, resolve)
      : null;
  if (title) return title;
  const compactDetail = entry.detail?.trim();
  const detailIsSearchOutput = isSearch && /[\r\n]/.test(compactDetail ?? "");
  if (compactDetail && !providerRetry && action !== "read" && !detailIsSearchOutput) {
    return compactDetail;
  }
  const [firstPath] = entry.changedFiles ?? [];
  if (firstPath) {
    const path = formatWorkspaceRelativePath(firstPath, workspaceRoot);
    return entry.changedFiles!.length === 1
      ? path
      : resolve(
          msg`${plural(
            { count: entry.changedFiles!.length - 1 },
            {
              one: part`${{ path }} +${{ count: entry.changedFiles!.length - 1 }} more`,
              other: part`${{ path }} +${{ count: entry.changedFiles!.length - 1 }} more`,
            },
          )}`,
        );
  }
  if (action === "read" && !entry.viewedImagePath) {
    return resolve(msg("Read file"));
  }
  const heading = normalizeCompactToolLabel(entry.toolTitle || entry.label);
  return `${heading.charAt(0).toUpperCase()}${heading.slice(1)}`;
}

export function workEntryReadOutput(
  entry: Pick<
    WorkLogEntry,
    "changedFiles" | "detail" | "viewedImagePath" | "structuredPayload" | "toolData"
  >,
  workspaceRoot: string | undefined,
): string | null {
  const paths = [
    ...new Set(
      workEntryReadRawPaths(entry as WorkLogEntry)
        .map((path) => {
          const trimmed = path.trim().replaceAll("\\", "/");
          if (!workspaceRoot || isHostPath(trimmed)) {
            return trimmed;
          }
          const root = workspaceRoot.replaceAll("\\", "/").replace(/\/+$/, "");
          const relative = trimmed.replace(/^\.\//, "").replace(/^\/+/, "");
          return `${root}/${relative}`;
        })
        .filter((path) => path.length > 0),
    ),
  ];
  if (paths.length > 0) {
    return paths.join("\n");
  }
  return null;
}

/** Components pass `useMessages()` so the label follows a language switch. */
export function liveWorkEntryLabel(
  entry: WorkLogEntry,
  workspaceRoot: string | undefined,
  active: boolean,
  resolve: MessageResolver = m,
  windowsHost = false,
) {
  const status = liveActivityToolStatus(entry.toolLifecycleStatus, active);
  if (entry.itemType === "reasoning") {
    return (
      entry.detail?.trim().replace(/\s+/g, " ") ||
      (status === "inProgress" ? resolve(msg("Thinking")) : resolve(msg("Thought")))
    );
  }
  const toolPresentation = resolveWorkEntryToolPresentation(
    { ...entry, toolLifecycleStatus: status },
    undefined,
    resolve,
  );
  if (toolPresentation) return toolPresentation.displayName;
  const command = entry.command?.trim();
  if (command) {
    const program = commandProgramName(command, windowsHost);
    if (program == null) {
      return genericCommandStatusLabel(status, resolve);
    }
    return resolve(
      status === "inProgress"
        ? msg`Running ${{ program }}`
        : status === "failed"
          ? msg`Failed ${{ program }}`
          : status === "declined"
            ? msg`Declined ${{ program }}`
            : status === "stopped"
              ? msg`Stopped ${{ program }}`
              : msg`Ran ${{ program }}`,
    );
  }
  return (
    commandlessCommandLabel(entry, status, resolve) ??
    workEntryDisplayLabel(entry, workspaceRoot, resolve)
  );
}

export function workEntryIsVisibleInGroup(
  entry: WorkLogEntry,
  expandedToolGroupEntry = false,
): boolean {
  if (entry.itemType === "reasoning") {
    return Boolean(
      entry.detail?.trim() ||
      (entry.projectedItem?.item.type === "reasoning" &&
        entry.projectedItem.item.textOmitted === true),
    );
  }
  return (
    (expandedToolGroupEntry &&
      (entry.toolLifecycleStatus === "inProgress" ||
        entry.sourceActivityKind === "task.progress")) ||
    entry.toolLifecycleStatus === "stopped" ||
    !workEntryIndicatesToolNeutralStatus(entry)
  );
}
const TIMELINE_MINIMAP_ITEM_SPACING = 8;
export const TIMELINE_MINIMAP_MIN_ITEMS = 2;
export const TIMELINE_MINIMAP_TARGET_OFFSET = 24;
// Relative to the timeline, not the viewport, so an open terminal shrinks the rail and
// endpoint previews (centered on their strip) still fit above and below it.
const TIMELINE_MINIMAP_MAX_HEIGHT_CSS = "max(4rem, calc(100% - 14.75rem))";
const TIMELINE_MINIMAP_PERSISTENT_GUTTER = 48;

export interface WorkGroupScrollAnchor {
  readonly entryId: string;
  readonly offset: number;
}

export function resolveWorkGroupScrollIndex(
  entries: ReadonlyArray<{ readonly id: string }>,
  anchor: WorkGroupScrollAnchor | undefined,
): { index: number; viewOffset: number } | undefined {
  if (!anchor) return undefined;
  const index = entries.findIndex((entry) => entry.id === anchor.entryId);
  return index < 0 ? undefined : { index, viewOffset: -anchor.offset };
}

export function shouldFollowWorkGroupAppend(
  previous: ReadonlyArray<{ readonly id: string }>,
  entries: ReadonlyArray<{ readonly id: string }>,
  distanceFromEnd: number,
): boolean {
  return (
    previous.length > 0 &&
    entries.length > previous.length &&
    distanceFromEnd <= 1 &&
    previous.every((entry, index) => entry.id === entries[index]?.id)
  );
}

interface TimelineEndState {
  readonly isAtEnd?: boolean;
  readonly isNearEnd?: boolean;
  readonly contentLength?: number;
  readonly scroll?: number;
  readonly scrollLength?: number;
}

// Streaming can briefly unset isAtEnd; re-arm near the content bottom.
const TIMELINE_FOLLOW_REARM_THRESHOLD_PX = 40;

export function resolveTimelineIsAtEnd(state: TimelineEndState | undefined): boolean | undefined {
  if (!state) {
    return undefined;
  }
  const { contentLength, scroll, scrollLength } = state;
  if (contentLength === undefined || scroll === undefined || scrollLength === undefined) {
    return state.isAtEnd;
  }
  // LegendList double-subtracts the composer inset, so its isAtEnd is only a fallback.
  return contentLength - scroll - scrollLength <= TIMELINE_FOLLOW_REARM_THRESHOLD_PX;
}

export function resolveTimelineMinimapHeightStyle(itemCount: number): string {
  const naturalHeight = Math.max(1, (itemCount - 1) * TIMELINE_MINIMAP_ITEM_SPACING);
  return `min(${naturalHeight}px, ${TIMELINE_MINIMAP_MAX_HEIGHT_CSS})`;
}

export function resolveTimelineMinimapTopPercent(index: number, itemCount: number): number {
  if (itemCount <= 1) {
    return 0;
  }
  return (Math.max(0, Math.min(index, itemCount - 1)) / (itemCount - 1)) * 100;
}

// Strips are 2px tall; centers 4px apart or closer merge into one bar once layout
// rounds their positions.
const TIMELINE_MINIMAP_MIN_MARK_SPACING = 5;

/** Strips that fit the measured rail; past that, neighbouring items share one. */
export function resolveTimelineMinimapMarkCount(itemCount: number, railHeight: number): number {
  if (railHeight <= 0) return itemCount;
  const capacity = Math.floor(railHeight / TIMELINE_MINIMAP_MIN_MARK_SPACING) + 1;
  return Math.min(itemCount, Math.max(2, capacity));
}

/** The strip nearest the item's own position on the rail. */
export function resolveTimelineMinimapMarkIndex(
  itemIndex: number,
  itemCount: number,
  markCount: number,
): number {
  if (markCount >= itemCount) return itemIndex;
  return Math.round((itemIndex / (itemCount - 1)) * (markCount - 1));
}

export function resolveTimelineMinimapIndexFromPointer(input: {
  readonly itemCount: number;
  readonly railTop: number;
  readonly railHeight: number;
  readonly pointerY: number;
}): number | null {
  if (input.itemCount <= 0 || input.railHeight <= 0) {
    return null;
  }
  if (input.itemCount === 1) {
    return 0;
  }

  const progress = Math.max(0, Math.min(1, (input.pointerY - input.railTop) / input.railHeight));
  return Math.max(0, Math.min(input.itemCount - 1, Math.round(progress * (input.itemCount - 1))));
}

/** Recheck the rendered buffer: LegendList's unbuffered range can lag during scrolling. */
export function resolveTimelineMinimapVisibleRange(state: {
  readonly startBuffered: number | null | undefined;
  readonly endBuffered: number | null | undefined;
  readonly scroll: number;
  readonly scrollLength: number;
  readonly positionAtIndex: (index: number) => number | undefined;
  readonly sizeAtIndex: (index: number) => number | undefined;
}) {
  let start: number | null = null;
  let end: number | null = null;
  if (state.startBuffered == null || state.endBuffered == null || state.startBuffered < 0) {
    return { start, end };
  }
  const bottom = state.scroll + state.scrollLength;
  for (let index = state.startBuffered; index <= state.endBuffered; index += 1) {
    const top = state.positionAtIndex(index);
    const height = state.sizeAtIndex(index);
    if (
      top != null &&
      Number.isFinite(top) &&
      top < bottom &&
      top + Math.max(1, height != null && Number.isFinite(height) ? height : 1) > state.scroll
    ) {
      start ??= index;
      end = index;
    }
  }
  return { start, end };
}

/** A turn spans its user message up to the next one, so a long reply keeps its strip lit. */
export function isTimelineMinimapTurnVisible(
  turnStartRowIndex: number,
  nextTurnStartRowIndex: number | undefined,
  visibleStart: number | null | undefined,
  visibleEnd: number | null | undefined,
): boolean {
  return (
    visibleStart != null &&
    visibleEnd != null &&
    turnStartRowIndex <= visibleEnd &&
    (nextTurnStartRowIndex === undefined || nextTurnStartRowIndex > visibleStart)
  );
}

export function resolveTimelineMinimapCurrentIndex(input: {
  readonly visibleStart: number | null | undefined;
  readonly visibleEnd: number | null | undefined;
  readonly rowIndices: ReadonlyArray<number>;
}): number | null {
  if (input.visibleStart == null || input.visibleEnd == null) {
    return null;
  }
  let precedingIndex: number | null = null;
  for (const [index, rowIndex] of input.rowIndices.entries()) {
    if (rowIndex >= input.visibleStart) {
      // Prefer the first visible user message, otherwise the turn being read.
      return rowIndex <= input.visibleEnd ? index : precedingIndex;
    }
    precedingIndex = index;
  }
  return precedingIndex;
}

export function resolveTimelineMinimapHasPersistentGutter(sideGutter: number): boolean {
  return sideGutter >= TIMELINE_MINIMAP_PERSISTENT_GUTTER;
}

const TIMELINE_MINIMAP_HIT_STRIP_LEFT = 32;
const TIMELINE_MINIMAP_HIT_STRIP_MAX_WIDTH = 40;
const TIMELINE_MINIMAP_NAVIGATION_REACH = 14;

export function resolveTimelineMinimapHitStrip(measuredSideGutter: number) {
  const sideGutter = Number.isFinite(measuredSideGutter)
    ? Math.max(0, Math.floor(measuredSideGutter))
    : 0;
  if (sideGutter < TIMELINE_MINIMAP_HIT_STRIP_LEFT + TIMELINE_MINIMAP_NAVIGATION_REACH) {
    // Keep a hover target in the gutter, to the left of the sidebar restore handle.
    return { left: 0, width: Math.min(8, sideGutter) };
  }
  return {
    left: TIMELINE_MINIMAP_HIT_STRIP_LEFT,
    width: Math.min(
      TIMELINE_MINIMAP_HIT_STRIP_MAX_WIDTH,
      sideGutter - TIMELINE_MINIMAP_HIT_STRIP_LEFT,
    ),
  };
}

export function resolveTimelineMinimapNavigationInteractive(collapsedWidth: number): boolean {
  return collapsedWidth >= TIMELINE_MINIMAP_NAVIGATION_REACH;
}

function computeElapsedMs(startIso: string, endIso: string): number | null {
  const start = Date.parse(startIso);
  const end = Date.parse(endIso);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.max(0, end - start);
}

function maxIsoTimestamp(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (!Number.isFinite(aMs)) return b;
  if (!Number.isFinite(bMs)) return a;
  return bMs > aMs ? b : a;
}

function minIsoTimestamp(a: string | null, b: string | null): string | null {
  return a === null || b === null ? (a ?? b) : maxIsoTimestamp(a, b) === a ? b : a;
}

function runFirstAttemptStartedAt(
  entries: ReadonlyArray<TimelineEntry>,
  runId: RunId | null,
): string | null {
  let first: DateTime.Utc | null = null;
  for (const entry of entries) {
    const startedAt = entry.attempt?.runId === runId ? entry.attempt.startedAt : null;
    if (startedAt != null && (first === null || DateTime.isLessThan(startedAt, first))) {
      first = startedAt;
    }
  }
  return first === null ? null : DateTime.formatIso(first);
}

export type TimelineLatestRun = Pick<
  ThreadRunSummary,
  "runId" | "status" | "startedAt" | "completedAt" | "turnEnded"
> &
  Partial<Pick<ThreadRunSummary, "requestedAt" | "preparedWorktree">>;

/** A run that prepared a worktree worked from its send: setup is part of its turn. */
function preparedRunStartedAt(run: TimelineLatestRun | null | undefined): string | null {
  return run?.preparedWorktree === true ? (run.requestedAt ?? null) : null;
}

const LIVE_ACTIVITY_ROW_ID = "live-activity-row";

export type MessagesTimelineRow = MessagesTimelineRowContent & {
  readonly continuesWorkLog?: boolean;
  readonly superseded?: boolean;
  /** A user prompt followed directly by another prompt sits in the same prompt stack. */
  readonly continuesPromptStack?: boolean;
  /** A work row or closed fold directly above a prompt keeps a full turn gap below it. */
  readonly precedesPrompt?: boolean;
  readonly historyEndOrdinal?: number | undefined;
  /** A closed fold, or a turn's closing row above one, that the next turn sits a turn gap below. */
  readonly endsTurn?: boolean;
};

export function timelineRowHistoryEndOrdinal(row: MessagesTimelineRow): number | undefined {
  switch (row.kind) {
    case "message":
      return row.projectedItem?.item.ordinal;
    case "event":
      return row.subagents?.at(-1)?.item.ordinal ?? row.projectedItem.item.ordinal;
    case "work":
    case "work-live":
      return row.groupedEntries.findLast((entry) => entry.projectedItem)?.projectedItem?.item
        .ordinal;
    default:
      return row.historyEndOrdinal;
  }
}

function timelineEntryHistoryOrdinal(entry: TimelineEntry | undefined): number | undefined {
  if (entry?.kind === "work") return entry.entry.projectedItem?.item.ordinal;
  if (entry?.kind === "message" || entry?.kind === "event") {
    return entry.projectedItem?.item.ordinal;
  }
  return entry?.historyOrdinal;
}

type MessagesTimelineRowContent =
  | {
      kind: "background-activity";
      id: string;
      createdAt: string | null;
      runIds: readonly RunId[];
      updateCount: number;
      updates: readonly OrchestrationV2Notification[];
      /** The task of each folded scheduled run, in order. */
      automations: readonly ScheduledTaskId[];
      active: boolean;
      expanded: boolean;
      /** The rows this fold shows only while open, in order. Empty while it is closed. */
      revealedRowIds: readonly string[];
      /** The first line of the answer the closed fold hides once something follows it. */
      foldedAnswer?: string;
    }
  | {
      kind: "worktree-setup";
      id: string;
      createdAt: string | null;
      snapshot: WorktreeSetupSnapshot;
      embedded?: boolean;
    }
  | {
      kind: "work";
      id: string;
      createdAt: string;
      groupedEntries: WorkLogEntry[];
      isExpandedToolGroup: boolean;
      displayLabel?: string;
    }
  | {
      kind: "work-live";
      id: string;
      createdAt: string;
      entry: WorkLogEntry;
      groupedEntries: WorkLogEntry[];
      groupId: string;
      expanded: boolean;
      active: boolean;
      thought?: WorkLogEntry;
    }
  | {
      kind: "working";
      id: string;
      createdAt: string | null;
      /** The running turn's live work, drawn under the bar instead of as rows. */
      window?: WorkingWindow;
      /** A running compaction owns the working row, so its divider appears only once it ends. */
      compacting?: true;
    }
  | {
      kind: "thinking";
      id: string;
      createdAt: string | null;
      /** Replaces "Thinking" while the run has done nothing since launching children that still run. */
      label?: string;
      groupId?: string;
      expanded?: boolean;
    }
  | {
      kind: "work-toggle";
      id: string;
      createdAt: string;
      runId?: RunId | null;
      groupId: string;
      hiddenCount: number;
      expanded: boolean;
      summary: string;
      summaryKind: ToolGroupSummaryKind;
      toolSurface?: WorkLogEntry["toolSurface"];
      toolIcon?: WorkLogEntry["toolIcon"];
      /** The group's tool source, so a client can show an icon the provider didn't send. */
      toolSourceKey?: string;
      hasFailure: boolean;
    }
  | {
      /** Images the agent opened in the tool group above, kept visible while the group is collapsed. */
      kind: "viewed-images";
      id: string;
      createdAt: string;
      runId?: RunId | null;
      /** Anchor entry id of the tool group that produced these images. */
      groupAnchorEntryId?: string;
      images: ReadonlyArray<ViewedImage>;
    }
  | {
      kind: "turn-fold";
      deferredWorkItemIds?: ReadonlyArray<string>;
      id: string;
      createdAt: string;
      runId: RunId;
      label: string;
      ending: TurnFoldEnding;
      diff: DiffLineStat | null;
      expanded: boolean;
      /** False when the fold holds only what its ending line already says. */
      foldable: boolean;
      failureMessage: string | null;
      noticeMessage: string | null;
      resetAt: string | null;
    }
  | {
      kind: "attempt-fold";
      deferredWorkItemIds?: ReadonlyArray<string>;
      id: string;
      createdAt: string;
      runId: RunId;
      attemptId: RunAttemptId;
      label: string;
      expanded: boolean;
    }
  | {
      kind: "context-compaction";
      id: string;
      createdAt: string;
      label: string;
      tokenCounts: ReturnType<typeof contextCompactionTokenCounts>;
      active: boolean;
      /** Replaces "Context compacted" when T3 Code compacted without being asked. */
      title?: string;
      /** The compaction finished, so `title` names it. */
      compacted?: true;
      failed?: true;
      /** The provider's reason, when a failed compaction gave one. */
      failure?: string;
    }
  | {
      kind: "message";
      id: string;
      createdAt: string;
      message: ChatMessage;
      projectedItem?: OrchestrationV2ProjectedTurnItem;
      switchHandoff?: Extract<OrchestrationV2ProjectedTurnItem["item"], { type: "handoff" }>;
      showAssistantMeta: boolean;
      /** The footer moved to an assistant-meta row below trailing rows of this run. */
      assistantMetaBelow?: boolean;
      suppressEmptyResponse?: boolean;
      showAssistantCopyButton: boolean;
      assistantCopyStreaming: boolean;
      revertTurnCount?: number | undefined;
      /** Another of your messages follows directly, so the two sit closer together. */
      groupedWithNext?: boolean;
      /** Another of your messages sits directly above, so the joined corners tighten. */
      groupedWithPrevious?: boolean;
      /** A prompt that opens with a provider command. A standalone one renders as a work row. */
      command?: TimelineSlashCommand | undefined;
    }
  | {
      kind: "assistant-meta";
      projectedItem?: OrchestrationV2ProjectedTurnItem;
      id: string;
      createdAt: string;
      message: ChatMessage;
      showAssistantCopyButton: boolean;
      assistantCopyStreaming: boolean;
    }
  | {
      kind: "event";
      id: string;
      createdAt: string;
      projectedItem: OrchestrationV2ProjectedTurnItem;
      subagents?: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
      resourceSummary?: boolean;
    }
  | {
      kind: "proposed-plan";
      id: string;
      createdAt: string;
      proposedPlan: ProposedPlan;
    }
  | {
      kind: "html-render";
      id: string;
      createdAt: string;
      htmlRender: HtmlRenderReference;
    }
  | {
      kind: "sent-message";
      id: string;
      createdAt: string;
      text: string;
    }
  | {
      kind: "mcp-app";
      id: string;
      createdAt: string;
      sourceThreadId: ThreadId;
      itemId: TurnItemId;
      revision: string;
      mcpApp: McpAppReference;
    };

export interface TimelineSlashCommand extends SlashCommandMessage {
  readonly state: SlashCommandState;
  /** What the provider reported, such as a compaction's token counts. */
  readonly result: string | null;
}

export interface StableMessagesTimelineRowsState {
  byId: Map<string, MessagesTimelineRow>;
  result: MessagesTimelineRow[];
}

function workGroupId(timelineEntryId: string): string {
  return `work-group:${timelineEntryId}`;
}

function expandedWorkGroupRow(
  groupId: string,
  createdAt: string,
  groupedEntries: WorkLogEntry[],
): Extract<MessagesTimelineRow, { kind: "work" }> {
  return {
    kind: "work",
    id: `${groupId}:details`,
    createdAt,
    groupedEntries,
    isExpandedToolGroup: true,
  };
}

function viewedImagesRows(
  groupId: string,
  createdAt: string,
  groupedEntries: ReadonlyArray<WorkLogEntry>,
  groupAnchorEntryId: string,
  runId: RunId | null,
): Array<Extract<MessagesTimelineRow, { kind: "viewed-images" }>> {
  const images = workEntriesViewedImages(groupedEntries);
  return images.length === 0
    ? []
    : [
        {
          kind: "viewed-images",
          id: `${groupId}:viewed-images`,
          createdAt,
          runId,
          groupAnchorEntryId,
          images,
        },
      ];
}

export function resolveAssistantMessageCopyState({
  text,
  showCopyButton,
  streaming,
}: {
  text: string | null;
  showCopyButton: boolean;
  streaming: boolean;
}) {
  const hasText = text !== null && text.trim().length > 0;
  const visible = showCopyButton && hasText && !streaming;
  return {
    text: hasText ? (visible ? renderCodexDirectivesForCopy(text) : text) : null,
    visible,
  };
}

function deriveTerminalAssistantMessageIds(timelineEntries: ReadonlyArray<TimelineEntry>) {
  const lastAssistantMessageIdByResponseKey = new Map<string, string>();
  let nullTurnResponseIndex = 0;

  for (const timelineEntry of timelineEntries) {
    if (timelineEntry.kind !== "message") {
      continue;
    }
    const { message } = timelineEntry;
    if (message.role === "user") {
      nullTurnResponseIndex += 1;
      continue;
    }
    if (
      message.role !== "assistant" ||
      (timelineEntry.projectedItem?.item.type === "assistant_message" &&
        timelineEntry.projectedItem.item.delivery === "async")
    ) {
      continue;
    }

    const responseKey = message.runId
      ? `turn:${message.runId}`
      : `unkeyed:${nullTurnResponseIndex}`;
    lastAssistantMessageIdByResponseKey.set(responseKey, message.id);
  }

  return new Set(lastAssistantMessageIdByResponseKey.values());
}

export type TurnFoldEnding = "worked" | "stopped" | "failed" | "limited";

interface TurnFold {
  runId: RunId;
  anchorEntryId: string;
  createdAt: string;
  hiddenEntryIds: ReadonlySet<string>;
  /** Every entry in the turn, including the cards a fold never hides. */
  entryIds: ReadonlySet<string>;
  label: string;
  ending: TurnFoldEnding;
  diff: DiffLineStat | null;
  /**
   * The run's terminal error, usage-limit notices and stop. They stay out of
   * the timeline at any fold state; the fold's ending line carries their text.
   */
  endingEntryIds: ReadonlySet<string>;
  failureMessage: string | null;
  noticeMessage: string | null;
  resetAt: string | null;
}

interface SupersededAttemptFold {
  readonly deferredWorkItemIds: ReadonlyArray<string>;
  readonly runId: RunId;
  readonly attemptId: RunAttemptId;
  readonly anchorEntryId: string;
  readonly createdAt: string;
  readonly hiddenEntryIds: ReadonlySet<string>;
}

// Only an explicit final phase proves a reply cut short by steering was an answer.
function retainedAssistantReplyEntryIds(
  timelineEntries: ReadonlyArray<TimelineEntry>,
): ReadonlySet<string> {
  const replyEntryIds = new Set<string>();
  const lastOutputByAttemptId = new Map<RunAttemptId, TimelineEntry>();
  for (const entry of timelineEntries) {
    if (
      entry.kind === "message" &&
      entry.projectedItem?.item.type === "assistant_message" &&
      entry.projectedItem.item.phase === "final_answer"
    )
      replyEntryIds.add(entry.id);

    if (
      entry.attempt?.status !== "superseded" ||
      (entry.kind === "message" && entry.message.role === "user") ||
      (entry.kind === "work" &&
        (entry.entry.itemType === "system_notice" || entry.entry.itemType === "notification")) ||
      (entry.kind !== "message" && entry.kind !== "work")
    ) {
      continue;
    }
    const previous = lastOutputByAttemptId.get(entry.attempt.id);
    const deferredEnd =
      previous?.kind === "work"
        ? previous.entry.projectedItem?.item.deferredWork?.lastOrdinal
        : undefined;
    const ordinal =
      entry.kind === "work"
        ? entry.entry.projectedItem?.item.ordinal
        : entry.kind === "message"
          ? entry.projectedItem?.item.ordinal
          : undefined;
    if (deferredEnd !== undefined && ordinal !== undefined && deferredEnd > ordinal) continue;
    lastOutputByAttemptId.set(entry.attempt.id, entry);
  }
  for (const entry of lastOutputByAttemptId.values()) {
    const item = entry.kind === "message" ? entry.projectedItem?.item : undefined;
    const supersededAt = entry.attempt?.completedAt ?? null;
    if (
      entry.kind === "message" &&
      !entry.message.streaming &&
      item?.type === "assistant_message" &&
      item.phase === undefined &&
      item.status === "completed" &&
      item.completedAt !== null &&
      supersededAt !== null &&
      DateTime.isLessThan(item.completedAt, supersededAt)
    ) {
      replyEntryIds.add(entry.id);
    }
  }
  return replyEntryIds;
}

function deriveSupersededAttemptFolds(
  timelineEntries: ReadonlyArray<TimelineEntry>,
  unfoldedRunIds: ReadonlySet<RunId>,
  liveSubagentEntryIds: ReadonlySet<string>,
  retainedReplyEntryIds: ReadonlySet<string>,
): ReadonlyMap<string, SupersededAttemptFold> {
  const retainedAttemptIds = new Set(
    timelineEntries.flatMap((entry) =>
      entry.attempt !== undefined && retainedReplyEntryIds.has(entry.id) ? [entry.attempt.id] : [],
    ),
  );
  const entriesByAttemptId = new Map<RunAttemptId, TimelineEntry[]>();
  for (const entry of timelineEntries) {
    if (
      entry.attempt?.status !== "superseded" ||
      retainedAttemptIds.has(entry.attempt.id) ||
      unfoldedRunIds.has(entry.attempt.runId) ||
      (entry.kind === "message" && entry.message.role === "user") ||
      (entry.kind === "event" && entry.projectedItem.item.type === "handoff") ||
      entry.kind === "html-render" ||
      entry.kind === "mcp-app" ||
      entry.kind === "sent-message" ||
      timelineEntryIsPersistentResourceCard(entry) ||
      liveSubagentEntryIds.has(entry.id) ||
      isActionableSystemNotice(entry)
    ) {
      continue;
    }
    const entries = entriesByAttemptId.get(entry.attempt.id) ?? [];
    entries.push(entry);
    entriesByAttemptId.set(entry.attempt.id, entries);
  }

  const foldsByAnchorEntryId = new Map<string, SupersededAttemptFold>();
  for (const entries of entriesByAttemptId.values()) {
    const firstEntry = entries[0];
    const attempt = firstEntry?.attempt;
    if (firstEntry === undefined || attempt === undefined) continue;
    foldsByAnchorEntryId.set(firstEntry.id, {
      deferredWorkItemIds: entries.flatMap((entry) =>
        entry.kind === "work" && entry.entry.projectedItem?.item.deferredWork
          ? [String(entry.entry.projectedItem.sourceItemId)]
          : [],
      ),
      runId: attempt.runId,
      attemptId: attempt.id,
      anchorEntryId: firstEntry.id,
      createdAt: firstEntry.createdAt,
      hiddenEntryIds: new Set(entries.map((entry) => entry.id)),
    });
  }
  return foldsByAnchorEntryId;
}

// After send, the previous turn stays active until the server creates its replacement.
function deriveUnsettledRunId(
  latestRun: TimelineLatestRun | null,
  runningRunId: RunId | null = null,
): RunId | null {
  if (runningRunId !== null) return runningRunId;
  if (!latestRun) {
    return null;
  }
  const isSettled =
    latestRun.completedAt !== null &&
    latestRun.status !== "running" &&
    latestRun.status !== "starting" &&
    latestRun.status !== "waiting";
  return isSettled ? null : latestRun.runId;
}

function subagentItemMatchesChildApproval(
  item: OrchestrationV2TurnItem,
  childApprovalThreadIds: ReadonlySet<ThreadId> | undefined,
): boolean {
  if (item.type !== "subagent" || !childApprovalThreadIds?.size) return false;
  return (
    (item.childThreadId !== null && childApprovalThreadIds.has(item.childThreadId)) ||
    (item.remoteChild !== undefined && childApprovalThreadIds.has(item.remoteChild.threadId))
  );
}

// Children can outlive their launching turn; keep cards visible while the footer counts them.
function liveSubagentCardEntryIds(
  entries: ReadonlyArray<TimelineEntry>,
  childApprovalThreadIds?: ReadonlySet<ThreadId>,
): ReadonlySet<string> {
  const visible = new Set<string>();
  let batch: Array<Extract<TimelineEntry, { kind: "event" }>> = [];
  const flush = () => {
    if (batch.length === 0) return;
    if (
      batch.some(
        (entry) =>
          isLiveSubagentTurnItem(entry.projectedItem.item) ||
          subagentItemMatchesChildApproval(entry.projectedItem.item, childApprovalThreadIds),
      )
    ) {
      for (const entry of batch) visible.add(entry.id);
    }
    batch = [];
  };
  for (const entry of entries) {
    if (entry.kind !== "event" || entry.projectedItem.item.type !== "subagent") {
      flush();
      continue;
    }
    const item = entry.projectedItem.item;
    const previous = batch.at(-1)?.projectedItem.item;
    if (
      previous !== undefined &&
      (previous.runId !== item.runId || previous.providerTurnId !== item.providerTurnId)
    ) {
      flush();
    }
    batch.push(entry);
  }
  flush();
  return visible;
}

function isActionableSystemNotice(entry: TimelineEntry): boolean {
  if (entry.kind !== "work" || entry.entry.itemType !== "system_notice") return false;
  const item = entry.entry.projectedItem?.item ?? entry.entry.structuredPayload;
  return item?.type === "system_notice" && item.mcpSignIn !== undefined;
}

function timelineEntryFoldRunId(entry: TimelineEntry, runlessKey: RunId | null): RunId | null {
  if (isActionableSystemNotice(entry)) return null;
  if (entry.kind === "message" && entry.message.role === "assistant") {
    return entry.message.runId ?? runlessKey;
  }
  if (entry.kind === "work") {
    return entry.entry.runId ?? runlessKey;
  }
  if (
    entry.kind === "event" &&
    (timelineEntryIsPersistentResourceCard(entry) ||
      entry.projectedItem.item.type === "subagent" ||
      // The stopped fold says so itself and drops the divider.
      entry.projectedItem.item.type === "run_interrupt_result")
  ) {
    return entry.projectedItem.item.runId ?? runlessKey;
  }
  return null;
}

function timelineEntryIsSteer(entry: TimelineEntry): boolean {
  return (
    entry.kind === "message" &&
    entry.message.role === "user" &&
    (entry.message.inputIntent === "steer" ||
      entry.message.inputIntent === "promoted_queued_to_steer")
  );
}

export function timelineEntryStartsResponse(entry: TimelineEntry): boolean {
  return (
    (entry.kind === "message" && entry.message.role === "user" && !timelineEntryIsSteer(entry)) ||
    (entry.kind === "work" && entry.entry.itemType === "notification")
  );
}

/** A notification starts a turn only as its run's first input; later ones in the same run are mid-turn. */
function notificationIsMidTurn(entries: ReadonlyArray<TimelineEntry>, index: number): boolean {
  const entry = entries[index];
  if (entry?.kind !== "work" || entry.entry.itemType !== "notification") return false;
  const runId = entry.entry.runId;
  if (runId == null) return false;
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    if (responseBoundaryRunId(entries[cursor]!) === runId) return true;
  }
  return false;
}

function steerReplyEntryIds(entries: ReadonlyArray<TimelineEntry>): ReadonlySet<string> {
  const ids = new Set<string>();
  const seenRunIds = new Set<RunId>();
  let lastReply: string | null = null;
  for (const entry of entries) {
    const isMidTurnNotification =
      entry.kind === "work" &&
      entry.entry.itemType === "notification" &&
      entry.entry.runId != null &&
      seenRunIds.has(entry.entry.runId);
    const runId = responseBoundaryRunId(entry);
    if (runId !== null) seenRunIds.add(runId);
    if (timelineEntryStartsResponse(entry) && !isMidTurnNotification) {
      lastReply = null;
    } else if (timelineEntryIsSteer(entry)) {
      if (entry.kind !== "message" || entry.message.runId == null) continue;
      if (lastReply !== null) ids.add(lastReply);
      lastReply = null;
    } else if (
      entry.kind === "message" &&
      entry.message.role === "assistant" &&
      entry.attempt?.status !== "superseded" &&
      steerReplyPhase(entry)
    ) {
      lastReply = entry.id;
    }
  }
  return ids;
}

// Commentary and partial output before a steer stay folded; only replies stay visible.
function steerReplyPhase(entry: Extract<TimelineEntry, { kind: "message" }>): boolean {
  const item = entry.projectedItem?.item;
  return (
    item?.type !== "assistant_message" || item.phase === undefined || item.phase === "final_answer"
  );
}

function timelineEntryEnd(entry: TimelineEntry): string {
  return entry.kind === "message" ? entry.message.updatedAt : entry.createdAt;
}

function timelineEntryIsCompaction(entry: TimelineEntry): boolean {
  return entry.kind === "work" && entry.entry.sourceActivityKind === "context-compaction";
}

function timelineEntryIsStoppedCompaction(
  entry: TimelineEntry,
  stoppedRunIds: ReadonlySet<RunId>,
): boolean {
  if (!timelineEntryIsCompaction(entry) || entry.kind !== "work") return false;
  const item = entry.entry.structuredPayload;
  if (item?.type !== "compaction") return false;
  if (item.status === "cancelled" || item.status === "interrupted") return true;
  const runId = entry.entry.runId;
  return runId != null && stoppedRunIds.has(runId) && isOrchestrationV2WorkActive(item.status);
}

function compactionHasStopRow(
  prompt: TimelineEntry | undefined,
  entries: ReadonlyArray<TimelineEntry>,
  stoppedRunIds: ReadonlySet<RunId>,
) {
  return (
    (prompt?.kind === "message" && isCompactionCommandMessage(prompt.message)) ||
    entries.some((entry) => timelineEntryIsStoppedCompaction(entry, stoppedRunIds))
  );
}

function responseBoundaryRunId(entry: TimelineEntry): RunId | null {
  if (entry.kind === "message") return entry.message.runId ?? null;
  if (entry.kind === "work") return entry.entry.runId ?? null;
  return null;
}

function runlessTurnFoldRunId(promptEntryId: string): RunId {
  return RunId.make(`runless:${promptEntryId}`);
}

export function liveRunlessTurnFoldRunId(
  timelineEntries: ReadonlyArray<TimelineEntry>,
): RunId | null {
  const prompt = timelineEntries.findLast(timelineEntryStartsResponse);
  return prompt && responseBoundaryRunId(prompt) === null ? runlessTurnFoldRunId(prompt.id) : null;
}

// Group promptless restarts under the initiating prompt until settled.
function lastResponseBoundaryIndex(timelineEntries: ReadonlyArray<TimelineEntry>): number {
  return timelineEntries.findLastIndex(timelineEntryStartsResponse);
}

function lastFoldResponseBoundaryIndex(timelineEntries: ReadonlyArray<TimelineEntry>): number {
  for (let index = timelineEntries.length - 1; index >= 0; index -= 1) {
    if (!timelineEntryStartsResponse(timelineEntries[index]!)) continue;
    if (notificationIsMidTurn(timelineEntries, index)) continue;
    return index;
  }
  return -1;
}

function deriveActiveVisualResponseRunIds(input: {
  timelineEntries: ReadonlyArray<TimelineEntry>;
  unsettledRunId: RunId | null;
  isWorking: boolean;
  turnWorkFold?: boolean | undefined;
}): ReadonlySet<RunId> {
  const runIds = new Set<RunId>();
  if (input.unsettledRunId === null) {
    return runIds;
  }

  runIds.add(input.unsettledRunId);
  if (!input.isWorking) {
    return runIds;
  }

  const latestResponseBoundaryIndex =
    input.turnWorkFold === true
      ? lastFoldResponseBoundaryIndex(input.timelineEntries)
      : lastResponseBoundaryIndex(input.timelineEntries);
  for (
    let index = latestResponseBoundaryIndex + 1;
    index < input.timelineEntries.length;
    index += 1
  ) {
    const runId = timelineEntryRunId(input.timelineEntries[index]!);
    if (runId !== null) {
      runIds.add(runId);
    }
  }
  return runIds;
}

function timelineEntryFailedItem(entry: TimelineEntry) {
  const item =
    entry.kind === "event"
      ? entry.projectedItem.item
      : entry.kind === "work"
        ? entry.entry.projectedItem?.item
        : null;
  return item?.type === "error" && item.status === "failed" && item.parentItemId === null
    ? item
    : null;
}

function failedTimelineRunIds(
  entries: ReadonlyArray<TimelineEntry>,
  latestRun: TimelineLatestRun | null,
) {
  const failed = new Set<RunId>();
  if (latestRun?.status === "failed") failed.add(latestRun.runId);
  for (const entry of entries) {
    const runId = timelineEntryFailedItem(entry)?.runId;
    if (runId) failed.add(runId);
  }
  return failed;
}

function isBlankSettledReply(message: ChatMessage): boolean {
  return (
    message.role === "assistant" &&
    !message.streaming &&
    (message.attachments?.length ?? 0) === 0 &&
    !/\S/.test(message.text)
  );
}

/** A settled empty reply says nothing once its run has a real one. */
function withoutSupersededBlankReplies(
  timelineEntries: ReadonlyArray<TimelineEntry>,
): ReadonlyArray<TimelineEntry> {
  const isBlank = (entry: TimelineEntry) =>
    entry.kind === "message" && isBlankSettledReply(entry.message);
  if (!timelineEntries.some(isBlank)) return timelineEntries;
  const answeredRunIds = new Set<RunId>();
  for (const entry of timelineEntries) {
    if (
      entry.kind === "message" &&
      entry.message.role === "assistant" &&
      entry.message.runId != null &&
      !isBlank(entry)
    ) {
      answeredRunIds.add(entry.message.runId);
    }
  }
  const kept = timelineEntries.filter(
    (entry) =>
      entry.kind !== "message" ||
      entry.message.runId == null ||
      !answeredRunIds.has(entry.message.runId) ||
      !isBlank(entry),
  );
  return kept.length === timelineEntries.length ? timelineEntries : kept;
}

function timelineEntryToTurnFoldReplyEntry(entry: TimelineEntry): TurnFoldReplyEntry | null {
  if (entry.kind === "message" && entry.message.role === "assistant") {
    if (isBlankSettledReply(entry.message)) return null;
    const assistantItem =
      entry.projectedItem?.item.type === "assistant_message" ? entry.projectedItem.item : undefined;
    return {
      kind: "assistant",
      id: entry.id,
      text: entry.message.text,
      phase: assistantItem?.phase,
      delivery: assistantItem?.delivery,
    };
  }
  if (entry.kind === "work") {
    if (entry.entry.itemType === "system_notice") return null;
    if (entry.entry.questionAnswer !== undefined) return { kind: "question-answer" };
    if (entry.entry.itemType === "reasoning") return { kind: "reasoning" };
    return turnItemFoldReplyEntry(entry.entry.projectedItem?.item);
  }
  return turnItemFoldReplyEntry(entry.kind === "event" ? entry.projectedItem.item : undefined);
}

interface TurnGroup {
  entries: Array<TimelineEntry>;
  /** An imported V1 turn, keyed by its prompt instead of a run. */
  runless: boolean;
  // Entry timestamps omit startup and can collapse steered turns to an instant.
  startBoundary: string | null;
  anchorEntryId: string;
  /**
   * Each steer after the turn has produced output starts a new segment at
   * this index into `entries`, so the steer sits between the work it split.
   */
  steerSegments: Array<{ startIndex: number; steer: TimelineEntry }>;
}

/**
 * Groups each turn's output under the run it folds with. `foldRunId` picks the
 * entries that take part. Also returns the last prompt's runless key.
 */
function groupTimelineEntriesByTurn(
  timelineEntries: ReadonlyArray<TimelineEntry>,
  foldRunId: (
    entry: TimelineEntry,
    runlessKey: RunId | null,
    responseKey: RunId | null,
  ) => RunId | null = timelineEntryFoldRunId,
): { groupsByRunId: Map<RunId, TurnGroup>; runlessKey: RunId | null } {
  const promptIndexByRunId = new Map<RunId, number>();
  for (const [index, entry] of timelineEntries.entries()) {
    if (!timelineEntryStartsResponse(entry)) continue;
    const runId = responseBoundaryRunId(entry);
    if (runId !== null && !promptIndexByRunId.has(runId)) promptIndexByRunId.set(runId, index);
  }
  const groupsByRunId = new Map<RunId, TurnGroup>();
  // Key runless responses per prompt to prevent V2 runs unfolding imported turns.
  let runlessKey: RunId | null = null;
  let responseKey: RunId | null = null;
  let pendingBoundary: { createdAt: string; anchorEntryId: string } | null = null;
  for (const [index, entry] of timelineEntries.entries()) {
    if (timelineEntryStartsResponse(entry)) {
      const nextEntry = timelineEntries[index + 1];
      pendingBoundary = nextEntry
        ? { createdAt: entry.createdAt, anchorEntryId: nextEntry.id }
        : null;
      const boundaryRunId = responseBoundaryRunId(entry);
      runlessKey = boundaryRunId == null ? runlessTurnFoldRunId(entry.id) : null;
      responseKey = boundaryRunId ?? runlessKey;
      continue;
    }
    if (entry.kind === "message" && timelineEntryIsSteer(entry)) {
      const steerRunId = entry.message.runId ?? responseKey;
      const group = steerRunId === null ? undefined : groupsByRunId.get(steerRunId);
      if (group !== undefined && group.entries.length > 0) {
        // Back-to-back steers split once, after the last of them.
        if (group.steerSegments.at(-1)?.startIndex === group.entries.length) {
          group.steerSegments.pop();
        }
        group.steerSegments.push({ startIndex: group.entries.length, steer: entry });
      }
      continue;
    }
    const ownRunId = foldRunId(entry, runlessKey, responseKey);
    if (!ownRunId) {
      continue;
    }
    // Resumed subagents keep their position and fold with their original turn.
    const runId =
      responseKey !== null && (promptIndexByRunId.get(ownRunId) ?? -1) > index
        ? responseKey
        : ownRunId;
    let group = groupsByRunId.get(runId);
    if (!group) {
      group = {
        entries: [],
        runless: runId === runlessKey,
        startBoundary: pendingBoundary?.createdAt ?? null,
        anchorEntryId: pendingBoundary?.anchorEntryId ?? entry.id,
        steerSegments: [],
      };
      pendingBoundary = null;
      groupsByRunId.set(runId, group);
    }
    group.entries.push(entry);
  }
  return { groupsByRunId, runlessKey };
}

function turnGroupIsStreaming(group: TurnGroup): boolean {
  return group.entries.some((entry) => entry.kind === "message" && entry.message.streaming);
}

/**
 * Replies the shared fold rules keep visible in settled turns. Pass the entries
 * before tool visibility filtering: hidden tools still count as work.
 */
function deriveFoldRetainedAssistantEntryIds(
  timelineEntries: ReadonlyArray<TimelineEntry>,
): ReadonlySet<string> {
  // Cards and events that never fold are still work in the response they sit in.
  const { groupsByRunId } = groupTimelineEntriesByTurn(
    timelineEntries,
    (entry, runlessKey, responseKey) =>
      timelineEntryFoldRunId(entry, runlessKey) ??
      (entry.kind === "work" || entry.kind === "message" ? null : responseKey),
  );
  const retained = new Set<string>();
  for (const group of groupsByRunId.values()) {
    if (turnGroupIsStreaming(group)) continue;
    const steerIndexes = new Set(group.steerSegments.map((segment) => segment.startIndex));
    const replies: TurnFoldReplyEntry[] = [];
    for (let index = 0; index <= group.entries.length; index += 1) {
      if (steerIndexes.has(index)) replies.push({ kind: "steer" });
      const entry = group.entries[index];
      const reply = entry === undefined ? null : timelineEntryToTurnFoldReplyEntry(entry);
      if (reply !== null) replies.push(reply);
    }
    for (const id of selectRetainedTurnFoldAssistantIds(replies)) retained.add(id);
  }
  return retained;
}

/** Runs the user stopped: their interrupt result, or the latest run's own status. */
function stoppedTimelineRunIds(
  entries: ReadonlyArray<TimelineEntry>,
  latestRun: TimelineLatestRun | null,
) {
  const stopped = new Set<RunId>();
  if (latestRun?.status === "interrupted" || latestRun?.status === "cancelled") {
    stopped.add(latestRun.runId);
  }
  for (const entry of entries) {
    if (entry.kind !== "event") continue;
    const item = entry.projectedItem.item;
    if (item.type === "run_interrupt_result" && item.runId) stopped.add(item.runId);
  }
  return stopped;
}

function timelineEntryTurnItem(entry: TimelineEntry) {
  return entry.kind === "event"
    ? entry.projectedItem.item
    : entry.kind === "work"
      ? entry.entry.projectedItem?.item
      : undefined;
}

/** Runs whose terminal failure is a provider usage limit. */
function usageLimitedTimelineRunIds(
  entries: ReadonlyArray<TimelineEntry>,
  usageLimitRunId: RunId | null = null,
): ReadonlySet<RunId> {
  const limited = new Set<RunId>(usageLimitRunId ? [usageLimitRunId] : []);
  for (const entry of entries) {
    const item = timelineEntryTurnItem(entry);
    if (
      item?.type === "error" &&
      item.status === "failed" &&
      item.failure.class === "usage_limit" &&
      item.parentItemId === null &&
      item.runId !== null
    ) {
      limited.add(item.runId);
    }
  }
  return limited;
}

function timelineEntryIsFailure(entry: TimelineEntry): boolean {
  const item = timelineEntryTurnItem(entry);
  return (
    (item?.type === "error" && item.status === "failed") ||
    (entry.kind === "work" &&
      (entry.entry.tone === "error" || entry.entry.sourceActivityKind === "runtime.error"))
  );
}

export interface DiffLineStat {
  readonly additions: number;
  readonly deletions: number;
}

/** Sums the counts providers report on file_change items; null when none report any. */
function sumFileChangeLineStat(entries: Iterable<WorkLogEntry>): DiffLineStat | null {
  let additions = 0;
  let deletions = 0;
  let reported = false;
  for (const entry of entries) {
    const item = entry.projectedItem?.item;
    if (item?.type !== "file_change") continue;
    if (item.additions === undefined && item.deletions === undefined) continue;
    reported = true;
    additions += item.additions ?? 0;
    deletions += item.deletions ?? 0;
  }
  return reported ? { additions, deletions } : null;
}

function sumTimelineFileChangeLineStat(entries: ReadonlyArray<TimelineEntry>): DiffLineStat | null {
  return sumFileChangeLineStat(
    entries.flatMap((entry) => (entry.kind === "work" ? [entry.entry] : [])),
  );
}

function sumCheckpointLineStat(summary: TurnDiffSummary): DiffLineStat | null {
  const { count, additions, deletions } = changedFileTotals(summary);
  return count === 0 ? null : { additions, deletions };
}

/** Main's fold rows carry only their label: no ending line, diff or failure text. */
const MAIN_FOLD_ENDING = {
  ending: "worked",
  diff: null,
  endingEntryIds: new Set<string>(),
  failureMessage: null,
  noticeMessage: null,
  resetAt: null,
} satisfies Omit<
  TurnFold,
  "runId" | "anchorEntryId" | "createdAt" | "hiddenEntryIds" | "entryIds" | "label"
>;

/**
 * Upstream main's turn folds, kept close to its text: failed and stopped turns stay open,
 * and each steer folds the work after it under its own "Continued for" row.
 */
function deriveMainTurnFolds(input: {
  timelineEntries: ReadonlyArray<TimelineEntry>;
  terminalAssistantMessageIds: ReadonlySet<string>;
  latestRun: TimelineLatestRun | null;
  unfoldedRunIds: ReadonlySet<RunId>;
  runlessWorkActive: boolean;
  liveSubagentEntryIds: ReadonlySet<string>;
  retainedAssistantReplyEntryIds: ReadonlySet<string>;
  resolve: MessageResolver;
}): ReadonlyMap<string, TurnFold> {
  const interruptedRunIds = new Set<RunId>();
  const promptIndexByRunId = new Map<RunId, number>();
  for (const [index, entry] of input.timelineEntries.entries()) {
    if (timelineEntryStartsResponse(entry)) {
      const runId = responseBoundaryRunId(entry);
      if (runId !== null && !promptIndexByRunId.has(runId)) promptIndexByRunId.set(runId, index);
    }
    if (
      entry.kind === "event" &&
      entry.projectedItem.item.runId !== null &&
      (entry.projectedItem.item.type === "run_interrupt_request" ||
        entry.projectedItem.item.type === "run_interrupt_result")
    ) {
      interruptedRunIds.add(entry.projectedItem.item.runId);
    }
  }

  interface TurnGroup {
    entries: Array<TimelineEntry>;
    terminalEntry: Extract<TimelineEntry, { kind: "message" }> | null;
    hasStreamingMessage: boolean;
    // Entry timestamps omit startup and can collapse steered turns to an instant.
    startBoundary: string | null;
    anchorEntryId: string;
    /**
     * Each steer after the turn has produced output starts a new segment at
     * this index into `entries`, so the steer sits between the work it split.
     */
    steerSegments: Array<{ startIndex: number; steer: TimelineEntry }>;
  }
  const groupsByRunId = new Map<RunId, TurnGroup>();

  // Key runless responses per prompt to prevent V2 runs unfolding imported turns.
  let runlessKey: RunId | null = null;
  let responseKey: RunId | null = null;
  let pendingBoundary: { createdAt: string; anchorEntryId: string } | null = null;
  for (const [index, entry] of input.timelineEntries.entries()) {
    if (timelineEntryStartsResponse(entry)) {
      const nextEntry = input.timelineEntries[index + 1];
      pendingBoundary = nextEntry
        ? { createdAt: entry.createdAt, anchorEntryId: nextEntry.id }
        : null;
      const boundaryRunId = responseBoundaryRunId(entry);
      runlessKey = boundaryRunId == null ? runlessTurnFoldRunId(entry.id) : null;
      responseKey = boundaryRunId ?? runlessKey;
      continue;
    }
    if (entry.kind === "message" && timelineEntryIsSteer(entry)) {
      const steerRunId = entry.message.runId ?? responseKey;
      const group = steerRunId === null ? undefined : groupsByRunId.get(steerRunId);
      if (group !== undefined && group.entries.length > 0) {
        // Back-to-back steers split once, after the last of them.
        if (group.steerSegments.at(-1)?.startIndex === group.entries.length) {
          group.steerSegments.pop();
        }
        group.steerSegments.push({ startIndex: group.entries.length, steer: entry });
      }
      continue;
    }
    const ownRunId = timelineEntryFoldRunId(entry, runlessKey);
    if (!ownRunId) {
      continue;
    }
    // Resumed subagents keep their position and fold with their original turn.
    const runId =
      responseKey !== null && (promptIndexByRunId.get(ownRunId) ?? -1) > index
        ? responseKey
        : ownRunId;
    let group = groupsByRunId.get(runId);
    if (!group) {
      group = {
        entries: [],
        terminalEntry: null,
        hasStreamingMessage: false,
        startBoundary: pendingBoundary?.createdAt ?? null,
        anchorEntryId: pendingBoundary?.anchorEntryId ?? entry.id,
        steerSegments: [],
      };
      pendingBoundary = null;
      groupsByRunId.set(runId, group);
    }
    group.entries.push(entry);
    if (entry.kind === "message") {
      if (input.terminalAssistantMessageIds.has(entry.message.id)) {
        group.terminalEntry = entry;
      }
      if (entry.message.streaming) {
        group.hasStreamingMessage = true;
      }
    }
  }

  const stoppedRunIds = stoppedTimelineRunIds(input.timelineEntries, input.latestRun);
  const foldsByAnchorEntryId = new Map<string, TurnFold>();
  for (const [runId, group] of groupsByRunId) {
    if (
      input.unfoldedRunIds.has(runId) ||
      // A stopped run stays itemized only until a newer run starts.
      (interruptedRunIds.has(runId) &&
        (input.latestRun === null || input.latestRun.runId === runId)) ||
      (input.runlessWorkActive && runId === runlessKey)
    ) {
      continue;
    }
    if (group.hasStreamingMessage) {
      continue;
    }
    const hasCompactionStop = compactionHasStopRow(
      input.timelineEntries[promptIndexByRunId.get(runId) ?? -1],
      group.entries,
      stoppedRunIds,
    );
    const hiddenEntryIds = new Set<string>();
    const terminalEntryIndex = group.terminalEntry
      ? group.entries.findIndex((entry) => entry.id === group.terminalEntry?.id)
      : group.entries.length;
    // Folded dividers lose their place in the turn, so only the latest stays visible.
    const visibleCompactionId = group.entries.findLast(timelineEntryIsCompaction)?.id;
    for (const [index, entry] of group.entries.entries()) {
      if (entry.id === group.terminalEntry?.id) {
        continue;
      }
      if (
        hasCompactionStop &&
        entry.kind === "event" &&
        entry.projectedItem.item.type === "run_interrupt_result"
      ) {
        continue;
      }
      const isCompaction = timelineEntryIsCompaction(entry);
      const isFoldableTrailingActivity =
        entry.kind === "work" && workEntryIsFoldableTrailingActivity(entry.entry);
      if (!isCompaction && index > terminalEntryIndex && !isFoldableTrailingActivity) {
        continue;
      }
      if (
        entry.id === visibleCompactionId ||
        timelineEntryIsPersistentResourceCard(entry) ||
        input.liveSubagentEntryIds.has(entry.id) ||
        input.retainedAssistantReplyEntryIds.has(entry.id)
      ) {
        continue;
      }
      if (timelineEntryFailedItem(entry) !== null) continue;
      if (entry.kind === "work" && entry.entry.itemType === "notification") continue;
      if (entry.kind === "work" && entry.entry.questionAnswer !== undefined) continue;
      hiddenEntryIds.add(entry.id);
    }
    if (hiddenEntryIds.size === 0) {
      continue;
    }
    const hidesNonCompactionWork = (entries: ReadonlyArray<TimelineEntry>) =>
      entries.some((entry) => hiddenEntryIds.has(entry.id) && !timelineEntryIsCompaction(entry));
    if (!hidesNonCompactionWork(group.entries)) {
      continue;
    }

    const firstEntry = group.entries[0];
    const lastEntry = group.entries.at(-1);
    if (!firstEntry || !lastEntry) {
      continue;
    }

    const isStoppedTurn =
      interruptedRunIds.has(runId) ||
      (input.latestRun?.runId === runId &&
        (input.latestRun.status === "interrupted" || input.latestRun.status === "cancelled"));
    // A turn cut short by a steer leaves trailing work entries behind its
    // terminal message — take whichever ended last. A subagent card after it was
    // spawned by background work once the turn settled, so it adds no turn time.
    const lateSubagentIds = new Set(
      group.entries.flatMap((entry, index) =>
        index > terminalEntryIndex &&
        entry.kind === "event" &&
        entry.projectedItem.item.type === "subagent"
          ? [entry.id]
          : [],
      ),
    );
    const lastTurnEntry =
      group.entries.findLast((entry) => !lateSubagentIds.has(entry.id)) ?? lastEntry;
    const lastEntryEnd = timelineEntryEnd(lastTurnEntry);
    const elapsedMs =
      input.latestRun?.runId === runId && input.latestRun.startedAt && input.latestRun.completedAt
        ? computeElapsedMs(input.latestRun.startedAt, input.latestRun.completedAt)
        : computeElapsedMs(
            group.startBoundary ?? firstEntry.createdAt,
            maxIsoTimestamp(group.terminalEntry?.message.updatedAt ?? null, lastEntryEnd) ??
              lastEntryEnd,
          );
    const { resolve } = input;
    const duration = elapsedMs !== null ? formatDuration(elapsedMs, resolve) : null;
    const label = isStoppedTurn
      ? duration
        ? resolve(msg`You stopped after ${{ duration }}`)
        : resolve(msg("You stopped this response"))
      : duration
        ? resolve(msg`Worked for ${{ duration }}`)
        : resolve(msg("Worked"));

    // The top row keeps the whole turn's time, steers included. Work after a
    // steer folds under its own row below that steer, keyed apart from the run
    // so each segment opens on its own.
    const segmentHiddenIds = (entries: ReadonlyArray<TimelineEntry>) =>
      new Set(entries.flatMap((entry) => (hiddenEntryIds.has(entry.id) ? [entry.id] : [])));
    const firstSegment = group.entries.slice(0, group.steerSegments[0]?.startIndex);
    foldsByAnchorEntryId.set(group.anchorEntryId, {
      runId,
      anchorEntryId: group.anchorEntryId,
      createdAt: group.startBoundary ?? firstEntry.createdAt,
      hiddenEntryIds: segmentHiddenIds(firstSegment),
      entryIds: new Set(firstSegment.map((entry) => entry.id)),
      label,
      ...MAIN_FOLD_ENDING,
    });
    for (const [index, { startIndex, steer }] of group.steerSegments.entries()) {
      const entries = group.entries.slice(startIndex, group.steerSegments[index + 1]?.startIndex);
      const anchorEntry = entries[0];
      if (anchorEntry === undefined || !hidesNonCompactionWork(entries)) continue;
      const segmentMs = computeElapsedMs(
        steer.createdAt,
        entries
          .filter((entry) => !lateSubagentIds.has(entry.id))
          .map(timelineEntryEnd)
          .reduce<string | null>(maxIsoTimestamp, null) ?? steer.createdAt,
      );
      foldsByAnchorEntryId.set(anchorEntry.id, {
        runId: RunId.make(`${runId}:steer:${steer.id}`),
        anchorEntryId: anchorEntry.id,
        createdAt: steer.createdAt,
        hiddenEntryIds: segmentHiddenIds(entries),
        entryIds: new Set(entries.map((entry) => entry.id)),
        label:
          segmentMs !== null
            ? resolve(msg`Continued for ${{ duration: formatDuration(segmentMs, resolve) }}`)
            : resolve(msg("Continued")),
        ...MAIN_FOLD_ENDING,
      });
    }
  }
  return foldsByAnchorEntryId;
}

/**
 * and work still in progress stay visible. A stopped, failed or limited turn
 * folds the same way and names how it ended. A prompt without a run (a
 */
function deriveStandaloneTrailingWorkEntryIds(input: {
  turnGroups: ReturnType<typeof groupTimelineEntriesByTurn>;
  terminalAssistantMessageIds: ReadonlySet<string>;
  unfoldedRunIds: ReadonlySet<RunId>;
  runlessWorkActive: boolean;
}): ReadonlySet<string> {
  const standaloneIds = new Set<string>();
  for (const [runId, group] of input.turnGroups.groupsByRunId) {
    if (
      input.unfoldedRunIds.has(runId) ||
      (input.runlessWorkActive && runId === input.turnGroups.runlessKey) ||
      turnGroupIsStreaming(group)
    ) {
      continue;
    }
    const terminalEntryIndex = group.entries.findLastIndex(
      (entry) =>
        entry.kind === "message" && input.terminalAssistantMessageIds.has(entry.message.id),
    );
    if (terminalEntryIndex < 0) continue;
    for (let index = terminalEntryIndex + 1; index < group.entries.length; index += 1) {
      const entry = group.entries[index]!;
      if (
        entry.kind === "work" &&
        !timelineEntryIsCompaction(entry) &&
        !workEntryIsFoldableTrailingActivity(entry.entry)
      ) {
        standaloneIds.add(entry.id);
      }
    }
  }
  return standaloneIds;
}
function deriveTurnFolds(input: {
  timelineEntries: ReadonlyArray<TimelineEntry>;
  turnGroups?: ReturnType<typeof groupTimelineEntriesByTurn>;
  terminalAssistantMessageIds: ReadonlySet<string>;
  latestRun: TimelineLatestRun | null;
  unfoldedRunIds: ReadonlySet<RunId>;
  runlessWorkActive: boolean;
  failedRunIds: ReadonlySet<RunId>;
  usageLimitRunId?: RunId | null;
  turnDiffSummaries: ReadonlyArray<TurnDiffSummary>;
  liveSubagentEntryIds: ReadonlySet<string>;
  retainedAssistantReplyEntryIds: ReadonlySet<string>;
  /** Hide all keeps main: a reply with nothing to expand gets no duration row. */
  durationRowForBareReply: boolean;
  resolve: MessageResolver;
}): ReadonlyMap<string, TurnFold> {
  const interruptedRunIds = new Set<RunId>();
  const usageLimitedRunIds = usageLimitedTimelineRunIds(
    input.timelineEntries,
    input.usageLimitRunId ?? null,
  );
  const promptIndexByRunId = new Map<RunId, number>();
  const promptSeenRunIds = new Set<RunId>();
  for (const [index, entry] of input.timelineEntries.entries()) {
    const isMidTurnNotification =
      entry.kind === "work" &&
      entry.entry.itemType === "notification" &&
      entry.entry.runId != null &&
      promptSeenRunIds.has(entry.entry.runId);
    const entryRunId = responseBoundaryRunId(entry);
    if (entryRunId !== null) promptSeenRunIds.add(entryRunId);
    if (timelineEntryStartsResponse(entry) && !isMidTurnNotification) {
      if (entryRunId !== null && !promptIndexByRunId.has(entryRunId)) {
        promptIndexByRunId.set(entryRunId, index);
      }
    }
    if (
      entry.kind === "event" &&
      entry.projectedItem.item.runId !== null &&
      entry.projectedItem.item.type === "run_interrupt_result"
    ) {
      interruptedRunIds.add(entry.projectedItem.item.runId);
    }
  }

  interface TurnGroup {
    entries: Array<TimelineEntry>;
    terminalEntry: Extract<TimelineEntry, { kind: "message" }> | null;
    hasStreamingMessage: boolean;
    // Entry timestamps omit startup and can collapse steered turns to an instant.
    startBoundary: string | null;
    anchorEntryId: string;
  }
  const groupsByRunId = new Map<RunId, TurnGroup>();
  const runlessFailedKeys = new Set<RunId>();
  const seenRunIds = new Set<RunId>();

  // Key runless responses per prompt to prevent V2 runs unfolding imported turns.
  let runlessKey: RunId | null = null;
  let responseKey: RunId | null = null;
  let pendingBoundary: { createdAt: string; anchorEntryId: string } | null = null;
  for (const [index, entry] of input.timelineEntries.entries()) {
    const isMidTurnNotification =
      entry.kind === "work" &&
      entry.entry.itemType === "notification" &&
      entry.entry.runId != null &&
      seenRunIds.has(entry.entry.runId);
    const entryRunId = responseBoundaryRunId(entry);
    if (entryRunId !== null) seenRunIds.add(entryRunId);
    if (timelineEntryStartsResponse(entry) && !isMidTurnNotification) {
      const nextEntry = input.timelineEntries[index + 1];
      pendingBoundary = nextEntry
        ? { createdAt: entry.createdAt, anchorEntryId: nextEntry.id }
        : null;
      runlessKey = entryRunId == null ? runlessTurnFoldRunId(entry.id) : null;
      responseKey = entryRunId ?? runlessKey;
      continue;
    }
    if ((entry.kind === "message" && timelineEntryIsSteer(entry)) || isMidTurnNotification) {
      const steerRunId = entryRunId ?? responseKey;
      const group = steerRunId === null ? undefined : groupsByRunId.get(steerRunId);
      const nextEntry = input.timelineEntries[index + 1];
      if (nextEntry !== undefined) {
        if (group !== undefined) group.anchorEntryId = nextEntry.id;
        else if (pendingBoundary !== null) pendingBoundary.anchorEntryId = nextEntry.id;
      }
      continue;
    }
    const ownRunId = timelineEntryFoldRunId(entry, runlessKey);
    if (!ownRunId) {
      continue;
    }
    // Resumed subagents keep their position and fold with their original turn.
    const runId =
      responseKey !== null && (promptIndexByRunId.get(ownRunId) ?? -1) > index
        ? responseKey
        : ownRunId;
    if (runId === runlessKey && timelineEntryFailedItem(entry) !== null) {
      runlessFailedKeys.add(runId);
    }
    let group = groupsByRunId.get(runId);
    if (!group) {
      group = {
        entries: [],
        terminalEntry: null,
        hasStreamingMessage: false,
        startBoundary: pendingBoundary?.createdAt ?? null,
        anchorEntryId: pendingBoundary?.anchorEntryId ?? entry.id,
      };
      pendingBoundary = null;
      groupsByRunId.set(runId, group);
    }
    group.entries.push(entry);
    if (entry.kind === "message") {
      if (input.terminalAssistantMessageIds.has(entry.message.id)) {
        group.terminalEntry = entry;
      }
      if (entry.message.streaming) {
        group.hasStreamingMessage = true;
      }
    }
  }

  const readyCheckpointByRunId = new Map<RunId, TurnDiffSummary>();
  for (const summary of input.turnDiffSummaries) {
    if (summary.runId && summary.status === "ready")
      readyCheckpointByRunId.set(summary.runId, summary);
  }
  const stoppedRunIds = stoppedTimelineRunIds(input.timelineEntries, input.latestRun);
  const foldsByAnchorEntryId = new Map<string, TurnFold>();
  const replyIds = steerReplyEntryIds(input.timelineEntries);
  for (const [runId, group] of groupsByRunId) {
    if (input.unfoldedRunIds.has(runId) || (input.runlessWorkActive && runId === runlessKey)) {
      continue;
    }
    if (group.hasStreamingMessage) {
      continue;
    }
    const failed = input.failedRunIds.has(runId) || runlessFailedKeys.has(runId);
    const hasCompactionStop = compactionHasStopRow(
      input.timelineEntries[promptIndexByRunId.get(runId) ?? -1],
      group.entries,
      stoppedRunIds,
    );
    const hiddenEntryIds = new Set<string>();
    const endingEntryIds = new Set<string>();
    let failureMessage: string | null = null;
    let noticeMessage: string | null = null;
    let resetAt: string | null = null;
    const terminalEntryIndex = group.terminalEntry
      ? group.entries.findIndex((entry) => entry.id === group.terminalEntry?.id)
      : group.entries.length;
    // Folded dividers lose their place in the turn, so only the latest stays visible.
    const visibleCompactionId = group.entries.findLast(timelineEntryIsCompaction)?.id;
    for (const [index, entry] of group.entries.entries()) {
      if (entry.id === group.terminalEntry?.id || replyIds.has(entry.id)) {
        continue;
      }
      if (failed) {
        const failedItem = timelineEntryFailedItem(entry);
        const notice =
          entry.kind === "work" &&
          entry.entry.itemType === "system_notice" &&
          !isActionableSystemNotice(entry)
            ? entry.entry
            : null;
        if (failedItem !== null || notice !== null) {
          if (failedItem !== null) {
            failureMessage = failedItem.failure.message;
            resetAt =
              failedItem.failure.class === "usage_limit"
                ? (failedItem.failure.resetAt ?? null)
                : null;
          }
          if (notice !== null) noticeMessage = notice.label;
          hiddenEntryIds.add(entry.id);
          endingEntryIds.add(entry.id);
          continue;
        }
      }
      // A failed turn keeps its other failures below the fold; the rest folds away.
      if (failed && timelineEntryIsFailure(entry)) {
        continue;
      }
      const isCompaction = timelineEntryIsCompaction(entry);
      const isInterruptResult =
        entry.kind === "event" && entry.projectedItem.item.type === "run_interrupt_result";
      if (isInterruptResult && hasCompactionStop) continue;
      const isFoldableTrailingActivity =
        isInterruptResult ||
        (entry.kind === "work" && workEntryIsFoldableTrailingActivity(entry.entry));
      if (!isCompaction && index > terminalEntryIndex && !isFoldableTrailingActivity) {
        continue;
      }
      if (
        entry.id === visibleCompactionId ||
        timelineEntryIsPersistentResourceCard(entry) ||
        input.liveSubagentEntryIds.has(entry.id) ||
        input.retainedAssistantReplyEntryIds.has(entry.id)
      ) {
        continue;
      }
      if (timelineEntryFailedItem(entry) !== null) continue;
      if (entry.kind === "work" && entry.entry.itemType === "notification") continue;
      if (entry.kind === "work" && entry.entry.questionAnswer !== undefined) continue;
      hiddenEntryIds.add(entry.id);
      // A stopped fold says so itself; its interrupt divider never shows.
      if (isInterruptResult && !failed) endingEntryIds.add(entry.id);
    }
    const hidesNonCompactionWork = group.entries.some(
      (entry) => hiddenEntryIds.has(entry.id) && !timelineEntryIsCompaction(entry),
    );
    // A reply still owns its duration bar when there was no work to expand.
    if (
      !hidesNonCompactionWork &&
      (group.terminalEntry === null || !input.durationRowForBareReply)
    ) {
      continue;
    }

    const firstEntry = group.entries[0];
    const lastEntry = group.entries.at(-1);
    if (!firstEntry || !lastEntry) {
      continue;
    }

    const isStoppedTurn =
      interruptedRunIds.has(runId) ||
      (input.latestRun?.runId === runId &&
        (input.latestRun.status === "interrupted" || input.latestRun.status === "cancelled"));
    // A turn cut short by a steer leaves trailing work entries behind its
    // terminal message — take whichever ended last. A subagent card after it was
    // spawned by background work once the turn settled, so it adds no turn time.
    const lateSubagentIds = new Set(
      group.entries.flatMap((entry, index) =>
        index > terminalEntryIndex &&
        entry.kind === "event" &&
        entry.projectedItem.item.type === "subagent"
          ? [entry.id]
          : [],
      ),
    );
    const lastTurnEntry =
      group.entries.findLast((entry) => !lateSubagentIds.has(entry.id)) ?? lastEntry;
    const lastEntryEnd = timelineEntryEnd(lastTurnEntry);
    const elapsedMs =
      input.latestRun?.runId === runId && input.latestRun.startedAt && input.latestRun.completedAt
        ? computeElapsedMs(
            minIsoTimestamp(
              minIsoTimestamp(
                runFirstAttemptStartedAt(input.timelineEntries, runId),
                input.latestRun.startedAt,
              ),
              preparedRunStartedAt(input.latestRun),
            ) ?? input.latestRun.startedAt,
            input.latestRun.completedAt,
          )
        : computeElapsedMs(
            group.startBoundary ?? firstEntry.createdAt,
            maxIsoTimestamp(group.terminalEntry?.message.updatedAt ?? null, lastEntryEnd) ??
              lastEntryEnd,
          );
    const ending: TurnFoldEnding = failed
      ? usageLimitedRunIds.has(runId)
        ? "limited"
        : "failed"
      : isStoppedTurn
        ? "stopped"
        : "worked";
    const label = turnFoldLabel(ending, elapsedMs, input.resolve);
    // The checkpoint diff is what the changed-files card shows; provider
    // counts are the fallback for turns without a checkpoint.
    const checkpoint = readyCheckpointByRunId.get(runId);
    const diff =
      (checkpoint ? sumCheckpointLineStat(checkpoint) : null) ??
      sumTimelineFileChangeLineStat(group.entries);

    foldsByAnchorEntryId.set(group.anchorEntryId, {
      runId,
      anchorEntryId: group.anchorEntryId,
      createdAt: group.startBoundary ?? firstEntry.createdAt,
      hiddenEntryIds,
      entryIds: new Set(
        group.entries.flatMap((entry) => (replyIds.has(entry.id) ? [] : [entry.id])),
      ),
      label,
      ending,
      diff,
      endingEntryIds,
      failureMessage,
      noticeMessage,
      resetAt,
    });
  }
  return foldsByAnchorEntryId;
}

function turnFoldLabel(
  ending: TurnFoldEnding,
  elapsedMs: number | null,
  resolve: MessageResolver,
): string {
  const duration = elapsedMs !== null ? formatWorkingDuration(elapsedMs) : null;
  switch (ending) {
    case "stopped":
      return duration
        ? resolve(msg`Stopped at ${{ duration }}`)
        : resolve(msg({ context: "how a turn ended" })`Stopped`);
    case "failed":
      return duration
        ? resolve(msg`Failed after ${{ duration }}`)
        : resolve(msg({ context: "how a turn ended" })`Failed`);
    case "limited":
      return duration
        ? resolve(msg`Limited at ${{ duration }}`)
        : resolve(msg({ context: "how a turn ended, usage limit reached" })`Limited`);
    case "worked":
      return duration ? resolve(msg`Worked for ${{ duration }}`) : resolve(msg("Worked"));
  }
}

function firstIndexById(entries: ReadonlyArray<TimelineEntry>): Map<string, number> {
  const indexById = new Map<string, number>();
  for (const [index, entry] of entries.entries()) {
    if (!indexById.has(entry.id)) indexById.set(entry.id, index);
  }
  return indexById;
}

function gatherOpenFoldWork(
  entries: ReadonlyArray<TimelineEntry>,
  folds: Iterable<TurnFold>,
  isOpen: (fold: TurnFold) => boolean,
) {
  const gatheredByAnchorId = new Map<string, TimelineEntry[]>();
  const foldsByAnchorEntryId = new Map<string, TurnFold>();
  // One index for every open fold; searching the entries per fold made each update quadratic.
  let indexById: Map<string, number> | undefined;
  for (const fold of folds) {
    let gathered: TimelineEntry[] = [];
    if (isOpen(fold)) {
      indexById ??= firstIndexById(entries);
      const anchorIndex = indexById.get(fold.anchorEntryId) ?? -1;
      const indexes: number[] = [];
      for (const id of fold.hiddenEntryIds) {
        const index = indexById.get(id);
        if (index !== undefined && index < anchorIndex) indexes.push(index);
      }
      gathered = indexes.sort((a, b) => a - b).map((index) => entries[index]!);
    }
    if (gathered.length > 0) gatheredByAnchorId.set(fold.anchorEntryId, gathered);
    foldsByAnchorEntryId.set(gathered[0]?.id ?? fold.anchorEntryId, fold);
  }
  if (gatheredByAnchorId.size === 0) return { entries, foldsByAnchorEntryId };
  const gatheredIds = new Set([...gatheredByAnchorId.values()].flat().map((entry) => entry.id));
  return {
    entries: entries.flatMap((entry) =>
      gatheredIds.has(entry.id) ? [] : [...(gatheredByAnchorId.get(entry.id) ?? []), entry],
    ),
    foldsByAnchorEntryId,
  };
}

function attachTrailingToolGroupsToAssistant(
  rows: ReadonlyArray<MessagesTimelineRow>,
): MessagesTimelineRow[] {
  const messageRowsWithoutMeta = new Set<string>();
  const metaRowsAfterIndex = new Map<
    number,
    Extract<MessagesTimelineRow, { kind: "assistant-meta" }>
  >();

  for (const [messageIndex, row] of rows.entries()) {
    const runId = row.kind === "message" ? (row.message.runId ?? null) : null;
    if (
      row.kind !== "message" ||
      row.message.role !== "assistant" ||
      !row.showAssistantMeta ||
      runId === null
    ) {
      continue;
    }

    let lastTrailingWorkIndex = -1;
    let hasTrailingToolGroup = false;
    for (let index = messageIndex + 1; index < rows.length; index += 1) {
      const candidate = rows[index];
      if (!candidate || candidate.kind === "message") {
        break;
      }
      if (candidate.kind === "work-toggle" && candidate.runId === runId) {
        hasTrailingToolGroup = true;
        lastTrailingWorkIndex = index;
        continue;
      }
      if (candidate.kind === "viewed-images" && hasTrailingToolGroup && candidate.runId === runId) {
        lastTrailingWorkIndex = index;
        continue;
      }
      if (
        candidate.kind === "event" &&
        (candidate.resourceSummary ||
          candidate.projectedItem.item.type === "run_interrupt_result") &&
        candidate.projectedItem.item.runId === runId
      ) {
        hasTrailingToolGroup = true;
        lastTrailingWorkIndex = index;
        continue;
      }
      if (
        candidate.kind === "work" &&
        candidate.groupedEntries.some((entry) => entry.runId === runId)
      ) {
        if (
          !candidate.isExpandedToolGroup &&
          candidate.groupedEntries.some(
            (entry) =>
              workLogEntryIsToolLike(entry) ||
              entry.itemType === "system_notice" ||
              entry.itemType === "notification" ||
              (entry.projectedItem?.item.type === "error" &&
                entry.projectedItem.item.status === "failed"),
          )
        ) {
          hasTrailingToolGroup = true;
        }
        if (hasTrailingToolGroup) {
          lastTrailingWorkIndex = index;
        }
      }
    }

    if (lastTrailingWorkIndex < 0) {
      continue;
    }

    messageRowsWithoutMeta.add(row.id);
    metaRowsAfterIndex.set(lastTrailingWorkIndex, {
      kind: "assistant-meta",
      id: `assistant-meta:${row.message.id}`,
      ...(row.projectedItem === undefined ? {} : { projectedItem: row.projectedItem }),
      createdAt: rows[lastTrailingWorkIndex]?.createdAt ?? row.message.updatedAt,
      message: row.message,
      showAssistantCopyButton: row.showAssistantCopyButton,
      assistantCopyStreaming: row.assistantCopyStreaming,
    });
  }

  const result: MessagesTimelineRow[] = [];
  for (const [index, row] of rows.entries()) {
    if (row.kind === "message" && messageRowsWithoutMeta.has(row.id)) {
      result.push({
        ...row,
        showAssistantMeta: false,
        showAssistantCopyButton: false,
        assistantMetaBelow: true,
      });
    } else {
      result.push(row);
    }
    const metaRow = metaRowsAfterIndex.get(index);
    if (metaRow) {
      result.push(metaRow);
    }
  }
  return result;
}

// Hide delegation rows only when task ids identify durable child cards; prompts can repeat.
function withoutSubagentDelegationRows(entries: ReadonlyArray<TimelineEntry>) {
  const childrenByRun = new Map<RunId, Set<string>>();
  for (const entry of entries) {
    if (entry.kind !== "event" || entry.projectedItem.item.type !== "subagent") continue;
    const item = entry.projectedItem.item;
    if (item.origin !== "app_owned" || item.runId === null) continue;
    const children = childrenByRun.get(item.runId) ?? new Set<string>();
    children.add(item.subagentId);
    childrenByRun.set(item.runId, children);
  }
  return entries.filter((entry) => {
    if (entry.kind !== "work" || workEntryDisplayIndicatesToolFailure(entry.entry)) return true;
    const item = entry.entry.projectedItem?.item ?? entry.entry.structuredPayload;
    if (
      item?.type !== "dynamic_tool" ||
      item.runId === null ||
      (item.status !== "running" && item.status !== "completed") ||
      resolveT3McpToolDefinition(item.toolName)?.summaryAction !== "delegate"
    )
      return true;
    const output = compactDynamicToolOutput(item.output);
    if (output?.isError) return true;
    if (output?.taskId !== undefined) {
      return !childrenByRun.get(item.runId)?.has(output.taskId);
    }
    return true;
  });
}

const supersededReasoningEntries = new WeakMap<TimelineEntry, TimelineEntry>();

function settleSupersededReasoning(entries: ReadonlyArray<TimelineEntry>) {
  return entries.map((entry, index) => {
    if (
      index === entries.length - 1 ||
      entry.kind !== "work" ||
      entry.entry.itemType !== "reasoning" ||
      entry.entry.toolLifecycleStatus !== "inProgress"
    ) {
      return entry;
    }
    let settled = supersededReasoningEntries.get(entry);
    if (!settled) {
      settled = { ...entry, entry: { ...entry.entry, toolLifecycleStatus: "completed" } };
      supersededReasoningEntries.set(entry, settled);
    }
    return settled;
  });
}

function withoutRetriedPrompts(entries: ReadonlyArray<TimelineEntry>) {
  if (
    !entries.some((entry) => entry.kind === "message" && entry.message.retryOfRunId !== undefined)
  ) {
    return entries;
  }
  return entries.filter(
    (entry) => entry.kind !== "message" || entry.message.retryOfRunId === undefined,
  );
}

function systemNoticeDedupeKey(entry: Extract<TimelineEntry, { kind: "work" }>): string | null {
  if (entry.entry.itemType !== "system_notice") return null;
  const item = entry.entry.projectedItem?.item ?? entry.entry.structuredPayload;
  const level = item?.type === "system_notice" ? (item.level ?? "warning") : "warning";
  const mcpSignIn =
    item?.type === "system_notice" && item.mcpSignIn !== undefined
      ? `${item.mcpSignIn.server}:${item.mcpSignIn.requested === true ? "req" : "opt"}`
      : "";
  return `${entry.entry.runId ?? ""}\0${entry.attempt?.id ?? ""}\0${level}\0${mcpSignIn}\0${entry.entry.label.trim()}`;
}

const deduplicatedSystemNoticeEntries = new WeakMap<
  Extract<TimelineEntry, { kind: "work" }>,
  {
    readonly count: number;
    readonly latest: Extract<TimelineEntry, { kind: "work" }>;
    readonly entry: Extract<TimelineEntry, { kind: "work" }>;
  }
>();

function deduplicateSystemNotices(
  entries: ReadonlyArray<TimelineEntry>,
): ReadonlyArray<TimelineEntry> {
  const indexByRunKey = new Map<string, number>();
  const groups: Array<{
    readonly first: Extract<TimelineEntry, { kind: "work" }>;
    latest: Extract<TimelineEntry, { kind: "work" }>;
    count: number;
    readonly outIndex: number;
  }> = [];
  const out: TimelineEntry[] = [];
  let lastRunlessKey: string | null = null;
  let lastRunlessGroup: (typeof groups)[number] | null = null;
  let collapsedAny = false;

  for (const entry of entries) {
    if (entry.kind !== "work") {
      lastRunlessKey = null;
      lastRunlessGroup = null;
      out.push(entry);
      continue;
    }
    const key = systemNoticeDedupeKey(entry);
    if (key === null) {
      lastRunlessKey = null;
      lastRunlessGroup = null;
      out.push(entry);
      continue;
    }
    if (entry.entry.runId != null) {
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
      groups.push({ first: entry, latest: entry, count: 1, outIndex: out.length });
      out.push(entry);
      continue;
    }
    if (lastRunlessKey === key && lastRunlessGroup !== null) {
      lastRunlessGroup.count += 1;
      lastRunlessGroup.latest = entry;
      collapsedAny = true;
      continue;
    }
    const group = { first: entry, latest: entry, count: 1, outIndex: out.length };
    groups.push(group);
    lastRunlessKey = key;
    lastRunlessGroup = group;
    out.push(entry);
  }

  if (!collapsedAny) return entries;

  for (const group of groups) {
    if (group.count <= 1) continue;
    const cached = deduplicatedSystemNoticeEntries.get(group.first);
    if (cached && cached.count === group.count && cached.latest === group.latest) {
      out[group.outIndex] = cached.entry;
      continue;
    }
    const latestPayload = group.latest.entry.structuredPayload;
    const latestProjected = group.latest.entry.projectedItem;
    const merged: Extract<TimelineEntry, { kind: "work" }> = {
      ...group.first,
      entry: {
        ...group.first.entry,
        ...(isActionableSystemNotice(group.latest)
          ? {
              ...(latestPayload ? { structuredPayload: latestPayload } : {}),
              ...(latestProjected ? { projectedItem: latestProjected } : {}),
            }
          : {}),
        repeatCount: group.count,
      },
    };
    deduplicatedSystemNoticeEntries.set(group.first, {
      count: group.count,
      latest: group.latest,
      entry: merged,
    });
    out[group.outIndex] = merged;
  }
  return out;
}

function workShownAsFinalAnswerOnly(
  entry: TimelineEntry,
  pendingApprovalRequestIds: ReadonlySet<RuntimeRequestId> | undefined,
  childApprovalThreadIds: ReadonlySet<ThreadId> | undefined,
): boolean {
  if (entry.kind === "event") {
    return (
      entry.projectedItem.item.type !== "subagent" ||
      subagentItemMatchesChildApproval(entry.projectedItem.item, childApprovalThreadIds)
    );
  }
  if (entry.kind !== "work") return true;
  const work = entry.entry;
  const item = work.projectedItem?.item;
  return (
    (item?.type === "approval_request" &&
      pendingApprovalRequestIds?.has(item.requestId) === true) ||
    work.questionAnswer !== undefined ||
    isActionableSystemNotice(entry) ||
    timelineEntryIsCompaction(entry) ||
    timelineEntryStartsResponse(entry) ||
    work.tone === "error" ||
    work.sourceActivityKind === "runtime.error" ||
    (work.itemType === "error" && work.toolLifecycleStatus !== "completed")
  );
}

function deriveInFlightSteerAnswerIds(entries: ReadonlyArray<TimelineEntry>): ReadonlySet<string> {
  const ids = new Set<string>();
  let awaitingReply = false;
  let candidate: string | null = null;
  for (const entry of entries) {
    if (entry.kind === "work" && entry.entry.itemType === "reasoning") continue;
    const reply = entry.kind === "message" && entry.message.role === "assistant" ? entry : null;
    if (candidate !== null && reply !== null) ids.add(candidate);
    candidate = null;
    if (timelineEntryIsSteer(entry)) {
      awaitingReply = true;
    } else if (entry.kind === "message" && entry.message.role === "user") {
      awaitingReply = false;
    } else if (reply !== null && awaitingReply) {
      candidate = reply.message.id;
      awaitingReply = false;
    }
  }
  return ids;
}

export function liveAnswerPreview(entries: ReadonlyArray<TimelineEntry>): string | null {
  const boundary = lastResponseBoundaryIndex(entries);
  for (let index = entries.length - 1; index > boundary; index -= 1) {
    const entry = entries[index]!;
    const text =
      entry.kind === "message" && entry.message.role === "assistant"
        ? entry.message.text
        : entry.kind === "work" && entry.entry.itemType === "reasoning"
          ? (entry.entry.detail ?? "")
          : "";
    const line = liveThoughtLine(text);
    if (line !== "") return line;
  }
  return null;
}

/** Reads entries before tool visibility filters them, so hidden newer parent work still counts. */
function runningSubagentsAtRunTail(entries: ReadonlyArray<TimelineEntry>, runId: RunId): number {
  let running = 0;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    // The run's own finished reply is the parent parking on the children, not new work.
    if (
      entry.kind === "message" &&
      entry.message.role === "assistant" &&
      !entry.message.streaming &&
      entry.message.runId === runId
    ) {
      continue;
    }
    if (entry.kind !== "event") break;
    const { item } = entry.projectedItem;
    if (item.type !== "subagent" || item.runId !== runId) break;
    if (isLiveSubagentTurnItem(item)) running += 1;
  }
  return running;
}

type RowEntriesInput = Pick<
  MessagesTimelineRowsInput,
  | "timelineEntries"
  | "toolCallVisibility"
  | "revealedMessageId"
  | "isWorking"
  | "latestRun"
  | "runningRunId"
  | "pendingApprovalRequestIds"
  | "childApprovalThreadIds"
>;

// Row derivation and the working window filter the same entries on one update.
const rowEntriesCache = new WeakMap<
  ReadonlyArray<TimelineEntry>,
  { readonly input: RowEntriesInput; readonly entries: ReadonlyArray<TimelineEntry> }
>();

function timelineRowEntries(input: RowEntriesInput) {
  const cached = rowEntriesCache.get(input.timelineEntries);
  if (
    cached !== undefined &&
    (cached.input.toolCallVisibility ?? "showAll") === (input.toolCallVisibility ?? "showAll") &&
    (cached.input.revealedMessageId ?? null) === (input.revealedMessageId ?? null) &&
    cached.input.isWorking === input.isWorking &&
    shallow(cached.input.latestRun ?? null, input.latestRun ?? null) &&
    (cached.input.runningRunId ?? null) === (input.runningRunId ?? null) &&
    shallow(cached.input.pendingApprovalRequestIds, input.pendingApprovalRequestIds) &&
    shallow(cached.input.childApprovalThreadIds, input.childApprovalThreadIds)
  ) {
    return cached.entries;
  }
  const entries = filterRowEntries(input);
  rowEntriesCache.set(input.timelineEntries, { input, entries });
  return entries;
}

/**
 * Hides synthetic assistant error replies that repeat a failed turn's root error item
 * so the timeline renders the failure once. Real partial answers stay untouched.
 */
function withoutDuplicateFailureReplies(
  timelineEntries: ReadonlyArray<TimelineEntry>,
): ReadonlyArray<TimelineEntry> {
  const failuresByRunId = new Map<RunId, string[]>();
  const failuresByRunlessTurn = new Map<number, string[]>();
  let runlessTurn = 0;
  let hasFailures = false;
  for (const entry of timelineEntries) {
    if (timelineEntryStartsResponse(entry)) {
      runlessTurn += 1;
      continue;
    }
    const failedItem = timelineEntryFailedItem(entry);
    if (failedItem === null) continue;
    hasFailures = true;
    if (failedItem.runId !== null) {
      const list = failuresByRunId.get(failedItem.runId) ?? [];
      list.push(failedItem.failure.message);
      failuresByRunId.set(failedItem.runId, list);
    } else {
      const list = failuresByRunlessTurn.get(runlessTurn) ?? [];
      list.push(failedItem.failure.message);
      failuresByRunlessTurn.set(runlessTurn, list);
    }
  }
  if (!hasFailures) return timelineEntries;
  runlessTurn = 0;
  let droppedAny = false;
  const kept: TimelineEntry[] = [];
  for (const entry of timelineEntries) {
    if (timelineEntryStartsResponse(entry)) {
      runlessTurn += 1;
    } else if (
      entry.kind === "message" &&
      entry.message.role === "assistant" &&
      !entry.message.streaming &&
      (entry.message.attachments?.length ?? 0) === 0
    ) {
      const failures =
        entry.message.runId != null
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
    kept.push(entry);
  }
  return droppedAny ? kept : timelineEntries;
}

function filterRowEntries(input: RowEntriesInput) {
  const visibility = input.toolCallVisibility ?? "showAll";
  const entries = deduplicateSystemNotices(
    withoutDuplicateFailureReplies(
      withoutSupersededBlankReplies(withoutRetriedPrompts(input.timelineEntries)),
    ),
  );
  let shown = entries;
  if (visibility === "zen") {
    const answering = input.isWorking && input.latestRun?.turnEnded !== true;
    const answeringRunId = answering
      ? deriveUnsettledRunId(input.latestRun ?? null, input.runningRunId ?? null)
      : null;
    const answeringFrom = answering ? lastResponseBoundaryIndex(entries) + 1 : entries.length;
    const terminalIds = deriveTerminalAssistantMessageIds(entries);
    const steerAnswerIds = deriveInFlightSteerAnswerIds(entries);
    const retainedReplyIds = retainedAssistantReplyEntryIds(entries);
    const foldRetainedIds = deriveFoldRetainedAssistantEntryIds(entries);
    shown = entries.filter((entry, index) => {
      if (entry.kind !== "message") {
        return workShownAsFinalAnswerOnly(
          entry,
          input.pendingApprovalRequestIds,
          input.childApprovalThreadIds,
        );
      }
      const { message } = entry;
      return (
        message.role !== "assistant" ||
        message.id === input.revealedMessageId ||
        steerAnswerIds.has(message.id) ||
        retainedReplyIds.has(entry.id) ||
        ((terminalIds.has(message.id) || foldRetainedIds.has(entry.id)) &&
          index < answeringFrom &&
          (answeringRunId === null || message.runId !== answeringRunId))
      );
    });
  } else if (visibility !== "showAll") {
    shown = entries.filter(
      (entry) =>
        entry.kind !== "work" ||
        !workEntryHiddenByToolCallVisibility(entry.entry, visibility) ||
        // Keep deferred-turn anchors so their fold stays reachable even when tool calls are hidden.
        entry.entry.projectedItem?.item.deferredWork?.deferredTurn === true,
    );
  }
  return withoutSubagentDelegationRows(settleSupersededReasoning(shown));
}

function deriveTimelineTurnFolds(
  input: Pick<
    MessagesTimelineRowsInput,
    | "timelineEntries"
    | "latestRun"
    | "usageLimitRunId"
    | "isWorking"
    | "runlessWorkActive"
    | "runningRunId"
    | "toolCallVisibility"
    | "revealedMessageId"
    | "turnWorkFold"
    | "childApprovalThreadIds"
  >,
) {
  if (input.toolCallVisibility === "zen") return new Map<string, TurnFold>();
  const timelineEntries = timelineRowEntries(input);
  const failedRunIds = failedTimelineRunIds(timelineEntries, input.latestRun ?? null);
  const unsettledRunId = deriveUnsettledRunId(input.latestRun ?? null, input.runningRunId ?? null);
  const activeVisualResponseRunIds = deriveActiveVisualResponseRunIds({
    timelineEntries,
    unsettledRunId,
    isWorking: input.isWorking,
    turnWorkFold: input.turnWorkFold,
  });
  const terminalAssistantMessageIds = deriveTerminalAssistantMessageIds(timelineEntries);
  if (input.turnWorkFold !== true) {
    return deriveMainTurnFolds({
      timelineEntries,
      terminalAssistantMessageIds,
      latestRun: input.latestRun ?? null,
      unfoldedRunIds: activeVisualResponseRunIds,
      runlessWorkActive: input.isWorking && input.runlessWorkActive === true,
      liveSubagentEntryIds: liveSubagentCardEntryIds(timelineEntries, input.childApprovalThreadIds),
      retainedAssistantReplyEntryIds: new Set([
        ...retainedAssistantReplyEntryIds(timelineEntries),
        ...deriveFoldRetainedAssistantEntryIds(input.timelineEntries),
      ]),
      resolve: m,
    });
  }
  return deriveTurnFolds({
    timelineEntries,
    terminalAssistantMessageIds,
    latestRun: input.latestRun ?? null,
    unfoldedRunIds: activeVisualResponseRunIds,
    failedRunIds,
    usageLimitRunId: input.usageLimitRunId ?? null,
    runlessWorkActive: input.isWorking && input.runlessWorkActive === true,
    // Fold membership does not depend on the diff stat the fold header shows.
    turnDiffSummaries: [],
    liveSubagentEntryIds: liveSubagentCardEntryIds(timelineEntries, input.childApprovalThreadIds),
    retainedAssistantReplyEntryIds: new Set([
      ...retainedAssistantReplyEntryIds(timelineEntries),
      ...deriveFoldRetainedAssistantEntryIds(input.timelineEntries),
    ]),
    durationRowForBareReply: input.toolCallVisibility !== "hideAll",
    resolve: m,
  });
}

export function deriveMessagesTimelineRows(
  input: {
    timelineEntries: ReadonlyArray<TimelineEntry>;
    pendingApprovalRequestIds?: ReadonlySet<RuntimeRequestId>;
    childApprovalThreadIds?: ReadonlySet<ThreadId>;
    latestRun?: TimelineLatestRun | null;
    usageLimitRunId?: RunId | null;
    runningRunId?: RunId | null;
    expandedRunIds?: ReadonlySet<RunId>;
    expandedAttemptIds?: ReadonlySet<RunAttemptId>;
    expandedWorkGroupIds?: ReadonlySet<string>;
    isWorking: boolean;
    /** Native subagent work has no app run; runless entries form the live response. */
    runlessWorkActive?: boolean;
    activeTurnStartedAt?: string | null;
    turnDiffSummaries: ReadonlyArray<TurnDiffSummary>;
    supportsConversationRollback: boolean;
    threadStartCheckpointAvailable?: boolean;
    historyGaps?: ReadonlyArray<ThreadHistoryGapSeam> | undefined;
    availableRevertTurnCounts?: ReadonlyMap<RunId | null, number> | undefined;
    worktreeSetup?: WorktreeSetupSnapshot | null;
    toolCallVisibility?: ToolCallVisibility;
    revealedMessageId?: MessageId | null;
    /** Commands and skills of the thread's provider, for telling a command from a path. */
    slashCommands?: SlashCommandCatalog;
    /** Labs: the redesign's turn folds. Off keeps main's. */
    turnWorkFold?: boolean;
  },
  resolve: MessageResolver = m,
): MessagesTimelineRow[] {
  const timelineEntries = timelineRowEntries(input);
  const embeddedResultRunIds = new Set<RunId>();
  for (const entry of timelineEntries) {
    if ((entry.kind === "html-render" || entry.kind === "mcp-app") && entry.runId !== null) {
      embeddedResultRunIds.add(entry.runId);
    }
  }
  const isPendingApproval = (entry: WorkLogEntry) => {
    const item = entry.projectedItem?.item;
    return (
      item?.type === "approval_request" &&
      input.pendingApprovalRequestIds?.has(item.requestId) === true
    );
  };
  const unsettledRunId = deriveUnsettledRunId(input.latestRun ?? null, input.runningRunId ?? null);
  const activeTurnStartedAt = minIsoTimestamp(
    minIsoTimestamp(
      input.activeTurnStartedAt ?? null,
      runFirstAttemptStartedAt(timelineEntries, unsettledRunId),
    ),
    input.latestRun?.completedAt === null ? preparedRunStartedAt(input.latestRun) : null,
  );
  const revertTurnCountByUserMessageId = input.supportsConversationRollback
    ? deriveRevertTurnCountByUserMessageId({
        timelineEntries: input.timelineEntries,
        checkpoints: input.turnDiffSummaries,
        historyGaps: input.historyGaps,
        threadStartCheckpointAvailable: input.threadStartCheckpointAvailable === true,
        unsettledRunId,
        availableRevertTurnCounts: input.availableRevertTurnCounts,
      })
    : new Map<MessageId, number>();
  const nextRows: MessagesTimelineRow[] = [];
  const terminalAssistantMessageIds = deriveTerminalAssistantMessageIds(timelineEntries);
  const failedRunIds = failedTimelineRunIds(timelineEntries, input.latestRun ?? null);
  const stoppedRunIds = stoppedTimelineRunIds(timelineEntries, input.latestRun ?? null);
  // A standalone `/compact` and the compaction its run reports are one row.
  const compactionByRunId = new Map<RunId, WorkLogEntry>();
  for (const entry of timelineEntries) {
    if (entry.kind !== "work" || entry.entry.sourceActivityKind !== "context-compaction") continue;
    const runId = entry.entry.runId;
    if (runId != null && !compactionByRunId.has(runId)) compactionByRunId.set(runId, entry.entry);
  }
  const mergedCompactionIds = new Set<string>();
  const liveSubagentEntryIds = liveSubagentCardEntryIds(
    timelineEntries,
    input.childApprovalThreadIds,
  );
  const retainedAssistantReplyIds = retainedAssistantReplyEntryIds(timelineEntries);
  const supersededFoldsByAnchorEntryId = deriveSupersededAttemptFolds(
    timelineEntries,
    failedRunIds,
    liveSubagentEntryIds,
    retainedAssistantReplyIds,
  );
  const supersededWorkItemIds = new Set(
    [...supersededFoldsByAnchorEntryId.values()].flatMap((fold) => fold.deferredWorkItemIds),
  );
  const activeVisualResponseRunIds = deriveActiveVisualResponseRunIds({
    timelineEntries: timelineEntries,
    unsettledRunId,
    isWorking: input.isWorking,
    turnWorkFold: input.turnWorkFold,
  });
  const runlessWorkActive = input.isWorking && input.runlessWorkActive === true;
  const foldRetainedReplyIds =
    input.toolCallVisibility === "zen"
      ? retainedAssistantReplyIds
      : new Set([
          ...retainedAssistantReplyIds,
          ...deriveFoldRetainedAssistantEntryIds(input.timelineEntries),
        ]);
  const turnGroups =
    input.toolCallVisibility === "zen" ? null : groupTimelineEntriesByTurn(timelineEntries);
  const turnFolds =
    turnGroups === null
      ? new Map<string, TurnFold>()
      : input.turnWorkFold !== true
        ? deriveMainTurnFolds({
            timelineEntries: timelineEntries,
            terminalAssistantMessageIds,
            latestRun: input.latestRun ?? null,
            unfoldedRunIds: activeVisualResponseRunIds,
            runlessWorkActive,
            liveSubagentEntryIds,
            retainedAssistantReplyEntryIds: foldRetainedReplyIds,
            resolve,
          })
        : deriveTurnFolds({
            timelineEntries: timelineEntries,
            turnGroups,
            terminalAssistantMessageIds,
            latestRun: input.latestRun ?? null,
            unfoldedRunIds: activeVisualResponseRunIds,
            failedRunIds,
            usageLimitRunId: input.usageLimitRunId ?? null,
            runlessWorkActive,
            turnDiffSummaries: input.turnDiffSummaries,
            liveSubagentEntryIds,
            retainedAssistantReplyEntryIds: foldRetainedReplyIds,
            durationRowForBareReply: input.toolCallVisibility !== "hideAll",
            resolve,
          });
  const standaloneTrailingWorkEntryIds =
    turnGroups === null
      ? new Set<string>()
      : deriveStandaloneTrailingWorkEntryIds({
          turnGroups,
          terminalAssistantMessageIds,
          unfoldedRunIds: activeVisualResponseRunIds,
          runlessWorkActive,
        });
  const timelineEntryById = new Map(timelineEntries.map((entry) => [entry.id, entry]));
  const turnFoldExpanded = (fold: TurnFold) =>
    (input.expandedRunIds?.has(fold.runId) ?? false) !== turnFoldStartsOpen(fold.ending);
  const { entries: rowEntries, foldsByAnchorEntryId } = gatherOpenFoldWork(
    timelineEntries,
    turnFolds.values(),
    turnFoldExpanded,
  );
  const collapsedEntryIds = new Set<string>();
  const collapsedFoldMemberIds = new Set<string>();
  for (const fold of foldsByAnchorEntryId.values()) {
    for (const entryId of turnFoldExpanded(fold) ? fold.endingEntryIds : fold.hiddenEntryIds) {
      collapsedEntryIds.add(entryId);
    }
    if (!turnFoldExpanded(fold)) {
      for (const entryId of fold.entryIds) {
        collapsedFoldMemberIds.add(entryId);
      }
    }
  }
  const collapsedSupersededEntryIds = new Set<string>();
  for (const fold of supersededFoldsByAnchorEntryId.values()) {
    if (!input.expandedAttemptIds?.has(fold.attemptId)) {
      for (const entryId of fold.hiddenEntryIds) {
        collapsedSupersededEntryIds.add(entryId);
      }
    }
  }
  if (input.pendingApprovalRequestIds?.size) {
    for (const entry of timelineEntries) {
      if (entry.kind === "work" && isPendingApproval(entry.entry)) {
        collapsedEntryIds.delete(entry.id);
        collapsedSupersededEntryIds.delete(entry.id);
      }
    }
  }
  const runIdIsActiveResponse = (runId: RunId | null | undefined) =>
    runId == null ? runlessWorkActive : activeVisualResponseRunIds.has(runId);
  const workEntryIsInActiveRun = (entry: WorkLogEntry) =>
    input.isWorking &&
    entry.toolLifecycleStatus === "inProgress" &&
    (entry.runId == null ? runlessWorkActive : entry.runId === unsettledRunId);

  const activeTurnHeaderIndex = input.isWorking
    ? (input.turnWorkFold === true
        ? lastFoldResponseBoundaryIndex(timelineEntries)
        : lastResponseBoundaryIndex(timelineEntries)) + 1
    : timelineEntries.length;

  const isHiddenDeferredTurnAnchor = (entry: WorkLogEntry) =>
    input.toolCallVisibility !== undefined &&
    input.toolCallVisibility !== "showAll" &&
    input.toolCallVisibility !== "zen" &&
    workEntryHiddenByToolCallVisibility(entry, input.toolCallVisibility);

  const activeToolEntries: Array<Extract<TimelineEntry, { kind: "work" }>> = [];
  if (input.isWorking && (unsettledRunId !== null || runlessWorkActive)) {
    let tailAttemptId: string | null | undefined;
    for (let index = timelineEntries.length - 1; index >= activeTurnHeaderIndex; index -= 1) {
      const entry = timelineEntries[index]!;
      if (
        entry.kind !== "work" ||
        isHiddenDeferredTurnAnchor(entry.entry) ||
        entry.entry.tone === "error" ||
        entry.entry.sourceActivityKind === "runtime.error" ||
        entry.entry.itemType === "system_notice" ||
        entry.entry.itemType === "notification" ||
        entry.entry.itemType === "todo_list" ||
        entry.entry.questionAnswer !== undefined ||
        isPendingApproval(entry.entry) ||
        !runIdIsActiveResponse(entry.entry.runId) ||
        entry.entry.sourceActivityKind === "context-compaction" ||
        collapsedEntryIds.has(entry.id) ||
        collapsedSupersededEntryIds.has(entry.id) ||
        foldsByAnchorEntryId.has(entry.id) ||
        supersededFoldsByAnchorEntryId.has(entry.id)
      ) {
        break;
      }
      if (tailAttemptId === undefined) {
        tailAttemptId = entry.attempt?.id ?? null;
      } else if ((entry.attempt?.id ?? null) !== tailAttemptId) {
        break;
      }
      activeToolEntries.push(entry);
    }
  }
  activeToolEntries.reverse();
  const visibleActiveToolEntries = activeToolEntries.filter((entry) =>
    workEntryIsVisibleInGroup(entry.entry, true),
  );
  const activeWorkAnchor = activeToolEntries[0];
  const latestVisibleToolEntry = visibleActiveToolEntries.at(-1);
  const latestRunningToolEntry = visibleActiveToolEntries.findLast((entry) =>
    workEntryIsActiveTurnActivity(entry.entry),
  );
  const latestToolKeepsActivityLive =
    latestRunningToolEntry !== undefined ||
    (latestVisibleToolEntry !== undefined &&
      workEntryIndicatesToolSuccess(latestVisibleToolEntry.entry) &&
      !input.pendingApprovalRequestIds?.size);
  const latestToolFailed =
    latestRunningToolEntry === undefined &&
    latestVisibleToolEntry !== undefined &&
    latestVisibleToolEntry.entry.toolLifecycleStatus !== "declined" &&
    workEntryDisplayIndicatesToolFailure(latestVisibleToolEntry.entry);

  const latestThoughtEntry = visibleActiveToolEntries.findLast(
    (entry) => entry.entry.itemType === "reasoning" && (entry.entry.detail?.trim() ?? "") !== "",
  );
  const activeWorkPlacementEntryId = latestVisibleToolEntry?.id;
  const activeWorkRow =
    activeWorkAnchor && latestVisibleToolEntry && !latestToolFailed
      ? (() => {
          const groupId = workGroupId(activeWorkAnchor.id);
          return {
            kind: "work-live" as const,
            id: latestToolKeepsActivityLive
              ? LIVE_ACTIVITY_ROW_ID
              : `work-live:${activeWorkAnchor.id}`,
            createdAt: activeWorkAnchor.createdAt,
            entry: (latestRunningToolEntry ?? latestVisibleToolEntry).entry,
            groupedEntries: visibleActiveToolEntries.map((entry) => entry.entry),
            groupId,
            expanded: input.expandedWorkGroupIds?.has(groupId) ?? false,
            active: latestToolKeepsActivityLive,
            ...(latestThoughtEntry ? { thought: latestThoughtEntry.entry } : {}),
          };
        })()
      : null;
  const activeWorkEntryIds = new Set(
    activeWorkRow !== null || latestToolFailed ? activeToolEntries.map((entry) => entry.id) : [],
  );
  // A bare `/compact` turn is the compaction itself: one compaction row stands in for its prompt
  // and working indicator, from the moment the turn starts. Likewise an answered "compact before
  // continuing?" question folds into the compaction it asked for.
  const compactionRuns = new Map<RunId, OrchestrationV2IdleCompaction | undefined>();
  const compactionCommandRunIds = new Set<RunId>();
  const compactedRunIds = new Set<RunId>();
  const stoppedCompactionRunIds = new Set<RunId>();
  const pendingResumeCompactionAgeByRunId = new Map<RunId, string>();
  const resumeCompactionAgeByEntryId = new Map<string, string>();
  for (const entry of timelineEntries) {
    if (
      entry.kind === "message" &&
      entry.message.runId !== null &&
      isCompactionCommandMessage(entry.message)
    ) {
      compactionCommandRunIds.add(entry.message.runId);
      const reason = idleCompactionOf(entry.message);
      if (reason !== undefined) compactionRuns.set(entry.message.runId, reason);
    } else if (entry.kind === "work" && entry.entry.runId) {
      if (timelineEntryIsCompaction(entry)) {
        compactedRunIds.add(entry.entry.runId);
        if (
          !workEntryIsInActiveRun(entry.entry) &&
          timelineEntryIsStoppedCompaction(entry, stoppedRunIds)
        ) {
          stoppedCompactionRunIds.add(entry.entry.runId);
        }
        const age = pendingResumeCompactionAgeByRunId.get(entry.entry.runId);
        if (age !== undefined) {
          resumeCompactionAgeByEntryId.set(entry.id, age);
          pendingResumeCompactionAgeByRunId.delete(entry.entry.runId);
        }
      }
      const age = entry.entry.questionAnswer
        ? claudeResumeCompactionAge(entry.entry.questionAnswer)
        : null;
      if (age !== null) pendingResumeCompactionAgeByRunId.set(entry.entry.runId, age);
    }
  }
  const compactionTitle = (runId: RunId | null | undefined, entryId: string) => {
    if (runId == null) return undefined;
    const reason = compactionRuns.get(runId);
    if (reason !== undefined) return resolve(IDLE_COMPACTION_TITLES[reason]);
    const age = resumeCompactionAgeByEntryId.get(entryId);
    return age ? resolve(msg`Context compacted after ${{ age }} idle`) : undefined;
  };
  const activeCompactionEntry = timelineEntries.find(
    (entry): entry is Extract<TimelineEntry, { kind: "work" }> =>
      timelineEntryIsCompaction(entry) &&
      entry.kind === "work" &&
      workEntryIsInActiveRun(entry.entry),
  );
  const activeRunIsCompaction =
    input.isWorking && unsettledRunId !== null && compactionRuns.has(unsettledRunId);
  // The item can finish before its run settles; only other work should keep activity visible.
  const compactionRunFinished =
    activeRunIsCompaction &&
    compactedRunIds.has(unsettledRunId) &&
    activeCompactionEntry === undefined;
  const compactionOnlyRunFinished =
    compactionRunFinished &&
    !timelineEntries.some(
      (entry) =>
        timelineEntryRunId(entry) === unsettledRunId &&
        !timelineEntryIsCompaction(entry) &&
        !(entry.kind === "message" && isCompactionCommandMessage(entry.message)),
    );
  const runningCompactionRunId =
    activeRunIsCompaction && !compactionRunFinished ? unsettledRunId : null;
  // Compacting on return holds back the message the user just sent, so the working row says why
  // it is waiting. Any other compaction shows only its live divider, never both.
  const compactsOnReturn =
    runningCompactionRunId !== null && compactionRuns.get(runningCompactionRunId) === "onReturn";
  // The question is answered mid-turn, so the row times this compaction, not the turn.
  const resumeCompactionEntry =
    activeCompactionEntry?.entry.runId != null &&
    resumeCompactionAgeByEntryId.has(activeCompactionEntry.id)
      ? activeCompactionEntry
      : undefined;
  const activeCompactionRunId = compactsOnReturn
    ? runningCompactionRunId
    : (resumeCompactionEntry?.entry.runId ?? null);
  const endedRunId = input.latestRun?.turnEnded === true ? input.latestRun.runId : null;
  const zenAnswerLanded =
    input.toolCallVisibility === "zen" &&
    endedRunId !== null &&
    timelineEntries.findLastIndex((entry) => timelineEntryRunId(entry) === endedRunId) >=
      activeTurnHeaderIndex;
  const workingRowSuppressed =
    compactionOnlyRunFinished ||
    zenAnswerLanded ||
    (runningCompactionRunId !== null && activeCompactionRunId === null);
  const appendWorkingRow = () => {
    if (workingRowSuppressed) return;
    nextRows.push({
      kind: "working",
      id: "working-indicator-row",
      createdAt:
        (compactsOnReturn ? undefined : resumeCompactionEntry?.entry.createdAt) ??
        activeTurnStartedAt,
      ...(activeCompactionRunId !== null ? { compacting: true as const } : {}),
    });
  };
  let hasActivityRow = false;
  const hasActiveCompaction =
    activeCompactionEntry !== undefined || (activeRunIsCompaction && !compactionRunFinished);
  const appendActiveWorkRows = () => {
    if (activeWorkRow === null) return;
    nextRows.push(activeWorkRow);
    hasActivityRow ||= activeWorkRow.active;
    if (activeWorkRow.expanded) {
      nextRows.push(
        expandedWorkGroupRow(
          activeWorkRow.groupId,
          activeWorkRow.createdAt,
          activeWorkRow.groupedEntries,
        ),
      );
    }
    nextRows.push(
      ...viewedImagesRows(
        activeWorkRow.groupId,
        activeWorkRow.createdAt,
        activeWorkRow.groupedEntries,
        activeWorkAnchor!.id,
        activeWorkRow.entry.runId ?? null,
      ),
    );
  };

  const timelineSlashCommand = (message: ChatMessage): TimelineSlashCommand | null => {
    const parsed = parseSlashCommandMessage(
      message.text,
      input.slashCommands ?? EMPTY_SLASH_COMMAND_CATALOG,
    );
    if (!parsed) return null;
    const standalone = parsed.standalone && (message.attachments?.length ?? 0) === 0;
    const runId = message.runId ?? null;
    const compaction =
      standalone && !parsed.skill && parsed.name === "compact" && runId !== null
        ? compactionByRunId.get(runId)
        : undefined;
    if (compaction) mergedCompactionIds.add(compaction.id);
    const compactionItem = compaction?.projectedItem?.item;
    const compactionFailed =
      compactionItem?.type === "compaction" && compactionItem.status === "failed";
    const compactionStopped =
      compactionItem?.type === "compaction" &&
      (compactionItem.status === "cancelled" || compactionItem.status === "interrupted");
    const state: SlashCommandState =
      runId === null
        ? input.isWorking
          ? "running"
          : "done"
        : runId === unsettledRunId
          ? "running"
          : compactionFailed || failedRunIds.has(runId)
            ? "failed"
            : compactionStopped || stoppedRunIds.has(runId)
              ? "stopped"
              : "done";
    return {
      ...parsed,
      standalone,
      state,
      result:
        compactionFailed && compactionItem.summary?.trim()
          ? compactionItem.summary.trim()
          : compactionItem?.type === "compaction" &&
              state === "done" &&
              compactionItem.beforeTokenCount !== undefined &&
              compactionItem.afterTokenCount !== undefined
            ? `${formatTokens(compactionItem.beforeTokenCount)} → ${formatTokens(compactionItem.afterTokenCount)} tokens`
            : null,
    };
  };

  for (let index = 0; index < rowEntries.length; index += 1) {
    const timelineEntry = rowEntries[index];
    if (!timelineEntry) {
      continue;
    }

    if (input.isWorking && index === activeTurnHeaderIndex) {
      appendWorkingRow();
    }

    if (timelineEntry.id === activeWorkPlacementEntryId) {
      appendActiveWorkRows();
    }

    const turnFold = foldsByAnchorEntryId.get(timelineEntry.id);
    if (turnFold) {
      const expanded = turnFoldExpanded(turnFold);
      const deferredWorkItemIds = [...turnFold.entryIds].flatMap((entryId) => {
        const entry = timelineEntryById.get(entryId);
        return entry?.kind === "work" &&
          entry.entry.projectedItem?.item.deferredWork &&
          !supersededWorkItemIds.has(String(entry.entry.projectedItem.sourceItemId))
          ? [String(entry.entry.projectedItem.sourceItemId)]
          : [];
      });
      nextRows.push({
        kind: "turn-fold",
        id: `turn-fold:${turnFold.runId}`,
        ...(deferredWorkItemIds.length > 0 ? { deferredWorkItemIds } : {}),
        createdAt: turnFold.createdAt,
        historyEndOrdinal: expanded
          ? timelineEntryHistoryOrdinal(timelineEntry)
          : timelineEntryHistoryOrdinal(
              timelineEntryById.get([...turnFold.hiddenEntryIds].at(-1)!),
            ),
        runId: turnFold.runId,
        label: turnFold.label,
        ending: turnFold.ending,
        diff: turnFold.diff,
        expanded,
        foldable: [...turnFold.hiddenEntryIds].some(
          (entryId) => !turnFold.endingEntryIds.has(entryId),
        ),
        failureMessage: turnFold.failureMessage,
        noticeMessage: turnFold.noticeMessage,
        resetAt: turnFold.resetAt,
      });
    }

    // A turn stopped before any work anchors its fold here, so it goes after it.
    if (
      collapsedEntryIds.has(timelineEntry.id) ||
      (timelineEntry.kind === "event" &&
        (timelineEntry.projectedItem.item.type === "handoff" ||
          timelineEntry.projectedItem.item.type === "run_interrupt_request" ||
          (timelineEntry.projectedItem.item.type === "run_interrupt_result" &&
            timelineEntry.projectedItem.item.runId !== null &&
            (compactionCommandRunIds.has(timelineEntry.projectedItem.item.runId) ||
              stoppedCompactionRunIds.has(timelineEntry.projectedItem.item.runId)))))
    ) {
      continue;
    }

    if (timelineEntry.kind === "work" && isHiddenDeferredTurnAnchor(timelineEntry.entry)) {
      continue;
    }
    const supersededFold = supersededFoldsByAnchorEntryId.get(timelineEntry.id);
    if (supersededFold) {
      const expanded = input.expandedAttemptIds?.has(supersededFold.attemptId) ?? false;
      nextRows.push({
        kind: "attempt-fold",
        deferredWorkItemIds: supersededFold.deferredWorkItemIds,
        id: `attempt-fold:${supersededFold.attemptId}`,
        createdAt: supersededFold.createdAt,
        historyEndOrdinal: expanded
          ? timelineEntryHistoryOrdinal(timelineEntry)
          : timelineEntryHistoryOrdinal(
              timelineEntryById.get([...supersededFold.hiddenEntryIds].at(-1)!),
            ),
        runId: supersededFold.runId,
        attemptId: supersededFold.attemptId,
        label: resolve(msg("Superseded attempt")),
        expanded,
      });
    }

    if (collapsedSupersededEntryIds.has(timelineEntry.id)) {
      continue;
    }

    if (activeWorkEntryIds.has(timelineEntry.id)) {
      continue;
    }

    if (
      timelineEntry.kind === "work" &&
      timelineEntry.entry.sourceActivityKind === "context-compaction"
    ) {
      const active = workEntryIsInActiveRun(timelineEntry.entry);
      if (mergedCompactionIds.has(timelineEntry.id)) continue;
      if (
        active &&
        activeCompactionRunId !== null &&
        timelineEntry.entry.runId === activeCompactionRunId
      )
        continue;
      const compaction = timelineEntry.entry.structuredPayload;
      const compactionRunId = timelineEntry.entry.runId;
      const title = compactionTitle(compactionRunId, timelineEntry.id);
      const reason = compactionRunId == null ? undefined : compactionRuns.get(compactionRunId);
      const failed = compaction?.type === "compaction" && compaction.status === "failed";
      const failure = failed ? compaction.summary?.trim() || undefined : undefined;
      const stopped =
        compaction?.type === "compaction" &&
        (compaction.status === "cancelled" ||
          compaction.status === "interrupted" ||
          (!active &&
            isOrchestrationV2WorkActive(compaction.status) &&
            compactionRunId != null &&
            stoppedRunIds.has(compactionRunId)));
      const compacted =
        !(active && reason) &&
        !stopped &&
        compaction?.type === "compaction" &&
        compaction.status !== "failed" &&
        !isOrchestrationV2WorkActive(compaction.status);
      nextRows.push({
        kind: "context-compaction",
        id: timelineEntry.id,
        historyEndOrdinal: timelineEntryHistoryOrdinal(timelineEntry),
        ...(title ? { title } : {}),
        ...(compacted ? { compacted: true } : {}),
        ...(failed ? { failed: true } : {}),
        ...(failure ? { failure } : {}),
        createdAt: timelineEntry.createdAt,
        label:
          active && reason
            ? resolve(IDLE_COMPACTING_LABELS[reason])
            : stopped
              ? resolve(msg("Context compaction stopped"))
              : timelineEntry.entry.label,
        tokenCounts:
          compaction?.type === "compaction" && compacted
            ? contextCompactionTokenCounts(compaction)
            : null,
        active,
      });
      continue;
    }

    if (
      timelineEntry.kind === "work" &&
      timelineEntry.entry.runId != null &&
      compactedRunIds.has(timelineEntry.entry.runId) &&
      timelineEntry.entry.questionAnswer !== undefined &&
      claudeResumeCompactionAge(timelineEntry.entry.questionAnswer) !== null
    ) {
      continue;
    }

    if (timelineEntry.kind === "work") {
      if (
        isPendingApproval(timelineEntry.entry) ||
        (timelineEntry.entry.itemType === "error" &&
          timelineEntry.entry.toolLifecycleStatus === "failed") ||
        timelineEntry.entry.tone === "error" ||
        timelineEntry.entry.sourceActivityKind === "runtime.error" ||
        timelineEntry.entry.itemType === "system_notice" ||
        timelineEntry.entry.itemType === "notification" ||
        timelineEntry.entry.itemType === "todo_list" ||
        timelineEntry.entry.questionAnswer !== undefined
      ) {
        nextRows.push({
          kind: "work",
          id: timelineEntry.id,
          createdAt: timelineEntry.createdAt,
          groupedEntries: [timelineEntry.entry],
          isExpandedToolGroup: false,
        });
        continue;
      }
      const groupedEntries = [timelineEntry.entry];
      let cursor = index + 1;
      if (!standaloneTrailingWorkEntryIds.has(timelineEntry.id)) {
        while (cursor < rowEntries.length) {
          const nextEntry = rowEntries[cursor];
          if (
            !nextEntry ||
            nextEntry.kind !== "work" ||
            standaloneTrailingWorkEntryIds.has(nextEntry.id) ||
            isHiddenDeferredTurnAnchor(nextEntry.entry) ||
            nextEntry.entry.sourceActivityKind === "context-compaction" ||
            (nextEntry.entry.itemType === "error" &&
              nextEntry.entry.toolLifecycleStatus === "failed") ||
            nextEntry.entry.tone === "error" ||
            nextEntry.entry.sourceActivityKind === "runtime.error" ||
            nextEntry.entry.itemType === "system_notice" ||
            nextEntry.entry.itemType === "notification" ||
            nextEntry.entry.itemType === "todo_list" ||
            nextEntry.entry.questionAnswer !== undefined ||
            isPendingApproval(nextEntry.entry) ||
            activeWorkEntryIds.has(nextEntry.id) ||
            collapsedEntryIds.has(nextEntry.id) ||
            collapsedSupersededEntryIds.has(nextEntry.id) ||
            foldsByAnchorEntryId.has(nextEntry.id) ||
            supersededFoldsByAnchorEntryId.has(nextEntry.id) ||
            (nextEntry.entry.runId ?? null) !== (timelineEntry.entry.runId ?? null) ||
            nextEntry.attempt?.id !== timelineEntry.attempt?.id
          ) {
            break;
          }
          groupedEntries.push(nextEntry.entry);
          cursor += 1;
        }
      }
      const visibleGroupedEntries = groupedEntries.filter((entry) =>
        workEntryIsVisibleInGroup(
          entry,
          workEntryIsInActiveRun(entry) ||
            (entry.toolLifecycleStatus === "inProgress" &&
              entry.runId != null &&
              entry.runId !== unsettledRunId &&
              failedRunIds.has(entry.runId)),
        ),
      );
      if (visibleGroupedEntries.length > 0) {
        const activeInProgressToolEntries = visibleGroupedEntries.filter(workEntryIsInActiveRun);
        if (activeInProgressToolEntries.length > 0) {
          const groupId = workGroupId(timelineEntry.id);
          const expanded = input.expandedWorkGroupIds?.has(groupId) ?? false;
          const latestActiveToolEntry = activeInProgressToolEntries.at(-1)!;
          nextRows.push({
            kind: "work-live",
            id: `work-live:${timelineEntry.id}`,
            createdAt: timelineEntry.createdAt,
            entry: latestActiveToolEntry,
            groupedEntries: visibleGroupedEntries,
            groupId,
            expanded,
            active: true,
          });
          hasActivityRow = true;
          if (expanded) {
            nextRows.push(
              expandedWorkGroupRow(groupId, timelineEntry.createdAt, visibleGroupedEntries),
            );
          }
        } else if (
          visibleGroupedEntries.length === 1 &&
          workLogEntryIsToolLike(visibleGroupedEntries[0]!)
        ) {
          const singleEntry = visibleGroupedEntries[0]!;
          const displayLabel =
            toolGroupAction(singleEntry) === "edit"
              ? summarizeToolGroup(visibleGroupedEntries, resolve).summary
              : singleToolCallLabel(singleEntry, resolve);
          nextRows.push({
            kind: "work",
            id: timelineEntry.id,
            createdAt: timelineEntry.createdAt,
            groupedEntries: visibleGroupedEntries,
            isExpandedToolGroup: false,
            ...(displayLabel === undefined ? {} : { displayLabel }),
          });
        } else {
          const groupId = workGroupId(timelineEntry.id);
          const expanded = input.expandedWorkGroupIds?.has(groupId) ?? false;
          const summaryKind = toolGroupSummaryKind(visibleGroupedEntries);
          const primarySourceEntry = visibleGroupedEntries.find(
            (entry) => entry.toolSource !== undefined,
          );
          const primarySourceKey = primarySourceEntry?.toolSource?.key;
          const primarySourceIcon = primarySourceKey
            ? (visibleGroupedEntries.find(
                (entry) =>
                  entry.toolSource?.key === primarySourceKey && entry.toolIcon !== undefined,
              )?.toolIcon ?? primarySourceEntry?.toolSource?.icon)
            : undefined;
          const groupToolSurface =
            primarySourceEntry?.toolSurface ??
            visibleGroupedEntries.findLast((entry) => entry.toolSurface !== undefined)?.toolSurface;
          const groupToolIcon =
            primarySourceIcon ??
            visibleGroupedEntries.findLast((entry) => entry.toolIcon !== undefined)?.toolIcon;
          const latestToolEntry = visibleGroupedEntries.findLast(workLogEntryIsToolLike);
          const singleEntry =
            visibleGroupedEntries.length === 1 ? (visibleGroupedEntries[0] ?? null) : null;
          nextRows.push({
            kind: "work-toggle",
            id: `work-toggle:${timelineEntry.id}`,
            historyEndOrdinal: visibleGroupedEntries.at(-1)?.projectedItem?.item.ordinal,
            createdAt: timelineEntry.createdAt,
            runId: timelineEntry.entry.runId ?? null,
            groupId,
            hiddenCount: visibleGroupedEntries.length,
            expanded,
            summary:
              singleEntry !== null && !workLogEntryIsToolLike(singleEntry)
                ? singleEntry.label
                : summarizeToolGroup(visibleGroupedEntries, resolve).summary,
            summaryKind,
            ...(groupToolSurface ? { toolSurface: groupToolSurface } : {}),
            ...(groupToolIcon ? { toolIcon: groupToolIcon } : {}),
            ...(primarySourceKey ? { toolSourceKey: primarySourceKey } : {}),
            hasFailure:
              latestToolEntry !== undefined &&
              workEntryDisplayIndicatesToolFailure(latestToolEntry),
          });
          if (expanded) {
            nextRows.push(
              expandedWorkGroupRow(groupId, timelineEntry.createdAt, visibleGroupedEntries),
            );
          }
        }
        nextRows.push(
          ...viewedImagesRows(
            workGroupId(timelineEntry.id),
            timelineEntry.createdAt,
            visibleGroupedEntries,
            timelineEntry.id,
            timelineEntry.entry.runId ?? null,
          ),
        );
      }
      index = cursor - 1;
      continue;
    }

    if (timelineEntry.kind === "proposed-plan") {
      nextRows.push({
        kind: "proposed-plan",
        id: timelineEntry.id,
        historyEndOrdinal: timelineEntry.historyOrdinal,
        createdAt: timelineEntry.createdAt,
        proposedPlan: timelineEntry.proposedPlan,
      });
      continue;
    }

    if (timelineEntry.kind === "html-render") {
      nextRows.push({
        kind: "html-render",
        id: timelineEntry.id,
        historyEndOrdinal: timelineEntry.historyOrdinal,
        createdAt: timelineEntry.createdAt,
        htmlRender: timelineEntry.htmlRender,
      });
      continue;
    }

    if (timelineEntry.kind === "sent-message") {
      nextRows.push({
        kind: "sent-message",
        id: timelineEntry.id,
        historyEndOrdinal: timelineEntry.historyOrdinal,
        createdAt: timelineEntry.createdAt,
        text: timelineEntry.text,
      });
      continue;
    }

    if (timelineEntry.kind === "mcp-app") {
      nextRows.push({
        kind: "mcp-app",
        id: timelineEntry.id,
        historyEndOrdinal: timelineEntry.historyOrdinal,
        createdAt: timelineEntry.createdAt,
        sourceThreadId: timelineEntry.sourceThreadId,
        itemId: timelineEntry.itemId,
        revision: timelineEntry.revision,
        mcpApp: timelineEntry.mcpApp,
      });
      continue;
    }

    if (timelineEntry.kind === "event") {
      const previous = nextRows.at(-1);
      if (
        timelineEntry.projectedItem.item.type === "subagent" &&
        previous?.kind === "event" &&
        previous.projectedItem.item.type === "subagent" &&
        previous.projectedItem.item.runId === timelineEntry.projectedItem.item.runId &&
        previous.projectedItem.item.providerTurnId ===
          timelineEntry.projectedItem.item.providerTurnId &&
        !subagentItemMatchesChildApproval(
          timelineEntry.projectedItem.item,
          input.childApprovalThreadIds,
        ) &&
        !subagentItemMatchesChildApproval(previous.projectedItem.item, input.childApprovalThreadIds)
      ) {
        nextRows[nextRows.length - 1] = {
          ...previous,
          subagents: [
            ...(previous.subagents ?? [previous.projectedItem]),
            timelineEntry.projectedItem,
          ],
        };
        continue;
      }
      nextRows.push({
        kind: "event",
        id: timelineEntry.id,
        createdAt: timelineEntry.createdAt,
        projectedItem: timelineEntry.projectedItem,
      });
      continue;
    }

    const compactionRunId = timelineEntry.message.runId;
    const compactionRun =
      compactionRunId !== null &&
      isCompactionCommandMessage(timelineEntry.message) &&
      idleCompactionOf(timelineEntry.message) !== undefined;
    if (compactionRun) {
      if (!compactedRunIds.has(compactionRunId) && compactionRunId !== activeCompactionRunId) {
        const pending = compactionRunId === runningCompactionRunId;
        const stopped = !pending && stoppedRunIds.has(compactionRunId);
        const failed = !pending && !stopped && failedRunIds.has(compactionRunId);
        const reason = compactionRuns.get(compactionRunId);
        nextRows.push({
          kind: "context-compaction",
          id: `compaction:${compactionRunId}`,
          historyEndOrdinal: timelineEntryHistoryOrdinal(timelineEntry),
          createdAt: timelineEntry.createdAt,
          ...(failed ? { failed: true } : {}),
          label: pending
            ? reason
              ? resolve(IDLE_COMPACTING_LABELS[reason])
              : resolve(msg("Compacting context"))
            : stopped
              ? resolve(msg("Context compaction stopped"))
              : failed
                ? resolve(msg("Context compaction failed"))
                : resolve(msg("Context compaction")),
          tokenCounts: null,
          active: pending,
        });
      }
      continue;
    }

    const assistantResponseStillInProgress =
      timelineEntry.message.role === "assistant" &&
      runIdIsActiveResponse(timelineEntry.message.runId);

    const showAssistantMeta =
      timelineEntry.message.role === "assistant" &&
      terminalAssistantMessageIds.has(timelineEntry.message.id) &&
      !assistantResponseStillInProgress;

    const command =
      timelineEntry.message.role === "user" && !userMessageIsSteer(timelineEntry.message)
        ? timelineSlashCommand(timelineEntry.message)
        : null;

    nextRows.push({
      kind: "message",
      id: timelineEntry.id,
      createdAt: timelineEntry.createdAt,
      message: timelineEntry.message,
      ...(command ? { command } : {}),
      ...(timelineEntry.projectedItem === undefined
        ? {}
        : { projectedItem: timelineEntry.projectedItem }),
      showAssistantMeta,
      suppressEmptyResponse:
        timelineEntry.message.role === "assistant" &&
        timelineEntry.message.runId != null &&
        embeddedResultRunIds.has(timelineEntry.message.runId),
      showAssistantCopyButton: showAssistantMeta,
      assistantCopyStreaming: timelineEntry.message.streaming || assistantResponseStillInProgress,
      revertTurnCount:
        timelineEntry.message.role === "user"
          ? revertTurnCountByUserMessageId.get(timelineEntry.message.id)
          : undefined,
    });
  }

  const latestTimelineEntry = timelineEntries.at(-1);
  const replyIsStreaming =
    latestTimelineEntry?.kind === "message" &&
    latestTimelineEntry.message.role === "assistant" &&
    latestTimelineEntry.message.streaming;
  const hasWorkingRow = nextRows.some((row) => row.kind === "working");
  if (input.isWorking && !hasWorkingRow && activeTurnHeaderIndex === timelineEntries.length) {
    appendWorkingRow();
  }

  const setup = input.worktreeSetup ?? null;
  const setupHandedOff =
    setup !== null && worktreeSetupAgentStarted(setup) && input.latestRun?.startedAt != null;
  // A running or finished setup belongs to its turn, and the working row draws its stages
  // where the turn starts, so an ended setup never sits below the turn's newer work.
  const setupInTurn = setup !== null && (setup.phase === "running" || setup.phase === "done");
  const setupOwnsWorkingSlot = setupInTurn && !setupHandedOff;
  const setupDrawnByWorkingRow = setupInTurn && nextRows.some((row) => row.kind === "working");
  if (setup !== null && !setupDrawnByWorkingRow) {
    const userRows = nextRows.flatMap((row, index) =>
      row.kind === "message" && row.message.role === "user"
        ? [{ index, sentAt: row.createdAt }]
        : [],
    );
    const firstUserRowIndex = userRows[0]?.index ?? -1;
    // A background setup that settles after a follow-up sits in that turn where it ended.
    const lateTurn = setupHandedOff
      ? worktreeSetupSettledTurn(
          setup,
          userRows.map((row) => row.sentAt),
        )
      : -1;
    let insertAt = firstUserRowIndex >= 0 ? firstUserRowIndex + 1 : nextRows.length;
    if (lateTurn > 0) {
      const turnEnd = userRows[lateTurn + 1]?.index ?? nextRows.length;
      const endedAt = Date.parse(setup.endedAt!);
      const laterRow = nextRows.findIndex(
        (row, index) =>
          index > userRows[lateTurn]!.index &&
          index < turnEnd &&
          row.createdAt !== null &&
          Date.parse(row.createdAt) > endedAt,
      );
      insertAt = laterRow >= 0 ? laterRow : turnEnd;
    }
    // A setup that ended the run keeps its stages above the run's outcome.
    nextRows.splice(
      insertAt,
      0,
      setupOwnsWorkingSlot
        ? {
            kind: "working",
            id: "working-indicator-row",
            createdAt: activeTurnStartedAt ?? setup.startedAt,
          }
        : {
            kind: "worktree-setup",
            id: WORKTREE_SETUP_ROW_ID,
            createdAt: setup.startedAt,
            snapshot: setup,
            embedded: setupHandedOff,
          },
    );
  }
  if (
    input.isWorking &&
    input.latestRun?.turnEnded !== true &&
    !replyIsStreaming &&
    !setupOwnsWorkingSlot &&
    !hasActiveCompaction &&
    !compactionOnlyRunFinished &&
    (latestToolFailed || (!hasActivityRow && !input.pendingApprovalRequestIds?.size))
  ) {
    const failedGroupAnchor = latestToolFailed ? activeWorkAnchor : undefined;
    if (failedGroupAnchor) {
      const groupId = workGroupId(failedGroupAnchor.id);
      const expanded = input.expandedWorkGroupIds?.has(groupId) ?? false;
      const groupedEntries = visibleActiveToolEntries.map((entry) => entry.entry);
      nextRows.push({
        kind: "thinking",
        id: LIVE_ACTIVITY_ROW_ID,
        createdAt: activeTurnStartedAt,
        groupId,
        expanded,
      });
      if (expanded) {
        nextRows.push(expandedWorkGroupRow(groupId, failedGroupAnchor.createdAt, groupedEntries));
      }
      nextRows.push(
        ...viewedImagesRows(
          groupId,
          failedGroupAnchor.createdAt,
          groupedEntries,
          failedGroupAnchor.id,
          failedGroupAnchor.entry.runId ?? null,
        ),
      );
    } else {
      const waitingOn =
        unsettledRunId === null
          ? 0
          : runningSubagentsAtRunTail(input.timelineEntries, unsettledRunId);
      nextRows.push({
        kind: "thinking",
        id: LIVE_ACTIVITY_ROW_ID,
        createdAt: activeTurnStartedAt,
        // The working line never counts or names subagents.
        ...(waitingOn > 0 ? { label: resolve(msg("Waiting on subagents")) } : {}),
      });
    }
  }

  const supersededRowIds = new Set<string>();
  for (const fold of supersededFoldsByAnchorEntryId.values()) {
    if (!input.expandedAttemptIds?.has(fold.attemptId)) continue;
    for (const entryId of fold.hiddenEntryIds) {
      supersededRowIds.add(entryId);
      supersededRowIds.add(`work-toggle:${entryId}`);
      supersededRowIds.add(`work-live:${entryId}`);
      supersededRowIds.add(`${workGroupId(entryId)}:details`);
      supersededRowIds.add(`${workGroupId(entryId)}:viewed-images`);
      const entry = timelineEntryById.get(entryId);
      if (entry?.kind === "message") {
        supersededRowIds.add(`assistant-meta:${entry.message.id}`);
      }
    }
  }
  const result = attachTrailingToolGroupsToAssistant(
    attachCreatedThreadSummaries(nextRows, timelineEntries, collapsedFoldMemberIds),
  );
  return withPromptGrouping(
    attachSwitchHandoffs(
      result.map((sourceRow, index) => {
        const row = supersededRowIds.has(sourceRow.id)
          ? { ...sourceRow, superseded: true }
          : sourceRow;
        return timelineRowIsWorkLog(row) && timelineRowIsWorkLog(result[index + 1])
          ? { ...row, continuesWorkLog: true }
          : row;
      }),
      timelineEntries,
    ),
  );
}

function attachSwitchHandoffs(
  rows: MessagesTimelineRow[],
  timelineEntries: ReadonlyArray<TimelineEntry>,
): MessagesTimelineRow[] {
  const prompts = new Map<string, Extract<MessagesTimelineRow, { kind: "message" }>>();
  for (const row of rows) {
    if (
      row.kind === "message" &&
      timelineRowIsUserPrompt(row) &&
      row.message.runId !== null &&
      !row.superseded
    ) {
      const key = `${row.projectedItem?.sourceThreadId ?? ""}:${row.message.runId}`;
      if (!prompts.has(key)) prompts.set(key, row);
    }
  }
  const handoffs = new Map<
    string,
    NonNullable<Extract<MessagesTimelineRow, { kind: "message" }>["switchHandoff"]>
  >();
  const supersededPrompts = new Set<string>();
  for (const entry of timelineEntries) {
    if (entry.kind !== "event" || entry.projectedItem.item.type !== "handoff") continue;
    const prompt = prompts.get(
      `${entry.projectedItem.sourceThreadId ?? ""}:${entry.projectedItem.item.runId}`,
    );
    if (!prompt) continue;
    const isSuperseded = entry.attempt?.status === "superseded";
    if (handoffs.has(prompt.id) && (isSuperseded || !supersededPrompts.has(prompt.id))) continue;
    handoffs.set(prompt.id, entry.projectedItem.item);
    if (isSuperseded) supersededPrompts.add(prompt.id);
    else supersededPrompts.delete(prompt.id);
  }
  if (handoffs.size === 0) return rows;
  return rows.map((row) => {
    const switchHandoff = handoffs.get(row.id);
    return row.kind === "message" && switchHandoff ? { ...row, switchHandoff } : row;
  });
}

/** Flags rows by their neighbours; rerun whenever rows move, so stale flags never split a group. */
function withPromptGrouping(rows: ReadonlyArray<MessagesTimelineRow>): MessagesTimelineRow[] {
  return rows.map((row, index) => {
    const next = rows[index + 1];
    if (
      timelineRowIsWorkLog(row) ||
      row.kind === "background-activity" ||
      (row.kind === "message" && row.command?.standalone === true)
    ) {
      const precedesPrompt =
        (row.kind !== "background-activity" || !row.expanded) && timelineRowIsUserPrompt(next);
      const isWorkLog = timelineRowIsWorkLog(row);
      const continuesWorkLog = isWorkLog && timelineRowIsWorkLog(next);
      const endsTurn = row.kind === "background-activity" && foldEndsTurn(row, next);
      if (
        (row.precedesPrompt ?? false) === precedesPrompt &&
        (row.endsTurn ?? false) === endsTurn &&
        (!isWorkLog || (row.continuesWorkLog ?? false) === continuesWorkLog)
      ) {
        return row;
      }
      return {
        ...row,
        precedesPrompt,
        ...((row.endsTurn ?? false) !== endsTurn ? { endsTurn } : {}),
        ...(isWorkLog && (row.continuesWorkLog ?? false) !== continuesWorkLog
          ? { continuesWorkLog }
          : {}),
      };
    }
    // A turn that ends without an answer keeps a turn gap above the fold that follows it.
    if (row.kind === "turn-fold") {
      const endsTurn = !row.expanded && next?.kind === "background-activity";
      return (row.endsTurn ?? false) === endsTurn ? row : { ...row, endsTurn };
    }
    if (row.kind !== "message" || !timelineRowIsUserPrompt(row)) return row;
    const own = timelineRowIsOwnUserMessage(row);
    const continuesPromptStack = timelineRowIsUserPrompt(next);
    const groupedWithPrevious = own && timelineRowIsOwnUserMessage(rows[index - 1]);
    const groupedWithNext = own && timelineRowIsOwnUserMessage(next);
    if (
      (row.continuesPromptStack ?? false) === continuesPromptStack &&
      (row.groupedWithPrevious ?? false) === groupedWithPrevious &&
      (row.groupedWithNext ?? false) === groupedWithNext
    ) {
      return row;
    }
    return { ...row, continuesPromptStack, groupedWithNext, groupedWithPrevious };
  });
}

/** A closed fold with none of its own rows under it is where its turn ends. */
function foldEndsTurn(
  row: Extract<MessagesTimelineRow, { kind: "background-activity" }>,
  next: MessagesTimelineRow | undefined,
): boolean {
  if (row.expanded || row.active || next === undefined) return false;
  const keptAnswer =
    (next.kind === "message" || next.kind === "assistant-meta") &&
    next.message.runId != null &&
    row.runIds.includes(next.message.runId);
  return !keptAnswer;
}

function timelineRowIsUserPrompt(row: MessagesTimelineRow | undefined): boolean {
  return (
    row !== undefined &&
    row.kind === "message" &&
    row.message.role === "user" &&
    !row.command?.standalone
  );
}

function timelineRowIsOwnUserMessage(
  row: MessagesTimelineRow | undefined,
): row is Extract<MessagesTimelineRow, { kind: "message" }> {
  return (
    row?.kind === "message" &&
    row.message.role === "user" &&
    !row.command?.standalone &&
    resolveUserMessagePresentation(row.message).attribution === null
  );
}

function userMessageIsSteer(message: ChatMessage): boolean {
  return message.inputIntent === "steer" || message.inputIntent === "promoted_queued_to_steer";
}

function timelineRowIsWorkLog(row: MessagesTimelineRow | undefined): boolean {
  return (
    row !== undefined &&
    (row.kind === "work" ||
      row.kind === "work-toggle" ||
      row.kind === "work-live" ||
      row.kind === "thinking" ||
      // Subagent rows and a turn's interrupt result are rows in the same list.
      (row.kind === "event" &&
        (row.projectedItem.item.type === "subagent" ||
          row.projectedItem.item.type === "run_interrupt_result")))
  );
}

function attachCreatedThreadSummaries(
  rows: MessagesTimelineRow[],
  timelineEntries: ReadonlyArray<TimelineEntry>,
  collapsedFoldMemberIds: ReadonlySet<string>,
): MessagesTimelineRow[] {
  const terminalIndexes = new Map<RunId, number>();
  const createdByRun = new Map<RunId, Array<Extract<MessagesTimelineRow, { kind: "event" }>>>();
  for (const [index, row] of rows.entries()) {
    if (row.kind === "message" && row.showAssistantMeta && row.message.runId) {
      terminalIndexes.set(row.message.runId, index);
    }
  }
  for (const entry of timelineEntries) {
    const projectedItem =
      entry.kind === "work"
        ? entry.entry.projectedItem
        : entry.kind === "event"
          ? entry.projectedItem
          : undefined;
    if (projectedItem?.item.type === "thread_created" && projectedItem.item.runId) {
      const runId = projectedItem.item.runId;
      const entries = createdByRun.get(runId) ?? [];
      entries.push({ kind: "event", id: entry.id, createdAt: entry.createdAt, projectedItem });
      createdByRun.set(runId, entries);
    }
  }
  return rows.flatMap((row, index): MessagesTimelineRow[] => {
    if (row.kind === "event" && row.projectedItem.item.type === "thread_created") {
      const runId = row.projectedItem.item.runId;
      const terminalIndex = runId === null ? undefined : terminalIndexes.get(runId);
      if (
        terminalIndex !== undefined &&
        (collapsedFoldMemberIds.has(row.id) || index > terminalIndex)
      )
        return [];
    }
    if (row.kind === "message" && row.showAssistantMeta && row.message.runId) {
      return [
        row,
        ...(createdByRun.get(row.message.runId) ?? []).map((entry) => ({
          ...entry,
          id: `summary:${entry.id}`,
          resourceSummary: true,
        })),
      ];
    }
    return [row];
  });
}

const WORKTREE_SETUP_ROW_ID = "worktree-setup-row";

export type MessagesTimelineRowsInput = Parameters<typeof deriveMessagesTimelineRows>[0];

export type WorkingWindowItem =
  | { readonly kind: "work"; readonly id: string; readonly entry: WorkLogEntry }
  | {
      readonly kind: "text";
      readonly id: string;
      readonly message: ChatMessage;
      readonly projectedItemId?: string;
    }
  | {
      readonly kind: "agents";
      readonly id: string;
      readonly row: Extract<MessagesTimelineRow, { kind: "event" }>;
    };

export interface WorkingWindowWarning {
  readonly id: string;
  readonly title: string | null;
  readonly message: string;
  readonly repeatCount?: number;
}

export interface WorkingWindow {
  /** Changes with each prompt or steer, which closes an open history. */
  readonly key: string;
  readonly items: ReadonlyArray<WorkingWindowItem>;
  /** Non-fatal setup, branch-rename, and runtime warnings shown on the Working header. */
  readonly warnings: ReadonlyArray<WorkingWindowWarning>;
  /** Images the agent opened during this live turn, shown below the working window. */
  readonly viewedImages: ReadonlyArray<ViewedImage>;
  readonly diff: DiffLineStat | null;
  /** The latest test command failed; the count comes from the runner summary. */
  readonly failedTests: { readonly count: number | null } | null;
  /** Attempt number while the provider retries a dropped stream. */
  readonly retryAttempt: number | null;
  /** Stop was requested and the provider has not let go yet. */
  readonly stopping: boolean;
  readonly answering: boolean;
  readonly historyOpen: boolean;
  /** A standalone /compact owns its progress row and clock. */
  readonly compactCommand?: boolean;
}

function sameWorkingWindowItem(a: WorkingWindowItem, b: WorkingWindowItem): boolean {
  if (a.kind !== b.kind || a.id !== b.id) return false;
  switch (a.kind) {
    case "work":
      return Equal.equals(a.entry, (b as typeof a).entry);
    case "text":
      return (
        a.message === (b as typeof a).message &&
        a.projectedItemId === (b as typeof a).projectedItemId
      );
    case "agents":
      return isRowUnchanged(a.row, (b as typeof a).row);
  }
}

function sameDiffLineStat(a: DiffLineStat | null, b: DiffLineStat | null): boolean {
  return a === b || (a?.additions === b?.additions && a?.deletions === b?.deletions);
}

function sameWorkingWindowWarnings(
  a: ReadonlyArray<WorkingWindowWarning>,
  b: ReadonlyArray<WorkingWindowWarning>,
): boolean {
  return (
    a === b ||
    (a.length === b.length &&
      a.every(
        (warning, index) =>
          warning.id === b[index]!.id &&
          warning.title === b[index]!.title &&
          warning.message === b[index]!.message &&
          warning.repeatCount === b[index]!.repeatCount,
      ))
  );
}

function sameViewedImages(a: ReadonlyArray<ViewedImage>, b: ReadonlyArray<ViewedImage>): boolean {
  return (
    a === b ||
    (a.length === b.length &&
      a.every(
        (image, index) => image.path === b[index]?.path && image.pending === b[index]?.pending,
      ))
  );
}

function sameWorkingWindow(a: WorkingWindow | undefined, b: WorkingWindow | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return (
    a.key === b.key &&
    a.historyOpen === b.historyOpen &&
    a.stopping === b.stopping &&
    a.answering === b.answering &&
    a.compactCommand === b.compactCommand &&
    a.retryAttempt === b.retryAttempt &&
    a.failedTests?.count === b.failedTests?.count &&
    (a.failedTests === null) === (b.failedTests === null) &&
    sameDiffLineStat(a.diff, b.diff) &&
    sameWorkingWindowWarnings(a.warnings, b.warnings) &&
    sameViewedImages(a.viewedImages, b.viewedImages) &&
    a.items.length === b.items.length &&
    a.items.every((item, index) => sameWorkingWindowItem(item, b.items[index]!))
  );
}

function workEntryCommandInput(entry: WorkLogEntry): string | null {
  const item = entry.projectedItem?.item;
  return item?.type === "command_execution" ? item.input : (entry.command ?? null);
}

function deriveFailedTests(items: ReadonlyArray<WorkingWindowItem>): WorkingWindow["failedTests"] {
  // The latest test run decides: a passing rerun clears the slot.
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (item.kind !== "work" || item.entry.itemType !== "command_execution") continue;
    const input = workEntryCommandInput(item.entry);
    if (input === null || !commandRunsTests(input)) continue;
    if (item.entry.toolLifecycleStatus === "inProgress") return null;
    if (!workEntryDisplayIndicatesToolFailure(item.entry)) return null;
    const turnItem = item.entry.projectedItem?.item;
    return {
      count: turnItem?.type === "command_execution" ? (turnItem.failedTestCount ?? null) : null,
    };
  }
  return null;
}

function deriveRetryAttempt(items: ReadonlyArray<WorkingWindowItem>): number | null {
  const last = items.findLast(
    (item) => item.kind === "work" && item.entry.projectedItem?.item.type === "error",
  );
  const turnItem = last?.kind === "work" ? last.entry.projectedItem?.item : undefined;
  return turnItem?.type === "error" && turnItem.retry !== undefined && turnItem.status === "running"
    ? turnItem.retry.attempt
    : null;
}

/** Row ids and work entry ids that a working window item replaces. */
function collectWindowIds(items: ReadonlyArray<WorkingWindowItem>) {
  const ids = new Set<string>();
  for (const item of items) {
    ids.add(item.id);
    if (item.kind === "work") ids.add(item.entry.id);
    if (item.kind === "agents") {
      for (const member of item.row.subagents ?? []) ids.add(member.item.id);
    }
  }
  return ids;
}

function rowIsReplacedByWindow(row: MessagesTimelineRow, ids: ReadonlySet<string>): boolean {
  switch (row.kind) {
    case "thinking":
      return true;
    case "work":
      return (
        row.groupedEntries.length > 0 && row.groupedEntries.every((entry) => ids.has(entry.id))
      );
    case "work-live":
      return ids.has(row.entry.id);
    case "work-toggle":
      return ids.has(row.id.slice("work-toggle:".length));
    case "viewed-images":
      return row.groupAnchorEntryId !== undefined && ids.has(row.groupAnchorEntryId);
    case "context-compaction":
    case "event":
      return ids.has(row.id);
    case "message":
      return row.message.role === "assistant" && ids.has(row.id);
    case "assistant-meta":
      return ids.has(row.message.id);
    default:
      return false;
  }
}

function isWorkingWindowWarning(entry: Extract<TimelineEntry, { kind: "work" }>): boolean {
  if (entry.entry.itemType !== "system_notice" || isActionableSystemNotice(entry)) return false;
  const item = entry.entry.projectedItem?.item ?? entry.entry.structuredPayload;
  return item?.type !== "system_notice" || item.level !== "info";
}

function toWorkingWindowWarning(
  entry: Extract<TimelineEntry, { kind: "work" }>,
): WorkingWindowWarning {
  const item = entry.entry.projectedItem?.item ?? entry.entry.structuredPayload;
  const message = formatSystemNoticeDisplayText(entry.entry.label, undefined);
  const rawTitle = item?.type === "system_notice" ? item.title?.trim() : null;
  const title = rawTitle && rawTitle !== message.trim() ? rawTitle : null;
  return {
    id: entry.id,
    title,
    message,
    ...(entry.entry.repeatCount !== undefined && entry.entry.repeatCount > 1
      ? { repeatCount: entry.entry.repeatCount }
      : {}),
  };
}

/**
 * Moves the running turn's work under the working bar and non-fatal warnings onto
 * its header; trailing text, plans, resource cards, MCP sign-ins, and fatal errors stay inline.
 */
export function applyWorkingWindow(
  rows: ReadonlyArray<MessagesTimelineRow>,
  input: Pick<
    MessagesTimelineRowsInput,
    | "timelineEntries"
    | "latestRun"
    | "runningRunId"
    | "isWorking"
    | "runlessWorkActive"
    | "pendingApprovalRequestIds"
    | "childApprovalThreadIds"
    | "toolCallVisibility"
    | "revealedMessageId"
  >,
  historyOpenKey: string | null = null,
): MessagesTimelineRow[] {
  const workingIndex = input.isWorking ? rows.findIndex((row) => row.kind === "working") : -1;
  if (workingIndex < 0) return rows as MessagesTimelineRow[];
  const entries = timelineRowEntries(input);
  const workingRow = rows[workingIndex] as Extract<MessagesTimelineRow, { kind: "working" }>;
  const compactionRowIds = new Set(
    rows.filter((row) => row.kind === "context-compaction").map((row) => row.id),
  );
  let compactedRunIds: ReadonlySet<RunId | null> | undefined;
  const runWasCompacted = (runId: RunId | null) =>
    (compactedRunIds ??= new Set(
      entries.flatMap((entry) =>
        timelineEntryIsCompaction(entry) ? [timelineEntryRunId(entry)] : [],
      ),
    )).has(runId);
  const unsettledRunId = deriveUnsettledRunId(input.latestRun ?? null, input.runningRunId ?? null);
  const runIds = deriveActiveVisualResponseRunIds({
    timelineEntries: entries,
    unsettledRunId,
    isWorking: true,
    turnWorkFold: true,
  });
  const boundaryIndex = lastFoldResponseBoundaryIndex(entries);
  // Steer replies reset at each response boundary, so only the last response's entries matter.
  const replyIds = steerReplyEntryIds(entries.slice(Math.max(boundaryIndex, 0)));
  let key = entries[boundaryIndex]?.id ?? "working";
  const items: WorkingWindowItem[] = [];
  const warnings: WorkingWindowWarning[] = [];
  // A standalone `/compact` row already shows its run's compaction.
  const compactCommandRunIds = new Set(
    rows.flatMap((row) =>
      row.kind === "message" &&
      row.command?.standalone &&
      row.command.name === "compact" &&
      !row.command.skill
        ? [row.message.runId ?? null]
        : [],
    ),
  );
  let interruptRequested = false;
  let interruptSettled = false;
  let itemsBeforeLatestPrompt = 0;
  const supersededWork: WorkLogEntry[] = [];
  const midTurnNotificationIds = new Set<string>();
  const skippedWorkIds = new Set<string>();
  for (let index = boundaryIndex + 1; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (entry.kind === "message" && entry.message.role === "user") {
      key = entry.id;
      itemsBeforeLatestPrompt = items.length;
      continue;
    }
    const runId =
      entry.kind === "event" ? entry.projectedItem.item.runId : timelineEntryRunId(entry);
    // A provider-native subagent thread's live work has no app run.
    if (runId === null ? input.runlessWorkActive !== true : !runIds.has(runId)) continue;
    if (entry.attempt?.status === "superseded") {
      if (entry.kind === "work") supersededWork.push(entry.entry);
      continue;
    }
    if (replyIds.has(entry.id)) continue;
    if (entry.kind === "work") {
      if (entry.entry.itemType === "notification") {
        midTurnNotificationIds.add(entry.id);
        itemsBeforeLatestPrompt = items.length;
        continue;
      }
      if (isWorkingWindowWarning(entry)) {
        warnings.push(toWorkingWindowWarning(entry));
        skippedWorkIds.add(entry.id);
        continue;
      }
      const item = entry.entry.projectedItem?.item;
      if (
        (item?.type === "approval_request" &&
          input.pendingApprovalRequestIds?.has(item.requestId)) ||
        entry.entry.itemType === "system_notice" ||
        (entry.entry.sourceActivityKind === "context-compaction" &&
          (compactCommandRunIds.has(runId) ||
            compactionRowIds.has(entry.id) ||
            workingRow.compacting !== undefined)) ||
        (entry.entry.questionAnswer !== undefined &&
          claudeResumeCompactionAge(entry.entry.questionAnswer) !== null &&
          runWasCompacted(runId))
      ) {
        continue;
      }
      if (!workEntryIsVisibleInGroup(entry.entry, true)) {
        skippedWorkIds.add(entry.id);
        continue;
      }
      items.push({ kind: "work", id: entry.id, entry: entry.entry });
    } else if (entry.kind === "message" && entry.message.role === "assistant") {
      items.push({
        kind: "text",
        id: entry.id,
        message: entry.message,
        ...(entry.projectedItem ? { projectedItemId: entry.projectedItem.item.id } : {}),
      });
    } else if (entry.kind === "event") {
      const turnItem = entry.projectedItem.item;
      if (turnItem.type === "run_interrupt_request") interruptRequested = true;
      if (turnItem.type === "run_interrupt_result") interruptSettled = true;
      if (turnItem.type !== "subagent") continue;
      if (subagentItemMatchesChildApproval(turnItem, input.childApprovalThreadIds)) continue;
      const previous = items.at(-1);
      if (
        previous?.kind === "agents" &&
        previous.row.projectedItem.item.providerTurnId === turnItem.providerTurnId
      ) {
        items[items.length - 1] = {
          ...previous,
          row: {
            ...previous.row,
            subagents: [
              ...(previous.row.subagents ?? [previous.row.projectedItem]),
              entry.projectedItem,
            ],
          },
        };
        continue;
      }
      items.push({
        kind: "agents",
        id: entry.id,
        row: {
          kind: "event",
          id: entry.id,
          createdAt: entry.createdAt,
          projectedItem: entry.projectedItem,
          subagents: [entry.projectedItem],
        },
      });
    }
  }

  const answer =
    items.at(-1)?.kind === "text" && items.length > itemsBeforeLatestPrompt
      ? items.pop()
      : undefined;
  const ids = collectWindowIds(items);
  for (const id of skippedWorkIds) ids.add(id);
  const boundaryRowIndex =
    boundaryIndex >= 0 ? rows.findIndex((row) => row.id === entries[boundaryIndex]!.id) : -1;
  const turnStartRowIndex =
    boundaryRowIndex >= 0
      ? Math.min(workingIndex, boundaryRowIndex + 1)
      : boundaryIndex < 0
        ? 0
        : workingIndex;
  const windowStartIndex = Math.max(
    turnStartRowIndex - 1,
    rows.findLastIndex(
      (row) =>
        (row.kind === "message" && row.message.role === "user") ||
        midTurnNotificationIds.has(row.id),
    ),
  );
  const keptRows = (start: number, end?: number) =>
    rows.slice(start, end).filter((row) => row !== workingRow && !rowIsReplacedByWindow(row, ids));
  const before: MessagesTimelineRow[] = [];
  const supersededAttempts: MessagesTimelineRow[] = [];
  let inSupersededAttempt = false;
  for (const row of keptRows(turnStartRowIndex, windowStartIndex + 1)) {
    if (row.kind === "attempt-fold") inSupersededAttempt = runIds.has(row.runId);
    else if (row.kind === "message" && row.message.role === "user") inSupersededAttempt = false;
    (inSupersededAttempt ? supersededAttempts : before).push(row);
  }
  const after: MessagesTimelineRow[] = [];
  for (let index = windowStartIndex + 1; index < rows.length; index += 1) {
    const row = rows[index]!;
    if (row === workingRow || rowIsReplacedByWindow(row, ids)) continue;
    // A setup row above the bar is history from before the turn's work, never newer work.
    (row.kind === "worktree-setup" && index < workingIndex ? before : after).push(row);
  }
  const windowWorkEntries = items.flatMap((item) => (item.kind === "work" ? [item.entry] : []));
  const window: WorkingWindow = {
    key,
    items,
    warnings,
    viewedImages: workEntriesViewedImages(windowWorkEntries),
    compactCommand: compactCommandRunIds.has(unsettledRunId),
    diff: sumFileChangeLineStat([...supersededWork, ...windowWorkEntries]),
    failedTests: deriveFailedTests(items),
    retryAttempt: deriveRetryAttempt(items),
    stopping: interruptRequested && !interruptSettled,
    answering: answer !== undefined,
    historyOpen: historyOpenKey === key,
  };
  // Steers and mid-turn notifications move above the bar, next to the prompt they continue.
  return withPromptGrouping([
    ...rows.slice(0, turnStartRowIndex),
    ...before,
    ...supersededAttempts,
    { ...workingRow, window },
    ...after.map((row) => (row.continuesWorkLog ? { ...row, continuesWorkLog: false } : row)),
  ]);
}

/** `expanded` with every "Handled N updates" group that holds the run open. */
export function withRunGroupsOpen(
  expanded: ReadonlySet<string>,
  rows: ReadonlyArray<MessagesTimelineRow>,
  runId: RunId,
): ReadonlySet<string> {
  const closed = rows.flatMap((row) =>
    row.kind === "background-activity" && row.runIds.includes(runId) && !expanded.has(row.id)
      ? [row.id]
      : [],
  );
  return closed.length === 0 ? expanded : new Set([...expanded, ...closed]);
}

function entryTurnItem(entry: TimelineEntry) {
  return (
    timelineEntryTurnItem(entry) ??
    (entry.kind === "work" ? entry.entry.structuredPayload : undefined)
  );
}

function entryRunId(entry: TimelineEntry, item: ReturnType<typeof entryTurnItem>) {
  return entry.kind === "message"
    ? entry.message.runId
    : (item?.runId ?? timelineEntryRunId(entry));
}

function firstTextLine(text: string) {
  for (let start = 0; start < text.length;) {
    const end = text.indexOf("\n", start);
    const line = text.slice(start, end === -1 ? undefined : end).trim();
    if (line.length > 0) return line;
    if (end === -1) break;
    start = end + 1;
  }
  return "";
}

/**
 * Fold two or more consecutive settled wake-ups (notification deliveries and scheduled runs)
 * whose replies are short sign-offs. Typed prompts, actionable runs, the running run and
 * replies with something to read stay visible, as on main.
 */
export function applyBackgroundActivityGroups(
  rows: MessagesTimelineRow[],
  input: Pick<
    MessagesTimelineRowsInput,
    "timelineEntries" | "latestRun" | "runningRunId" | "expandedWorkGroupIds"
  > & {
    hasPendingRequest: boolean;
    hasThreadError: boolean;
    /** Scrolled away from the end: answers on screen stay until she follows again. */
    holdAnswers?: boolean;
  },
  previousRows: ReadonlyArray<MessagesTimelineRow> = [],
): MessagesTimelineRow[] {
  const notifications = new Map<
    RunId,
    Map<string, OrchestrationV2Notification | ScheduledTaskId>
  >();
  for (const entry of input.timelineEntries) {
    const item = entryTurnItem(entry);
    const scheduledTaskId =
      entry.kind === "message" && entry.message.role === "user"
        ? entry.message.scheduledTaskId
        : undefined;
    if (item?.type !== "notification" && scheduledTaskId === undefined) continue;
    const runId = entryRunId(entry, item);
    if (runId == null) continue;
    const ids =
      notifications.get(runId) ?? new Map<string, OrchestrationV2Notification | ScheduledTaskId>();
    if (scheduledTaskId !== undefined) ids.set(entry.id, scheduledTaskId);
    else if (item?.type === "notification") ids.set(item.id, item);
    notifications.set(runId, ids);
  }
  // Most threads have no deliveries to fold; only they need the per-entry runs and exclusions.
  if (notifications.size === 0) return rows;
  const excluded = new Set<RunId>();
  const entryRuns = new Map<string, RunId>();
  const activeRunId = deriveUnsettledRunId(input.latestRun ?? null, input.runningRunId ?? null);
  // A running wake-up stays in view, live work row included, until it settles.
  if (activeRunId !== null) excluded.add(activeRunId);
  for (const entry of input.timelineEntries) {
    const item = entryTurnItem(entry);
    const runId = entryRunId(entry, item);
    if (runId == null) continue;
    entryRuns.set(entry.id, runId);
    // Failed tool calls the agent carried on from fold; the turn's own failure or stop does not.
    if (
      (entry.kind === "message" &&
        entry.message.role === "user" &&
        entry.message.scheduledTaskId === undefined) ||
      // A reply with something to read is shown in full, as main shows every wake's reply.
      (entry.kind === "message" &&
        entry.message.role === "assistant" &&
        notifications.has(runId) &&
        !isThinReply(entry.message.text.trim())) ||
      entry.kind === "proposed-plan" ||
      (item?.type === "error" && item.status === "failed" && item.parentItemId === null) ||
      item?.type === "run_interrupt_result" ||
      // Info notices and MCP sign-in prompts repeat on every run; warnings and errors need a look.
      (item?.type === "system_notice" && item.level !== "info" && item.mcpSignIn === undefined) ||
      ((item?.type === "approval_request" || item?.type === "user_input_request") &&
        (item.status === "pending" || item.status === "running" || item.status === "waiting"))
    ) {
      excluded.add(runId);
    }
  }
  const latestRunId = input.latestRun?.runId ?? activeRunId;
  if (
    latestRunId &&
    (input.hasPendingRequest || input.hasThreadError || input.latestRun?.status === "failed")
  ) {
    excluded.add(latestRunId);
  }
  for (const runId of excluded) notifications.delete(runId);
  if (notifications.size === 0) return rows;
  const previousGroupIds = new Map<RunId, string>();
  const previousGroups = new Map<string, MessagesTimelineRow>();
  for (const row of previousRows) {
    if (row.kind !== "background-activity") continue;
    previousGroups.set(row.id, row);
    for (const runId of row.runIds) previousGroupIds.set(runId, row.id);
  }
  const rowRunId = (row: MessagesTimelineRow): RunId | null => {
    switch (row.kind) {
      case "message":
      case "assistant-meta":
        return row.message.runId ?? null;
      case "event":
        return row.projectedItem.item.runId;
      case "turn-fold":
      case "attempt-fold":
        return row.runId;
      case "work": {
        const runId = row.groupedEntries[0]?.runId;
        return runId && row.groupedEntries.every((entry) => entry.runId === runId) ? runId : null;
      }
      case "work-live":
        return row.entry.runId ?? null;
      case "working":
      case "thinking":
        return activeRunId;
      case "work-toggle":
        return row.runId ?? entryRuns.get(row.id.slice("work-toggle:".length)) ?? null;
      case "viewed-images":
        return row.runId ?? null;
      default:
        return entryRuns.get(row.id) ?? null;
    }
  };
  // Only a group with no settled reply after it keeps its answer under the closed fold:
  // a sent message and the run it starts fold nothing until that run settles.
  let settledEnd = rows.length;
  while (settledEnd > 0) {
    const row = rows[settledEnd - 1]!;
    if (
      row.kind !== "working" &&
      row.kind !== "thinking" &&
      row.kind !== "work-live" &&
      !(row.kind === "message" && row.message.role === "user") &&
      (activeRunId === null || rowRunId(row) !== activeRunId)
    ) {
      break;
    }
    settledEnd -= 1;
  }
  const result: MessagesTimelineRow[] = [];
  for (let index = 0; index < rows.length;) {
    const first = rows[index]!;
    const runId = rowRunId(first);
    // Start at the delivery itself, never at unrelated rows belonging to its run.
    if (runId === null || !notifications.get(runId)?.has(first.id)) {
      result.push(first);
      index += 1;
      continue;
    }
    const start = index;
    const runIds = new Set<RunId>();
    const updateIds = new Set<string>();
    const updates: OrchestrationV2Notification[] = [];
    const automations: ScheduledTaskId[] = [];
    while (index < rows.length) {
      const nextRow = rows[index]!;
      const nextRunId = rowRunId(nextRow);
      if (nextRunId === null || !notifications.has(nextRunId)) break;
      runIds.add(nextRunId);
      const update = notifications.get(nextRunId)?.get(nextRow.id);
      if (update) {
        updateIds.add(nextRow.id);
        if (typeof update === "string") automations.push(update);
        else updates.push(update);
      }
      index += 1;
    }
    // One wake-up is drawn as the reply it is; a group is for two or more.
    if (runIds.size < 2) {
      for (let row = start; row < index; row += 1) result.push(rows[row]!);
      continue;
    }
    // Keep a mounted anchor across history prepends; restored open groups keep their key too.
    const expandedId = [...updateIds]
      .map((id) => `background-activity:${id}`)
      .find((id) => input.expandedWorkGroupIds?.has(id));
    const previousId = [...runIds]
      .map((id) => previousGroupIds.get(id))
      .find((id) => id !== undefined && updateIds.has(id.slice("background-activity:".length)));
    const id = expandedId ?? previousId ?? `background-activity:${first.id}`;
    const expanded = input.expandedWorkGroupIds?.has(id) ?? false;
    const groupRows = rows.slice(start, index);
    const finalAnswer = groupRows.findLast(
      (row) =>
        row.kind === "message" &&
        row.message.role === "assistant" &&
        (row.message.runId === activeRunId || !row.message.streaming),
    );
    // An answer on screen when the next turn arrived stays while she reads away from the end.
    const previous = previousGroups.get(id);
    const keepsAnswer =
      index >= settledEnd ||
      (input.holdAnswers === true &&
        previous?.kind === "background-activity" &&
        !previous.expanded &&
        previous.foldedAnswer === undefined);
    const keptRows =
      finalAnswer?.kind === "message" && keepsAnswer
        ? groupRows.filter(
            (row) =>
              row === finalAnswer ||
              (row.kind === "assistant-meta" && row.message.id === finalAnswer.message.id),
          )
        : [];
    result.push({
      kind: "background-activity",
      id,
      createdAt: first.createdAt,
      runIds: [...runIds],
      updateCount: updateIds.size,
      updates,
      automations,
      active: activeRunId !== null && runIds.has(activeRunId),
      expanded,
      revealedRowIds: expanded
        ? groupRows.filter((row) => !keptRows.includes(row)).map((row) => row.id)
        : [],
      ...(finalAnswer?.kind === "message" && !keepsAnswer && !expanded
        ? { foldedAnswer: firstTextLine(finalAnswer.message.text) }
        : {}),
    });
    // Expansion returns the original virtual rows, identities, disclosures and actions.
    result.push(...(expanded ? groupRows : keptRows));
  }
  return withPromptGrouping(result);
}

/**
 * Where each row an open wake-ups fold reveals sits on the fold's rail: "end" closes it.
 * Takes the folds' row ids as one string (ids newline-joined, folds NUL-joined) so callers
 * can keep the map's identity while the rows around it stream.
 */
export function wakeUpsRailRows(foldRowIds: string) {
  const rail = new Map<string, { foldId: string; position: "body" | "end" }>();
  for (const fold of foldRowIds.split("\0")) {
    const [foldId, ...ids] = fold.split("\n").filter((id) => id.length > 0);
    if (!foldId) continue;
    ids.forEach((id, index) =>
      rail.set(id, { foldId, position: index === ids.length - 1 ? "end" : "body" }),
    );
  }
  return rail;
}

/**
 * The key `wakeUpsRailRows` reads: for every open wake-ups fold, the ids of the rows from its
 * header down to the last row it reveals. Reading the span from the rendered rows, not the
 * fold's own list, also takes rows that join later, such as a turn's tool calls once its own
 * fold is opened.
 */
export function wakeUpsRailKey(rows: readonly MessagesTimelineRow[]): string {
  const folds: string[] = [];
  rows.forEach((row, index) => {
    if (row.kind !== "background-activity" || row.revealedRowIds.length === 0) return;
    const revealed = new Set(row.revealedRowIds);
    const span: string[] = [];
    let end = 0;
    for (const next of rows.slice(index + 1)) {
      if (next.kind === "background-activity") break;
      span.push(next.id);
      if (revealed.has(next.id)) end = span.length;
    }
    folds.push([row.id, ...span.slice(0, end)].join("\n"));
  });
  return folds.join("\0");
}

interface MessagesTimelineRowsProjection {
  readonly input: MessagesTimelineRowsInput;
  readonly rows: MessagesTimelineRow[];
}

/**
 * Runless (imported V1) turns fold under synthetic keys, so the entry's own
 * run id is not enough to open them.
 */
export type TimelineTurnFoldKey = Pick<TurnFold, "runId" | "ending">;

/** Every folded entry's fold, computed once for callers that check many entries. */
export function timelineTurnFoldRunIdsByEntryId(
  input: Pick<
    MessagesTimelineRowsInput,
    | "timelineEntries"
    | "latestRun"
    | "isWorking"
    | "runlessWorkActive"
    | "runningRunId"
    | "toolCallVisibility"
    | "revealedMessageId"
    | "turnWorkFold"
  >,
): ReadonlyMap<string, TimelineTurnFoldKey> {
  const byEntryId = new Map<string, TimelineTurnFoldKey>();
  for (const fold of deriveTimelineTurnFolds(input).values()) {
    const key = { runId: fold.runId, ending: fold.ending };
    for (const entryId of fold.hiddenEntryIds) {
      // Ending entries stay hidden at any fold state; the fold line carries them.
      if (!fold.endingEntryIds.has(entryId)) byEntryId.set(entryId, key);
    }
  }
  return byEntryId;
}

/**
 * A failed turn stays open by default: its fold names how it ended,
 * so its key in `expandedRunIds` means the user collapsed it.
 */
export function turnFoldStartsOpen(ending: TurnFoldEnding): boolean {
  return ending === "failed" || ending === "limited";
}

/** `expanded` with the fold open. */
export function withTurnFoldOpen(
  expanded: ReadonlySet<RunId>,
  fold: TimelineTurnFoldKey,
): ReadonlySet<RunId> {
  const startsOpen = turnFoldStartsOpen(fold.ending);
  if (expanded.has(fold.runId) !== startsOpen) return expanded;
  const next = new Set(expanded);
  if (startsOpen) next.delete(fold.runId);
  else next.add(fold.runId);
  return next;
}

function sameCheckpointSummaries(
  previous: MessagesTimelineRowsInput["turnDiffSummaries"],
  next: MessagesTimelineRowsInput["turnDiffSummaries"],
): boolean {
  if (previous === next) return true;
  if (previous.length !== next.length) return false;
  for (const [index, summary] of previous.entries()) {
    if (!shallow(summary, next[index])) return false;
  }
  return true;
}

function replaceStreamingMessageRows(
  input: MessagesTimelineRowsInput,
  previous: MessagesTimelineRowsProjection,
): MessagesTimelineRow[] | null {
  const {
    timelineEntries: previousEntries,
    latestRun: previousRun,
    turnDiffSummaries: previousCheckpoints,
    expandedRunIds: previousExpandedRuns,
    expandedAttemptIds: previousExpandedAttempts,
    expandedWorkGroupIds: previousExpandedGroups,
    pendingApprovalRequestIds: previousPendingApprovalRequestIds,
    childApprovalThreadIds: previousChildApprovalThreadIds,
    availableRevertTurnCounts: previousAvailableRevertTurnCounts,
    ...previousContext
  } = previous.input;
  const {
    timelineEntries,
    latestRun,
    turnDiffSummaries,
    expandedRunIds,
    expandedAttemptIds,
    expandedWorkGroupIds,
    pendingApprovalRequestIds,
    childApprovalThreadIds,
    availableRevertTurnCounts,
    ...context
  } = input;
  // Shell/checkpoint selectors rebuild summaries per event; compare contents.
  if (
    timelineEntries.length !== previousEntries.length ||
    !shallow(previousContext, context) ||
    !shallow(previousRun, latestRun) ||
    !shallow(previousExpandedRuns, expandedRunIds) ||
    !shallow(previousExpandedAttempts, expandedAttemptIds) ||
    !shallow(previousExpandedGroups, expandedWorkGroupIds) ||
    !shallow(previousPendingApprovalRequestIds, pendingApprovalRequestIds) ||
    !shallow(previousChildApprovalThreadIds, childApprovalThreadIds) ||
    !shallow(previousAvailableRevertTurnCounts, availableRevertTurnCounts) ||
    !sameCheckpointSummaries(previousCheckpoints, turnDiffSummaries)
  ) {
    return null;
  }
  const replacements = new Map<ChatMessage, Extract<TimelineEntry, { kind: "message" }>>();
  const thoughts = new Map<string, WorkLogEntry>();
  const plans = new Map<string, ProposedPlan>();
  for (let index = 0; index < timelineEntries.length; index += 1) {
    const entry = timelineEntries[index]!;
    const previousEntry = previousEntries[index]!;
    if (entry === previousEntry) continue;
    if (
      entry.kind !== previousEntry.kind ||
      entry.id !== previousEntry.id ||
      entry.createdAt !== previousEntry.createdAt ||
      entry.attempt !== previousEntry.attempt
    ) {
      return null;
    }
    if (entry.kind === "work" && previousEntry.kind === "work") {
      if (!isStreamingThoughtUpdate(previousEntry.entry, entry.entry)) return null;
      thoughts.set(entry.id, entry.entry);
      continue;
    }
    if (entry.kind === "proposed-plan" && previousEntry.kind === "proposed-plan") {
      const { planMarkdown: _before, updatedAt: _beforeAt, ...before } = previousEntry.proposedPlan;
      const { planMarkdown: _after, updatedAt: _afterAt, ...after } = entry.proposedPlan;
      if (!shallow(before, after)) return null;
      plans.set(entry.id, entry.proposedPlan);
      continue;
    }
    if (entry.kind !== "message" || previousEntry.kind !== "message") return null;
    if (
      entry.projectedItem !== previousEntry.projectedItem &&
      (entry.projectedItem === undefined ||
        previousEntry.projectedItem === undefined ||
        !isStreamingTurnItemTextUpdate(previousEntry.projectedItem, entry.projectedItem))
    ) {
      return null;
    }
    if (
      entry.message === previousEntry.message &&
      entry.projectedItem === previousEntry.projectedItem
    )
      continue;
    if (!isStreamingMessageTextUpdate(previousEntry.message, entry.message)) return null;
    replacements.set(previousEntry.message, entry);
  }
  if (replacements.size === 0 && thoughts.size === 0 && plans.size === 0) return previous.rows;
  // Rows settle superseded thinking after tool visibility filtering, which these entries
  // have not seen; the fast path keeps item status, so the row's settled status still holds.
  const patchedThoughts = new Map<WorkLogEntry, WorkLogEntry>();
  const patchThought = (entry: WorkLogEntry) => {
    const thought = thoughts.get(entry.id);
    if (!thought) return entry;
    let patched = patchedThoughts.get(entry);
    if (!patched) {
      patched =
        entry.toolLifecycleStatus === thought.toolLifecycleStatus ||
        entry.toolLifecycleStatus === undefined
          ? thought
          : { ...thought, toolLifecycleStatus: entry.toolLifecycleStatus };
      patchedThoughts.set(entry, patched);
    }
    return patched;
  };
  const patchedGroups = new Map<WorkLogEntry[], WorkLogEntry[]>();
  const patchGroup = (group: WorkLogEntry[]) => {
    if (!group.some((entry) => thoughts.has(entry.id))) return group;
    const patched = patchedGroups.get(group) ?? group.map(patchThought);
    patchedGroups.set(group, patched);
    return patched;
  };
  const patchedLiveThoughtIds = new Set<string>();
  const rows = previous.rows.map((row): MessagesTimelineRow => {
    if (row.kind === "proposed-plan") {
      const proposedPlan = plans.get(row.id);
      return proposedPlan ? { ...row, proposedPlan } : row;
    }
    if (row.kind === "work-live") {
      const groupedEntries = patchGroup(row.groupedEntries);
      if (groupedEntries === row.groupedEntries) return row;
      for (const entry of groupedEntries) {
        if (thoughts.has(entry.id)) patchedLiveThoughtIds.add(entry.id);
      }
      return {
        ...row,
        entry: patchThought(row.entry),
        groupedEntries,
        ...(row.thought ? { thought: patchThought(row.thought) } : {}),
      };
    }
    if (row.kind === "work") {
      const groupedEntries = patchGroup(row.groupedEntries);
      return groupedEntries === row.groupedEntries ? row : { ...row, groupedEntries };
    }
    if (row.kind !== "message" && row.kind !== "assistant-meta") return row;
    const entry = replacements.get(row.message);
    return entry
      ? {
          ...row,
          message: entry.message,
          ...(entry.projectedItem === undefined ? {} : { projectedItem: entry.projectedItem }),
        }
      : row;
  });
  // Only a live row holds thinking without deriving a label from its text. Settled
  // groups, folded turns, and work toggles summarize it, so they need the full rebuild.
  for (const id of thoughts.keys()) if (!patchedLiveThoughtIds.has(id)) return null;
  return rows;
}

/**
 * Rows read a thought's text only through its blankness (visibility, the live
 * thought line) and through labels that live rows do not store.
 */
function isStreamingThoughtUpdate(previous: WorkLogEntry, next: WorkLogEntry): boolean {
  if (
    previous.itemType !== "reasoning" ||
    previous.projectedItem === undefined ||
    next.projectedItem === undefined ||
    !isStreamingTurnItemTextUpdate(previous.projectedItem, next.projectedItem) ||
    Boolean(previous.detail?.trim()) !== Boolean(next.detail?.trim())
  ) {
    return false;
  }
  const {
    detail: _before,
    structuredPayload: _beforeItem,
    projectedItem: _beforeRow,
    ...rest
  } = previous;
  const {
    detail: _after,
    structuredPayload: _afterItem,
    projectedItem: _afterRow,
    ...nextRest
  } = next;
  return shallow(rest, nextRest);
}

export function deriveMessagesTimelineRowsWithState(
  input: MessagesTimelineRowsInput,
  previous: MessagesTimelineRowsProjection | null = null,
  resolve: MessageResolver = m,
): MessagesTimelineRowsProjection {
  return {
    input,
    rows:
      (previous === null ? null : replaceStreamingMessageRows(input, previous)) ??
      deriveMessagesTimelineRows(input, resolve),
  };
}

export function computeStableMessagesTimelineRows(
  rows: MessagesTimelineRow[],
  previous: StableMessagesTimelineRowsState,
): StableMessagesTimelineRowsState {
  const next = new Map<string, MessagesTimelineRow>();
  let anyChanged = rows.length !== previous.byId.size;

  const result = rows.map((row, index) => {
    const prevRow = previous.byId.get(row.id);
    const nextRow =
      prevRow && isRowUnchanged(prevRow, row) ? prevRow : withPreviousWindowItems(row, prevRow);
    next.set(row.id, nextRow);
    if (!anyChanged && previous.result[index] !== nextRow) {
      anyChanged = true;
    }
    return nextRow;
  });

  return anyChanged ? { byId: next, result } : previous;
}

/** A changed working window keeps its unchanged items, so their rows skip rendering. */
function withPreviousWindowItems(
  row: MessagesTimelineRow,
  prevRow: MessagesTimelineRow | undefined,
): MessagesTimelineRow {
  if (row.kind !== "working" || prevRow?.kind !== "working" || !row.window || !prevRow.window) {
    return row;
  }
  const previousItems = new Map(prevRow.window.items.map((item) => [item.id, item]));
  let reused = false;
  const items = row.window.items.map((item) => {
    const previousItem = previousItems.get(item.id);
    if (previousItem === undefined || !sameWorkingWindowItem(previousItem, item)) return item;
    reused = true;
    return previousItem;
  });
  return reused ? { ...row, window: { ...row.window, items } } : row;
}

function isRowUnchanged(a: MessagesTimelineRow, b: MessagesTimelineRow): boolean {
  if (a.kind !== b.kind || a.id !== b.id) return false;
  if (a.continuesPromptStack !== b.continuesPromptStack) return false;
  if (a.superseded !== b.superseded) return false;
  if (a.continuesWorkLog !== b.continuesWorkLog) return false;
  if (a.precedesPrompt !== b.precedesPrompt) return false;
  if (a.endsTurn !== b.endsTurn) return false;

  switch (a.kind) {
    case "background-activity": {
      const bg = b as typeof a;
      return (
        a.createdAt === bg.createdAt &&
        a.updateCount === bg.updateCount &&
        shallow(a.updates, bg.updates) &&
        shallow(a.automations, bg.automations) &&
        a.active === bg.active &&
        a.expanded === bg.expanded &&
        shallow(a.runIds, bg.runIds) &&
        shallow(a.revealedRowIds, bg.revealedRowIds) &&
        a.foldedAnswer === bg.foldedAnswer
      );
    }
    case "working":
      return (
        a.createdAt === (b as typeof a).createdAt &&
        sameWorkingWindow(a.window, (b as typeof a).window) &&
        a.compacting === (b as typeof a).compacting
      );
    case "thinking": {
      const bt = b as typeof a;
      return (
        a.createdAt === bt.createdAt &&
        a.groupId === bt.groupId &&
        a.expanded === bt.expanded &&
        a.label === bt.label
      );
    }
    case "worktree-setup":
      return a.snapshot === (b as typeof a).snapshot;

    case "assistant-meta": {
      const bm = b as typeof a;
      return (
        a.createdAt === bm.createdAt &&
        a.projectedItem === bm.projectedItem &&
        a.message === bm.message &&
        a.showAssistantCopyButton === bm.showAssistantCopyButton &&
        a.assistantCopyStreaming === bm.assistantCopyStreaming
      );
    }

    case "turn-fold": {
      const bf = b as typeof a;
      return (
        a.createdAt === bf.createdAt &&
        a.label === bf.label &&
        a.ending === bf.ending &&
        sameDiffLineStat(a.diff, bf.diff) &&
        a.expanded === bf.expanded &&
        a.foldable === bf.foldable &&
        a.failureMessage === bf.failureMessage &&
        a.noticeMessage === bf.noticeMessage &&
        a.resetAt === bf.resetAt &&
        (a.deferredWorkItemIds ?? []).length === (bf.deferredWorkItemIds ?? []).length &&
        (a.deferredWorkItemIds ?? []).every((id, index) => id === bf.deferredWorkItemIds?.[index])
      );
    }

    case "attempt-fold": {
      const bf = b as typeof a;
      return (
        a.createdAt === bf.createdAt &&
        a.label === bf.label &&
        a.expanded === bf.expanded &&
        (a.deferredWorkItemIds ?? []).length === (bf.deferredWorkItemIds ?? []).length &&
        (a.deferredWorkItemIds ?? []).every((id, index) => id === bf.deferredWorkItemIds?.[index])
      );
    }

    case "context-compaction": {
      const bc = b as typeof a;
      return (
        a.createdAt === bc.createdAt &&
        a.label === bc.label &&
        a.active === bc.active &&
        a.title === bc.title &&
        a.compacted === bc.compacted &&
        a.failed === bc.failed &&
        a.failure === bc.failure &&
        a.tokenCounts?.before === bc.tokenCounts?.before &&
        a.tokenCounts?.after === bc.tokenCounts?.after
      );
    }

    case "proposed-plan":
      return a.proposedPlan === (b as typeof a).proposedPlan;

    case "viewed-images": {
      const bv = b as typeof a;
      return a.createdAt === bv.createdAt && sameViewedImages(a.images, bv.images);
    }

    case "html-render": {
      // Tool updates rebuild entries; preserve frames for unchanged pages.
      const bh = b as typeof a;
      return a.createdAt === bh.createdAt && htmlRenderReferencesEqual(a.htmlRender, bh.htmlRender);
    }

    case "sent-message": {
      const bs = b as typeof a;
      return a.createdAt === bs.createdAt && a.text === bs.text;
    }

    case "mcp-app": {
      const bm = b as typeof a;
      return (
        a.createdAt === bm.createdAt &&
        a.revision === bm.revision &&
        mcpAppReferencesEqual(a.mcpApp, bm.mcpApp)
      );
    }

    case "event":
      return (
        a.projectedItem === (b as typeof a).projectedItem &&
        a.resourceSummary === (b as typeof a).resourceSummary &&
        Equal.equals(a.subagents, (b as typeof a).subagents)
      );

    case "work": {
      const bw = b as typeof a;
      return (
        a.isExpandedToolGroup === bw.isExpandedToolGroup &&
        a.displayLabel === bw.displayLabel &&
        Equal.equals(a.groupedEntries, bw.groupedEntries)
      );
    }

    case "work-live": {
      const bw = b as typeof a;
      return (
        a.createdAt === bw.createdAt &&
        a.groupId === bw.groupId &&
        a.expanded === bw.expanded &&
        a.active === bw.active &&
        Equal.equals(a.entry, bw.entry) &&
        Equal.equals(a.groupedEntries, bw.groupedEntries)
      );
    }

    case "work-toggle": {
      const bw = b as typeof a;
      return (
        a.createdAt === bw.createdAt &&
        a.runId === bw.runId &&
        a.groupId === bw.groupId &&
        a.hiddenCount === bw.hiddenCount &&
        a.expanded === bw.expanded &&
        a.summary === bw.summary &&
        a.summaryKind === bw.summaryKind &&
        a.toolSurface === bw.toolSurface &&
        Equal.equals(a.toolIcon, bw.toolIcon) &&
        a.hasFailure === bw.hasFailure
      );
    }

    case "message": {
      const bm = b as typeof a;
      return (
        a.message === bm.message &&
        a.projectedItem === bm.projectedItem &&
        a.switchHandoff === bm.switchHandoff &&
        a.showAssistantMeta === bm.showAssistantMeta &&
        a.assistantMetaBelow === bm.assistantMetaBelow &&
        a.suppressEmptyResponse === bm.suppressEmptyResponse &&
        a.showAssistantCopyButton === bm.showAssistantCopyButton &&
        a.assistantCopyStreaming === bm.assistantCopyStreaming &&
        a.revertTurnCount === bm.revertTurnCount &&
        a.groupedWithNext === bm.groupedWithNext &&
        a.groupedWithPrevious === bm.groupedWithPrevious &&
        shallow(a.command, bm.command)
      );
    }
  }
}

/** The working bar's short name for a pending approval, like "Approve git push". */
export function pendingApprovalSlotLabel(
  approval: {
    readonly requestKind: string;
    readonly detail?: string | undefined;
    readonly appName?: string | undefined;
  },
  resolve: MessageResolver = m,
): string {
  switch (approval.requestKind) {
    case "command": {
      const words = (approval.detail ?? "")
        .trim()
        .split(/\s+/u)
        .filter((word) => word.length > 0 && !/^[A-Z_][A-Z0-9_]*=/u.test(word))
        .slice(0, 2)
        .join(" ");
      return words ? resolve(msg`Approve ${{ command: words }}`) : resolve(msg("Approve command"));
    }
    case "file-read":
      return resolve(msg("Approve file read"));
    case "file-change":
      return resolve(msg("Approve file change"));
    case "mcp-elicitation":
      return approval.appName
        ? resolve(msg`Approve ${{ app: approval.appName }}`)
        : resolve(msg("Approve app access"));
    default:
      return resolve(msg("Approve permission"));
  }
}

export function handoffRunsSignature(
  runs: ReadonlyArray<HandoffTimelineRun>,
  shownRunIds: ReadonlySet<RunId>,
): string {
  return runs
    .map(({ id, providerInstanceId, ordinal, modelSelection, status }) =>
      JSON.stringify([
        id,
        providerInstanceId,
        ordinal,
        modelSelection,
        shownRunIds.has(id) && status !== "queued" && status !== "rolled_back",
      ]),
    )
    .join("\n");
}

// Expanded-id sets can be rebuilt during render without changing which rows are visible.
export function sameRowsInput(
  left: MessagesTimelineRowsInput,
  right: MessagesTimelineRowsInput,
): boolean {
  for (const key of Object.keys(right) as Array<keyof MessagesTimelineRowsInput>) {
    const previous = left[key];
    const next = right[key];
    if (Object.is(previous, next)) continue;
    if (previous instanceof Set && next instanceof Set && shallow(previous, next)) continue;
    return false;
  }
  return Object.keys(left).length === Object.keys(right).length;
}
