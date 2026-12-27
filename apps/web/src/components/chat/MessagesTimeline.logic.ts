import { traceGroupPattern, type TracePattern } from "./TraceSignal.logic";
import * as DateTime from "effect/DateTime";
import { type M, mSource, msg, plural, part } from "gt-react";
import {
  selectRetainedTurnFoldAssistantIds,
  selectSupersededTurnFoldUpdateIds,
  turnItemFoldReplyEntry,
  type TurnFoldReplyEntry,
} from "@t3tools/client-runtime/turn-fold-replies";
import { isSubstantiveReply } from "@t3tools/shared/turnFoldReplies";
import { commandNotificationLabel } from "@t3tools/shared/toolActivity";
import {
  worktreeSetupAgentStarted,
  worktreeSetupSettledTurn,
} from "@t3tools/client-runtime/worktree-setup";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import {
  isLiveSubagentTurnItem,
  countLiveSubagentTurnItems,
  createSubagentWakeMatcher,
  isMonitorWake,
  waitingOnSubagentsLabel,
} from "@t3tools/client-runtime/state/subagentRuntime";
import * as Equal from "effect/Equal";
import { shallow } from "zustand/vanilla/shallow";
import { claudeResumeCompactionAge } from "@t3tools/shared/claudeCompaction";
import {
  IDLE_COMPACTING_LABELS,
  IDLE_COMPACTION_TITLES,
} from "@t3tools/client-runtime/user-message";
import type { CutOffRun } from "@t3tools/client-runtime/state/thread-history-merge";
import type { HandoffTimelineRun } from "@t3tools/client-runtime/handoff";
import { renderCodexDirectivesForCopy } from "~/markdown/markdownText";
import {
  commandDisplayText,
  commandProgramName,
} from "@t3tools/client-runtime/work-log/command-label";
import {
  commandlessCommandLabel,
  workEntryCommandDescription,
  genericCommandStatusLabel,
  isCommandCompletion,
  liveActivityToolStatus,
  normalizeCompactToolLabel,
  resolveWorkEntryToolPresentation,
  summarizeToolGroup,
  toolGroupAction,
  workEntryFileAction,
  workEntryFileLabel,
  toolGroupSummaryKind,
  contextCompactionTokenCounts,
  latestRunningWork,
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
  type MessageId,
  type RunAttemptId,
  type RuntimeRequestId,
  type ThreadId,
  type TurnItemId,
  RunId,
} from "@t3tools/contracts/baseSchemas";
import {
  idleCompactionOf,
  isCompactionCommandMessage,
  isOrchestrationV2WorkActive,
  type OrchestrationV2IdleCompaction,
  type OrchestrationV2ThreadReference,
  type OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { WorktreeSetupSnapshot } from "@t3tools/contracts/worktreeSetup";
import type { ThreadRunSummary } from "@t3tools/client-runtime/state/shell";
import type { ThreadHistoryGapSeam } from "@t3tools/client-runtime/state/threads";
import type { ToolCallVisibility } from "@t3tools/contracts/settings";
import { resolveT3McpToolDefinition } from "@t3tools/shared/t3McpToolPresentation";
import { deriveUpdateSections, updateGroupId, updateHeadline } from "./updateSections";
import type { TimelineUpdate, UpdateSection } from "./updateSections";
import { compactDynamicToolOutput } from "@t3tools/shared/toolOutput";
import { htmlRenderReferencesEqual, type HtmlRenderReference } from "@t3tools/shared/htmlRender";
import { mcpAppReferencesEqual, type McpAppReference } from "@t3tools/shared/mcpApp";
import { formatWholeSecondsDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { formatWorkspaceRelativePath } from "../../filePathDisplay";
import type { MessageResolver } from "../../i18n/messages";
import { collectToolFilePaths } from "@t3tools/shared/toolActivity";
import {
  dynamicToolTitle,
  formatReadToolLabel,
  formatSearchToolLabel,
} from "@t3tools/shared/toolActivityCopy";
import { isHostPath } from "@t3tools/shared/path";

export function timelineEntryRunId(entry: TimelineEntry): RunId | null {
  if (entry.kind === "message") {
    return entry.message.role === "assistant" ? (entry.message.runId ?? null) : null;
  }
  if (entry.kind === "proposed-plan") {
    return entry.proposedPlan.runId;
  }
  if (
    entry.kind === "html-render" ||
    entry.kind === "home-widget" ||
    entry.kind === "mcp-app" ||
    entry.kind === "sent-message"
  ) {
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
  resolve: MessageResolver = mSource,
) {
  if (entry.itemType === "system_notice") return entry.label;
  if (entry.itemType === "reasoning" || entry.tone === "thinking") {
    const thought = entry.detail?.trim().replace(/\s+/g, " ");
    return thought || entry.label;
  }
  const toolPresentation = resolveWorkEntryToolPresentation(entry, undefined, resolve);
  if (toolPresentation) return toolPresentation.displayName;
  if (entry.itemType === "command_execution") {
    const label = workEntryCommandDescription(entry, resolve);
    if (label) return label;
  }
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
      ? (workEntryFileLabel(entry, resolve, path) ?? path)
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
  resolve: MessageResolver = mSource,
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
  const description = workEntryCommandDescription(entry, resolve);
  if (description) return description;
  const command = entry.command?.trim();
  if (command) {
    const program =
      /^(?:pnpm|npm|yarn|bun|vp|cargo|make) (?:run )?(?:test|build|check|lint|typecheck|dev|start|fmt)$/u.test(
        command,
      )
        ? command
        : commandProgramName(command, windowsHost);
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
  const { rowIndices, visibleStart, visibleEnd } = input;
  if (visibleStart == null || visibleEnd == null) return null;
  // The turn starts are sorted. Prefer the first visible user message.
  let low = 0;
  let high = rowIndices.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (rowIndices[middle]! < visibleStart) low = middle + 1;
    else high = middle;
  }
  if (low < rowIndices.length && rowIndices[low]! <= visibleEnd) return low;
  return low > 0 ? low - 1 : null;
}

export function resolveTimelineMinimapHasPersistentGutter(sideGutter: number): boolean {
  // ChatCanvas subtracts half of a scrollbar width measured in whole pixels, so under
  // browser zoom a 48px gutter can measure up to half a pixel off.
  return Math.round(sideGutter) >= TIMELINE_MINIMAP_PERSISTENT_GUTTER;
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

export type TimelineLatestRun = Pick<
  ThreadRunSummary,
  "runId" | "status" | "startedAt" | "completedAt" | "turnEnded"
>;

const INLINE_AGENT_LIMIT = 3;

type AgentDisclosure = {
  readonly groupId: string;
  readonly count: number;
  readonly expanded: boolean;
};

const LIVE_ACTIVITY_ROW_ID = "live-activity-row";

export type MessagesTimelineRow = MessagesTimelineRowContent & {
  readonly continuesWorkLog?: boolean;
  readonly historyEndOrdinal?: number | undefined;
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
      kind: "worktree-setup";
      id: string;
      createdAt: string | null;
      snapshot: WorktreeSetupSnapshot;
      embedded: boolean;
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
      /** Every call of the group, the running one included; null while it only holds thoughts. */
      summary: string | null;
      thought?: WorkLogEntry;
    }
  | {
      kind: "working";
      id: string;
      createdAt: string | null;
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
      pattern: TracePattern;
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
      images: ReadonlyArray<ViewedImage>;
      /** The entries generating an image right now. */
      generating: ReadonlyArray<string>;
    }
  | {
      kind: "turn-fold";
      /** Set when earlier replies are folded in here, not only a turn's work. */
      hasUpdates?: true;
      /** The live turn's working row, when these updates come right under it: one line, not two. */
      workingSince?: string;
      deferredWorkItemIds?: ReadonlyArray<string>;
      id: string;
      createdAt: string;
      runId: RunId;
      label: string;
      expanded: boolean;
    }
  | {
      /** One earlier reply, named by its first sentence; its own rows follow when expanded. */
      kind: "update-line";
      id: string;
      createdAt: string;
      groupId: string;
      headline: string;
      expanded: boolean;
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
      showDivider?: true;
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
      showAssistantMeta: boolean;
      /** The footer moved to an assistant-meta row below this run's trailing rows. */
      assistantMetaBelow?: boolean;
      suppressEmptyResponse?: boolean;
      showAssistantCopyButton: boolean;
      assistantCopyStreaming: boolean;
      revertTurnCount?: number | undefined;
      /** Another of your messages follows directly, so the two sit closer together. */
      groupedWithNext?: boolean;
      /** Another of your messages sits directly above, so the joined corners tighten. */
      groupedWithPrevious?: boolean;
      /** Set when the message above is a steer too, so the label shows once. */
      continuesSteer?: boolean;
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
      agentDisclosure?: AgentDisclosure | undefined;
      resourceSummary?: boolean;
      /** On a stopped run's result, the thread whose agent asked for the stop. */
      stoppedBy?: OrchestrationV2ThreadReference | undefined;
      /** A context handoff between two separate messages draws a rule. */
      showDivider?: true;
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
      kind: "home-widget";
      id: string;
      createdAt: string;
      widgetId: string;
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

export interface StableMessagesTimelineRowsState {
  byId: ReadonlyMap<string, number>;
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
  isActive: (entry: WorkLogEntry) => boolean,
): Array<Extract<MessagesTimelineRow, { kind: "viewed-images" }>> {
  const images = workEntriesViewedImages(groupedEntries);
  const generating = groupedEntries
    .filter((entry) => isImageGeneration(entry) && isActive(entry))
    .map((entry) => entry.id);
  return images.length === 0 && generating.length === 0
    ? []
    : [{ kind: "viewed-images", id: `${groupId}:viewed-images`, createdAt, images, generating }];
}

/** Codex names its tool `image_gen.imagegen`; MCP servers use names like `mcp__x__generate_image`. */
function isImageGeneration({ structuredPayload: item }: WorkLogEntry): boolean {
  return (
    item?.type === "dynamic_tool" &&
    /(?:^|[./]|__)(?:image_?gen(?:eration)?|generate_?images?)$/i.test(item.toolName ?? "")
  );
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

interface TurnFold {
  runId: RunId;
  anchorEntryId: string;
  createdAt: string;
  hiddenEntryIds: ReadonlySet<string>;
  /** Every entry in the segment, including the cards a fold never hides. */
  entryIds: ReadonlySet<string>;
  label: string;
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
  retainedReplyEntryIds: ReadonlySet<string>,
): ReadonlyMap<string, SupersededAttemptFold> {
  if (!timelineEntries.some((entry) => entry.attempt?.status === "superseded")) return new Map();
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
      entry.kind === "home-widget" ||
      entry.kind === "mcp-app" ||
      entry.kind === "sent-message" ||
      timelineEntryIsPersistentResourceCard(entry) ||
      (entry.kind === "work" && entry.entry.itemType === "system_notice")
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

function timelineEntryFoldRunId(entry: TimelineEntry, runlessKey: RunId | null): RunId | null {
  if (entry.kind === "work" && entry.entry.itemType === "system_notice") return null;
  if (entry.kind === "message" && entry.message.role === "assistant") {
    return entry.message.runId ?? runlessKey;
  }
  if (entry.kind === "work") {
    return entry.entry.runId ?? runlessKey;
  }
  if (
    entry.kind === "event" &&
    (timelineEntryIsPersistentResourceCard(entry) || entry.projectedItem.item.type === "subagent")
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

function timelineEntryEnd(entry: TimelineEntry): string {
  if (entry.kind === "message") return entry.message.updatedAt;
  // Work cut short by Stop or a restart ends when it stopped, not when it started.
  const item = entry.kind === "work" ? entry.entry.projectedItem?.item : undefined;
  if (!item?.completedAt || (item.status !== "interrupted" && item.status !== "cancelled")) {
    return entry.createdAt;
  }
  return maxIsoTimestamp(entry.createdAt, DateTime.formatIso(item.completedAt)) ?? entry.createdAt;
}

function timelineEntryIsCompaction(entry: TimelineEntry): boolean {
  return entry.kind === "work" && entry.entry.sourceActivityKind === "context-compaction";
}

function responseBoundaryRunId(entry: TimelineEntry): RunId | null {
  if (entry.kind === "message") return entry.message.runId ?? null;
  if (entry.kind === "work") return entry.entry.runId ?? null;
  return null;
}

// Group promptless restarts under the initiating prompt until settled.
function lastResponseBoundaryIndex(timelineEntries: ReadonlyArray<TimelineEntry>): number {
  return timelineEntries.findLastIndex((entry, index) => {
    if (!timelineEntryStartsResponse(entry)) return false;
    // A report delivered during a turn doesn't start a new response. A wake after the answer does.
    if (entry.kind !== "work" || !isCommandCompletion(entry.entry.structuredPayload)) return true;
    const previous = timelineEntries[index - 1];
    return !previous || responseBoundaryRunId(previous) !== entry.entry.runId;
  });
}

function deriveActiveVisualResponseRunIds(input: {
  timelineEntries: ReadonlyArray<TimelineEntry>;
  unsettledRunId: RunId | null;
  isWorking: boolean;
}): ReadonlySet<RunId> {
  const runIds = new Set<RunId>();
  if (input.unsettledRunId === null) {
    return runIds;
  }

  runIds.add(input.unsettledRunId);
  if (!input.isWorking) {
    return runIds;
  }

  const latestResponseBoundaryIndex = lastResponseBoundaryIndex(input.timelineEntries);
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

function timelineEntryIsFailedCommandNotice(entry: TimelineEntry): boolean {
  const item = entry.kind === "work" ? entry.entry.projectedItem?.item : undefined;
  return (
    item?.type === "notification" && item.source.kind === "command" && item.outcome === "failed"
  );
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
      hasAttachments: (entry.message.attachments?.length ?? 0) > 0,
      phase: assistantItem?.phase,
      delivery: assistantItem?.delivery,
    };
  }
  if (entry.kind === "work") {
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
  /** Each wake run folded into this turn starts at this index into `entries`. */
  wakeSegments: Array<{ startIndex: number; runId: RunId }>;
  /** Every folded wake notice's index into `entries`; one wake run can take several. */
  wakeNoticeIndexes: Set<number>;
}

const normalizeCommandText = (text: string) => text.replace(/\s+/g, " ").trim();

const commandTextsByItem = new WeakMap<object, ReadonlyArray<string>>();

function commandItemTexts(item: { input?: string; description?: string | undefined }) {
  let texts = commandTextsByItem.get(item);
  if (!texts) {
    texts = [item.input, item.description]
      .map((text) => normalizeCommandText(text ?? ""))
      .filter(Boolean);
    commandTextsByItem.set(item, texts);
  }
  return texts;
}

/**
 * The runs that may have launched the commands each wake run reports. A command notice carries no
 * source run, so its text is matched, and a run whose work is not loaded yet stays a candidate.
 */
function commandWakeLaunchRunIds(
  timelineEntries: ReadonlyArray<TimelineEntry>,
): ReadonlyMap<RunId, ReadonlySet<RunId>> {
  const launchesByWakeRunId = new Map<RunId, ReadonlySet<RunId>>();
  const runIdByCommand = new Map<string, RunId>();
  const deferredRunIds = new Set<RunId>();
  for (const entry of timelineEntries) {
    if (entry.kind !== "work" || entry.entry.runId == null) continue;
    const { runId } = entry.entry;
    const item = entry.entry.projectedItem?.item;
    if (item?.deferredWork) deferredRunIds.add(runId);
    if (item?.type === "command_execution") {
      for (const command of commandItemTexts(item)) runIdByCommand.set(command, runId);
    }
    if (
      item?.type !== "notification" ||
      item.source.kind !== "command" ||
      launchesByWakeRunId.has(runId)
    ) {
      continue;
    }
    const label = item.detail ?? commandNotificationLabel(item)?.command;
    if (label === undefined) {
      // A notice about several commands names none of them.
      launchesByWakeRunId.set(runId, new Set([...runIdByCommand.values(), ...deferredRunIds]));
      continue;
    }
    const truncated = item.detailTruncated === true || label.endsWith("…");
    const reported = normalizeCommandText(label.replace(/…$/, ""));
    const launchRunId =
      runIdByCommand.get(reported) ??
      (truncated && reported
        ? [...runIdByCommand].findLast(([command]) => command.startsWith(reported))?.[1]
        : undefined);
    launchesByWakeRunId.set(
      runId,
      launchRunId === undefined ? new Set(deferredRunIds) : new Set([launchRunId]),
    );
  }
  return launchesByWakeRunId;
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
  separateWakeRunIds: ReadonlySet<RunId> = new Set(),
  // Read before tool visibility filtering, which can hide the launching command.
  commandLaunches: ReadonlyMap<RunId, ReadonlySet<RunId>> = commandWakeLaunchRunIds(
    timelineEntries,
  ),
  foldBackgroundUpdates = false,
) {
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
  const wakeTargetByRunId = new Map<RunId, RunId>();
  const wakeEntryIds = new Set<string>();
  const completedWakeIds = new Set<string>();
  const wakes = createSubagentWakeMatcher();
  let previousKey: RunId | null = null;
  const commandLaunchedBy = (wakeRunId: RunId, key: RunId) =>
    [...(commandLaunches.get(wakeRunId) ?? [])].some(
      (runId) => (wakeTargetByRunId.get(runId) ?? runId) === key,
    );
  for (const [index, entry] of timelineEntries.entries()) {
    const wake =
      entry.kind === "work" && entry.entry.itemType === "notification" ? entry.entry : null;
    if (
      previousKey !== null &&
      wake?.runId != null &&
      wake.runId !== previousKey &&
      !separateWakeRunIds.has(wake.runId) &&
      (wakes.matches(wake.projectedItem?.item, previousKey) ||
        commandLaunchedBy(wake.runId, previousKey) ||
        (foldBackgroundUpdates &&
          groupsByRunId.has(previousKey) &&
          isMonitorWake(wake.projectedItem?.item)))
    ) {
      wakeTargetByRunId.set(wake.runId, previousKey);
      wakeEntryIds.add(entry.id);
      // The launching turn already shows the result for every matched task.
      const item = wake.projectedItem?.item;
      if (
        item?.type === "notification" &&
        item.outcome === "completed" &&
        item.source.kind === "delegated_task"
      ) {
        completedWakeIds.add(entry.id);
      }
    } else if (timelineEntryStartsResponse(entry)) {
      const nextEntry = timelineEntries[index + 1];
      pendingBoundary = nextEntry
        ? { createdAt: entry.createdAt, anchorEntryId: nextEntry.id }
        : null;
      const boundaryRunId = responseBoundaryRunId(entry);
      runlessKey = boundaryRunId == null ? RunId.make(`runless:${entry.id}`) : null;
      responseKey = boundaryRunId ?? runlessKey;
      previousKey =
        (foldBackgroundUpdates && responseKey !== null
          ? wakeTargetByRunId.get(responseKey)
          : undefined) ?? responseKey;
      continue;
    }
    if (entry.kind === "message" && timelineEntryIsSteer(entry)) {
      const ownSteerRunId = entry.message.runId ?? responseKey;
      const steerRunId =
        ownSteerRunId === null ? null : (wakeTargetByRunId.get(ownSteerRunId) ?? ownSteerRunId);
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
    const resolvedRunId =
      responseKey !== null && (promptIndexByRunId.get(ownRunId) ?? -1) > index
        ? responseKey
        : ownRunId;
    const runId = wakeTargetByRunId.get(resolvedRunId) ?? resolvedRunId;
    if (entry.kind === "event") wakes.record(entry.projectedItem.item, runId);
    previousKey = runId;
    let group = groupsByRunId.get(runId);
    if (!group) {
      group = {
        entries: [],
        runless: runId === runlessKey,
        startBoundary: pendingBoundary?.createdAt ?? null,
        anchorEntryId: pendingBoundary?.anchorEntryId ?? entry.id,
        steerSegments: [],
        wakeSegments: [],
        wakeNoticeIndexes: new Set(),
      };
      pendingBoundary = null;
      groupsByRunId.set(runId, group);
    }
    if (resolvedRunId !== runId && group.wakeSegments.at(-1)?.runId !== resolvedRunId) {
      group.wakeSegments.push({ startIndex: group.entries.length, runId: resolvedRunId });
    }
    if (wakeEntryIds.has(entry.id)) group.wakeNoticeIndexes.add(group.entries.length);
    group.entries.push(entry);
  }
  return { groupsByRunId, runlessKey, completedWakeIds };
}

function turnGroupIsStreaming(group: TurnGroup): boolean {
  return group.entries.some((entry) => entry.kind === "message" && entry.message.streaming);
}

/**
 * Replies the shared fold rules keep visible in settled turns, with `answerIds`
 * that no newer update replaced. Pass the entries before tool visibility
 * filtering: hidden tools still count as work.
 */
function deriveFoldRetainedAssistantEntryIds(
  timelineEntries: ReadonlyArray<TimelineEntry>,
  separateWakeRunIds?: ReadonlySet<RunId>,
  answerIds?: ReadonlySet<string>,
  foldBackgroundUpdates = false,
): ReadonlySet<string> {
  // Cards and events that never fold are still work in the response they sit in.
  const { groupsByRunId } = groupTimelineEntriesByTurn(
    // The mobile feed drops delegate calls too, so both clients count the same work.
    foldBackgroundUpdates ? withoutSubagentDelegationRows(timelineEntries) : timelineEntries,
    (entry, runlessKey, responseKey) =>
      timelineEntryFoldRunId(entry, runlessKey) ??
      (entry.kind === "work" || entry.kind === "message" ? null : responseKey),
    separateWakeRunIds,
    undefined,
    foldBackgroundUpdates,
  );
  const retained = new Set(answerIds);
  for (const group of groupsByRunId.values()) {
    if (turnGroupIsStreaming(group)) continue;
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
      const reply = entry === undefined ? null : timelineEntryToTurnFoldReplyEntry(entry);
      if (reply !== null) replies.push(reply);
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

/** Progress notes a live wake has moved past: they no longer end the response. */
function deriveContinuedReplyIds(
  timelineEntries: ReadonlyArray<TimelineEntry>,
  liveRunId: RunId,
  commandLaunches: ReadonlyMap<RunId, ReadonlySet<RunId>>,
): ReadonlySet<string> {
  const ids = new Set<string>();
  const { groupsByRunId } = groupTimelineEntriesByTurn(
    timelineEntries,
    undefined,
    undefined,
    commandLaunches,
  );
  for (const group of groupsByRunId.values()) {
    const wake = group.wakeSegments.find((segment) => segment.runId === liveRunId);
    if (wake === undefined) continue;
    for (const entry of group.entries.slice(0, wake.startIndex)) {
      if (
        entry.kind === "message" &&
        entry.message.role === "assistant" &&
        !isSubstantiveReply(entry.message)
      ) {
        ids.add(entry.message.id);
      }
    }
  }
  return ids;
}

/** Wakes that keep their own response: the one still answering, and a latest run that did not complete. */
function separateSubagentWakeRunIds(
  latestRun: TimelineLatestRun | null,
  unfoldedRunIds: ReadonlySet<RunId>,
): ReadonlySet<RunId> {
  if (latestRun === null || latestRun.status === "completed") return unfoldedRunIds;
  return new Set(unfoldedRunIds).add(latestRun.runId);
}

function deriveTurnFolds(input: {
  timelineEntries: ReadonlyArray<TimelineEntry>;
  turnGroups?: ReturnType<typeof groupTimelineEntriesByTurn>;
  commandLaunches?: ReadonlyMap<RunId, ReadonlySet<RunId>>;
  terminalAssistantMessageIds: ReadonlySet<string>;
  latestRun: TimelineLatestRun | null;
  cutOffRun?: CutOffRun | undefined;
  unfoldedRunIds: ReadonlySet<RunId>;
  runlessWorkActive: boolean;
  retainedAssistantReplyEntryIds: ReadonlySet<string>;
  foldBackgroundUpdates: boolean;
  resolve: MessageResolver;
}): ReadonlyMap<string, TurnFold> {
  const interruptedRunIds = new Set<RunId>();
  // Interrupt events stay out of turn groups, but a stopped turn ran until its stop landed.
  const stoppedAtByRunId = new Map<RunId, string>();
  for (const entry of input.timelineEntries) {
    if (
      entry.kind === "event" &&
      entry.projectedItem.item.runId !== null &&
      (entry.projectedItem.item.type === "run_interrupt_request" ||
        entry.projectedItem.item.type === "run_interrupt_result")
    ) {
      const { runId } = entry.projectedItem.item;
      interruptedRunIds.add(runId);
      if (entry.projectedItem.item.type === "run_interrupt_result") {
        stoppedAtByRunId.set(
          runId,
          maxIsoTimestamp(stoppedAtByRunId.get(runId) ?? null, entry.createdAt) ?? entry.createdAt,
        );
      }
    }
  }
  const { groupsByRunId, runlessKey } =
    input.turnGroups ??
    groupTimelineEntriesByTurn(
      input.timelineEntries,
      undefined,
      separateSubagentWakeRunIds(input.latestRun, input.unfoldedRunIds),
      input.commandLaunches,
      input.foldBackgroundUpdates,
    );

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
    if (turnGroupIsStreaming(group)) {
      continue;
    }
    const hiddenEntryIds = new Set<string>();
    const terminalEntry = group.entries.findLast(
      (entry): entry is Extract<TimelineEntry, { kind: "message" }> =>
        entry.kind === "message" && input.terminalAssistantMessageIds.has(entry.message.id),
    );
    const terminalEntryIndex = terminalEntry
      ? group.entries.indexOf(terminalEntry)
      : group.entries.length;
    // A compaction folds with the work around it. After the reply it divides two messages instead,
    // so the latest one there stays.
    const visibleCompactionId = group.entries.findLast(
      (entry, index) => index > terminalEntryIndex && timelineEntryIsCompaction(entry),
    )?.id;
    for (const [index, entry] of group.entries.entries()) {
      if (entry === terminalEntry) {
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
        input.retainedAssistantReplyEntryIds.has(entry.id)
      ) {
        continue;
      }
      if (timelineEntryFailedItem(entry) !== null) continue;
      if (
        entry.kind === "work" &&
        entry.entry.itemType === "notification" &&
        (entry.entry.runId === runId ||
          // A wake that ended without a reply is still the newest update.
          (input.foldBackgroundUpdates &&
            (terminalEntry === undefined || index > terminalEntryIndex)))
      ) {
        continue;
      }
      if (entry.kind === "work" && entry.entry.questionAnswer !== undefined) continue;
      if (timelineEntryIsFailedCommandNotice(entry)) continue;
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
      (input.latestRun?.runId === runId && input.latestRun.status === "interrupted");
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
    const stoppedAt = stoppedAtByRunId.get(runId) ?? null;
    const lastWorkEnd = timelineEntryEnd(lastTurnEntry);
    const lastEntryEnd = maxIsoTimestamp(lastWorkEnd, stoppedAt) ?? lastWorkEnd;
    const turnEnd =
      maxIsoTimestamp(terminalEntry?.message.updatedAt ?? null, lastEntryEnd) ?? lastEntryEnd;
    const cutOffStart = input.cutOffRun?.id === runId && input.cutOffRun.startedAt;
    const firstStart = cutOffStart ? DateTime.formatIso(cutOffStart) : firstEntry.createdAt;
    // Wake runs folded into this turn count their own time, not the wait before them.
    const runSpans = [
      { runId, startIndex: 0, start: group.startBoundary ?? firstStart },
      ...group.wakeSegments.map((segment) => ({
        ...segment,
        start: group.entries[segment.startIndex]?.createdAt ?? firstEntry.createdAt,
      })),
    ];
    const elapsedMs = runSpans.reduce<number | null>((total, span, index) => {
      const latestRun = input.latestRun;
      const nextStartIndex = runSpans[index + 1]?.startIndex;
      const spanMs =
        latestRun?.runId === span.runId && latestRun.startedAt && latestRun.completedAt
          ? computeElapsedMs(latestRun.startedAt, latestRun.completedAt)
          : computeElapsedMs(
              span.start,
              nextStartIndex === undefined
                ? turnEnd
                : (group.entries
                    .slice(span.startIndex, nextStartIndex)
                    .filter((entry) => !lateSubagentIds.has(entry.id))
                    .map(timelineEntryEnd)
                    .reduce<string | null>(maxIsoTimestamp, null) ?? span.start),
            );
      return total === null || spanMs === null ? null : total + spanMs;
    }, 0);
    const { resolve } = input;
    const duration = elapsedMs !== null ? formatWholeSecondsDuration(elapsedMs, resolve) : null;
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
          .reduce<string | null>(
            maxIsoTimestamp,
            index === group.steerSegments.length - 1 ? stoppedAt : null,
          ) ?? steer.createdAt,
      );
      foldsByAnchorEntryId.set(anchorEntry.id, {
        runId: RunId.make(`${runId}:steer:${steer.id}`),
        anchorEntryId: anchorEntry.id,
        createdAt: steer.createdAt,
        hiddenEntryIds: segmentHiddenIds(entries),
        entryIds: new Set(entries.map((entry) => entry.id)),
        label:
          segmentMs !== null
            ? resolve(
                msg`Continued for ${{ duration: formatWholeSecondsDuration(segmentMs, resolve) }}`,
              )
            : resolve(msg("Continued")),
      });
    }
  }
  return foldsByAnchorEntryId;
}

interface UpdateFold {
  readonly section: UpdateSection;
  /** The first turn fold it takes in, so an open fold stays open when an update joins it. */
  readonly key: RunId;
  readonly foldAnchorIds: ReadonlySet<string>;
}

/** One line for everything before the newest reply: earlier replies and every turn's work. */
function deriveUpdateFolds(
  timelineEntries: ReadonlyArray<TimelineEntry>,
  foldsByAnchorEntryId: ReadonlyMap<string, TurnFold>,
  commandLaunches: ReadonlyMap<RunId, ReadonlySet<RunId>>,
): ReadonlyArray<UpdateFold> {
  return deriveUpdateSections(timelineEntries, commandLaunches).flatMap((section): UpdateFold[] => {
    // A monitor can start an independent response. Let the Labs setting decide which replies survive.
    if (
      section.runs.some(({ entries }) => {
        const first = entries[0];
        return first?.kind === "work" && isMonitorWake(first.entry.projectedItem?.item);
      })
    )
      return [];
    const folds = section.entries.flatMap((entry) => foldsByAnchorEntryId.get(entry.id) ?? []);
    if (section.earlier.length === 0 && folds.length < 2) return [];
    return [
      {
        section,
        key: folds[0]?.runId ?? RunId.make(`updates:${section.entries[0]!.id}`),
        foldAnchorIds: new Set(folds.map((fold) => fold.anchorEntryId)),
      },
    ];
  });
}

/** What an earlier update takes with it. Results made for the user stay where they were shown. */
function timelineEntryFoldsWithUpdate(entry: TimelineEntry): boolean {
  if (entry.kind === "message") return !entry.message.streaming;
  if (entry.kind === "work") return entry.entry.itemType !== "system_notice";
  if (entry.kind !== "event") return false;
  const { type } = entry.projectedItem.item;
  return (
    type === "subagent" ||
    type === "thread_created" ||
    type === "run_interrupt_request" ||
    type === "run_interrupt_result"
  );
}

function countSubagents(entries: Iterable<TimelineEntry | undefined>): number {
  const agents = new Set<string>();
  for (const entry of entries) {
    if (entry?.kind !== "event" || entry.projectedItem.item.type !== "subagent") continue;
    const { item } = entry.projectedItem;
    agents.add(item.childThreadId ?? item.subagentId);
  }
  return agents.size;
}

function joinFoldLabel(
  label: string,
  updates: number,
  subagents: number,
  resolve: MessageResolver,
): string {
  return [
    label,
    ...(updates > 0
      ? [
          resolve(
            msg`${plural({ count: updates }, { one: part`${{ count: updates }} update`, other: part`${{ count: updates }} updates` })}`,
          ),
        ]
      : []),
    ...(subagents > 0
      ? [
          resolve(
            msg`${plural({ count: subagents }, { one: part`${{ count: subagents }} subagent`, other: part`${{ count: subagents }} subagents` })}`,
          ),
        ]
      : []),
  ].join(", ");
}

function updateFoldLabel(
  section: UpdateSection,
  {
    isWorking,
    latestRun,
    resolve,
  }: { isWorking: boolean; latestRun: TimelineLatestRun | null; resolve: MessageResolver },
): string {
  const updates = section.earlier.length;
  const live =
    (section.isLast && isWorking) ||
    section.entries.some(
      (entry) => entry.kind === "event" && isLiveSubagentTurnItem(entry.projectedItem.item),
    );
  if (live && updates > 0) {
    return resolve(
      msg`${plural({ count: updates }, { one: part`${{ count: updates }} earlier update`, other: part`${{ count: updates }} earlier updates` })}`,
    );
  }
  let workedMs = 0;
  for (const [index, run] of section.runs.entries()) {
    if (latestRun?.runId === run.runId && latestRun.startedAt && latestRun.completedAt) {
      workedMs += computeElapsedMs(latestRun.startedAt, latestRun.completedAt) ?? 0;
      continue;
    }
    // The run still going is timed on the thread's last line.
    if (section.isLast && isWorking && latestRun?.runId === run.runId) continue;
    const start = (index === 0 ? section.prompt?.createdAt : null) ?? run.entries[0]!.createdAt;
    const end = run.entries
      .filter((entry) => entry.kind !== "event" || entry.projectedItem.item.type !== "subagent")
      .map(timelineEntryEnd)
      .reduce<string | null>(maxIsoTimestamp, null);
    workedMs += end === null ? 0 : (computeElapsedMs(start, end) ?? 0);
  }
  const lastRunId = section.runs.at(-1)?.runId ?? null;
  const stopped =
    (latestRun?.runId === lastRunId && latestRun?.status === "interrupted") ||
    section.entries.some(
      (entry) =>
        entry.kind === "event" &&
        entry.projectedItem.item.runId === lastRunId &&
        entry.projectedItem.item.type === "run_interrupt_result",
    );
  const duration = formatWholeSecondsDuration(workedMs, resolve);
  return joinFoldLabel(
    stopped
      ? resolve(msg`You stopped after ${{ duration }}`)
      : resolve(msg`Worked for ${{ duration }}`),
    updates,
    countSubagents(section.entries),
    resolve,
  );
}

function attachTrailingToolGroupsToAssistant(
  rows: ReadonlyArray<MessagesTimelineRow>,
): ReadonlyArray<MessagesTimelineRow> {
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

  if (metaRowsAfterIndex.size === 0) return rows;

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
  if (childrenByRun.size === 0) return entries;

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

function workShownAsFinalAnswerOnly(
  entry: TimelineEntry,
  pendingApprovalRequestIds: ReadonlySet<RuntimeRequestId> | undefined,
): boolean {
  if (entry.kind === "event") return entry.projectedItem.item.type !== "subagent";
  if (entry.kind !== "work") return true;
  const work = entry.entry;
  const item = work.projectedItem?.item;
  return (
    (item?.type === "approval_request" &&
      pendingApprovalRequestIds?.has(item.requestId) === true) ||
    work.questionAnswer !== undefined ||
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
    if (!text) continue;
    const line = liveThoughtLine(text);
    if (line !== "") return line;
  }
  return null;
}

/** Reads entries before tool visibility filters them, so hidden newer parent work still counts. */
function runningSubagentsAtRunTail(entries: ReadonlyArray<TimelineEntry>, runId: RunId): number {
  const items: Array<OrchestrationV2ProjectedTurnItem["item"]> = [];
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
    items.push(item);
  }
  return countLiveSubagentTurnItems(items);
}

function timelineRowEntries(
  input: Pick<
    MessagesTimelineRowsInput,
    | "timelineEntries"
    | "toolCallVisibility"
    | "revealedMessageId"
    | "isWorking"
    | "latestRun"
    | "runningRunId"
    | "pendingApprovalRequestIds"
  >,
) {
  const visibility = input.toolCallVisibility ?? "showAll";
  const entries = withoutSupersededBlankReplies(input.timelineEntries);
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
        return workShownAsFinalAnswerOnly(entry, input.pendingApprovalRequestIds);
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
    | "isWorking"
    | "runlessWorkActive"
    | "runningRunId"
    | "toolCallVisibility"
    | "foldBackgroundUpdates"
    | "revealedMessageId"
  >,
  m: M,
) {
  if (input.toolCallVisibility === "zen") return new Map<string, TurnFold>();
  const timelineEntries = timelineRowEntries(input);
  const unsettledRunId = deriveUnsettledRunId(input.latestRun ?? null, input.runningRunId ?? null);
  const activeVisualResponseRunIds = deriveActiveVisualResponseRunIds({
    timelineEntries,
    unsettledRunId,
    isWorking: input.isWorking,
  });
  return deriveTurnFolds({
    timelineEntries,
    commandLaunches: commandWakeLaunchRunIds(input.timelineEntries),
    terminalAssistantMessageIds: deriveTerminalAssistantMessageIds(timelineEntries),
    latestRun: input.latestRun ?? null,
    unfoldedRunIds: activeVisualResponseRunIds,
    runlessWorkActive: input.isWorking && input.runlessWorkActive === true,
    retainedAssistantReplyEntryIds: deriveFoldRetainedAssistantEntryIds(
      input.timelineEntries,
      separateSubagentWakeRunIds(input.latestRun ?? null, activeVisualResponseRunIds),
      retainedAssistantReplyEntryIds(timelineEntries),
      input.foldBackgroundUpdates,
    ),
    foldBackgroundUpdates: input.foldBackgroundUpdates === true,
    resolve: m,
  });
}

export function deriveMessagesTimelineRows(
  input: {
    locale?: string;
    timelineEntries: ReadonlyArray<TimelineEntry>;
    pendingApprovalRequestIds?: ReadonlySet<RuntimeRequestId>;
    /** The status pill names the subagents a run waits on, so the timeline does not repeat them. */
    workingStatusDocked?: boolean;
    latestRun?: TimelineLatestRun | null;
    cutOffRun?: CutOffRun | undefined;
    runningRunId?: RunId | null;
    expandedRunIds?: ReadonlySet<RunId>;
    subagentRequests?: ReadonlyMap<ThreadId, "approval" | "user_input"> | undefined;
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
    /** Labs: a brief background update folds once a newer reply replaces it. */
    foldBackgroundUpdates?: boolean;
    revealedMessageId?: MessageId | null;
  },
  resolve: MessageResolver = mSource,
): MessagesTimelineRow[] {
  // A pending steer hasn't started a reply yet. Keep the current tools and live
  // thinking row together until the provider places the steer in the transcript.
  const unsettledRunId = deriveUnsettledRunId(input.latestRun ?? null, input.runningRunId ?? null);
  const isPendingSteer = (
    entry: TimelineEntry,
  ): entry is Extract<TimelineEntry, { kind: "message" }> =>
    entry.kind === "message" &&
    (entry.optimistic === true ||
      (entry.projectedItem?.item.status === "pending" && entry.message.runId === unsettledRunId)) &&
    timelineEntryIsSteer(entry);
  const pendingSteers = input.timelineEntries.filter(isPendingSteer);
  if (pendingSteers.length) {
    input = {
      ...input,
      timelineEntries: input.timelineEntries.filter((entry) => !isPendingSteer(entry)),
    };
  }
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
  const pendingSecrets: MessagesTimelineRow[] = [];
  const terminalAssistantMessageIds = deriveTerminalAssistantMessageIds(timelineEntries);
  const failedRunIds = failedTimelineRunIds(timelineEntries, input.latestRun ?? null);
  const retainedAssistantReplyIds = retainedAssistantReplyEntryIds(timelineEntries);
  const supersededFoldsByAnchorEntryId = deriveSupersededAttemptFolds(
    timelineEntries,
    failedRunIds,
    retainedAssistantReplyIds,
  );
  const supersededWorkItemIds = new Set(
    [...supersededFoldsByAnchorEntryId.values()].flatMap((fold) => fold.deferredWorkItemIds),
  );
  const activeVisualResponseRunIds = deriveActiveVisualResponseRunIds({
    timelineEntries: timelineEntries,
    unsettledRunId,
    isWorking: input.isWorking,
  });
  const runlessWorkActive = input.isWorking && input.runlessWorkActive === true;
  const commandLaunches = commandWakeLaunchRunIds(input.timelineEntries);
  const separateWakeRunIds = separateSubagentWakeRunIds(
    input.latestRun ?? null,
    activeVisualResponseRunIds,
  );
  const turnGroups =
    input.toolCallVisibility === "zen"
      ? null
      : groupTimelineEntriesByTurn(
          timelineEntries,
          undefined,
          separateWakeRunIds,
          commandLaunches,
          input.foldBackgroundUpdates,
        );
  const continuedReplyIds =
    turnGroups !== null && input.isWorking && unsettledRunId !== null
      ? deriveContinuedReplyIds(timelineEntries, unsettledRunId, commandLaunches)
      : new Set<string>();
  const foldsByAnchorEntryId =
    turnGroups === null
      ? new Map<string, TurnFold>()
      : deriveTurnFolds({
          timelineEntries: timelineEntries,
          turnGroups,
          terminalAssistantMessageIds,
          latestRun: input.latestRun ?? null,
          cutOffRun: input.cutOffRun,
          unfoldedRunIds: activeVisualResponseRunIds,
          runlessWorkActive,
          retainedAssistantReplyEntryIds: deriveFoldRetainedAssistantEntryIds(
            input.timelineEntries,
            separateWakeRunIds,
            retainedAssistantReplyIds,
            input.foldBackgroundUpdates,
          ),
          foldBackgroundUpdates: input.foldBackgroundUpdates === true,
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
  const timelineEntryById = new Map<string, TimelineEntry>();
  for (const entry of timelineEntries) timelineEntryById.set(entry.id, entry);
  const collapsedEntryIds = new Set(turnGroups?.completedWakeIds);
  const collapsedFoldMemberIds = new Set<string>();
  const updateFolds = deriveUpdateFolds(timelineEntries, foldsByAnchorEntryId, commandLaunches);
  const updateFoldByAnchorEntryId = new Map(
    updateFolds.map((fold) => [fold.section.entries[0]!.id, fold]),
  );
  const updateByAnchorEntryId = new Map<string, TimelineUpdate>();
  const mergedFoldAnchorIds = new Set<string>();
  const openEntryIds = new Set<string>();
  const closedUpdateEntryIds = new Set<string>();
  for (const updateFold of updateFolds) {
    const expanded = input.expandedRunIds?.has(updateFold.key) ?? false;
    for (const anchorId of updateFold.foldAnchorIds) mergedFoldAnchorIds.add(anchorId);
    if (expanded) for (const entry of updateFold.section.entries) openEntryIds.add(entry.id);
    for (const update of updateFold.section.earlier) {
      const open = expanded && input.expandedWorkGroupIds?.has(updateGroupId(update.id)) === true;
      if (expanded) updateByAnchorEntryId.set(update.id, update);
      if (open) continue;
      for (const entry of update.entries) {
        openEntryIds.delete(entry.id);
        closedUpdateEntryIds.add(entry.id);
        if (timelineEntryFoldsWithUpdate(entry)) collapsedEntryIds.add(entry.id);
        collapsedFoldMemberIds.add(entry.id);
      }
    }
  }
  const updateFoldByMergedAnchorId = new Map(
    updateFolds.flatMap((fold) => [...fold.foldAnchorIds].map((id) => [id, fold] as const)),
  );
  for (const [anchorId, fold] of foldsByAnchorEntryId) {
    const foldKey = updateFoldByMergedAnchorId.get(anchorId)?.key ?? fold.runId;
    if (input.expandedRunIds?.has(foldKey)) {
      if (!mergedFoldAnchorIds.has(anchorId)) for (const id of fold.entryIds) openEntryIds.add(id);
    } else {
      for (const entryId of fold.hiddenEntryIds) {
        collapsedEntryIds.add(entryId);
      }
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
    ? lastResponseBoundaryIndex(timelineEntries) + 1
    : timelineEntries.length;

  // The thread's last line names the subagents at work, so the transcript lists them only inside
  // an open fold. One that failed or needs the user keeps its row.
  const agentDisclosures = new Map<string, AgentDisclosure>();
  const agentBatches = new Map<RunId | null, string[]>();
  // A finished subagent's notice goes with the turn's other work. With no fold to open it from,
  // it stays.
  const reachableEntryIds = new Set(
    updateFolds.flatMap(({ section }) => section.entries.map((entry) => entry.id)),
  );
  for (const fold of foldsByAnchorEntryId.values()) {
    for (const id of fold.entryIds) reachableEntryIds.add(id);
  }
  const liveSectionIndex = input.isWorking
    ? timelineEntries.findLastIndex(
        (entry) => entry.kind === "message" && entry.message.role === "user",
      )
    : timelineEntries.length;
  for (const [index, entry] of timelineEntries.entries()) {
    if (entry.kind === "work") {
      const item = entry.entry.projectedItem?.item;
      if (
        item?.type === "notification" &&
        (item.source.kind === "delegated_task" || item.source.kind === "subagent") &&
        (item.outcome === "completed" || item.outcome === "cancelled") &&
        !openEntryIds.has(entry.id) &&
        (reachableEntryIds.has(entry.id) || index > liveSectionIndex)
      ) {
        collapsedEntryIds.add(entry.id);
      }
      continue;
    }
    if (entry.kind !== "event" || entry.projectedItem.item.type !== "subagent") continue;
    const item = entry.projectedItem.item;
    if (
      item.status === "waiting" ||
      (item.childThreadId && input.subagentRequests?.has(item.childThreadId))
    ) {
      collapsedEntryIds.delete(entry.id);
      collapsedSupersededEntryIds.delete(entry.id);
    } else if (item.status === "failed" && !closedUpdateEntryIds.has(entry.id)) {
      collapsedEntryIds.delete(entry.id);
      collapsedSupersededEntryIds.delete(entry.id);
    } else if (!openEntryIds.has(entry.id)) {
      collapsedEntryIds.add(entry.id);
    } else if (!collapsedEntryIds.has(entry.id) && !collapsedSupersededEntryIds.has(entry.id)) {
      const batch = agentBatches.get(item.runId);
      if (batch) batch.push(entry.id);
      else agentBatches.set(item.runId, [entry.id]);
    }
  }
  for (const [runId, ids] of agentBatches) {
    const count = ids.length - INLINE_AGENT_LIMIT;
    if (count <= 0) continue;
    const groupId = `agents:${runId}`;
    const expanded = input.expandedWorkGroupIds?.has(groupId) ?? false;
    if (!expanded) for (const id of ids.slice(INLINE_AGENT_LIMIT)) collapsedEntryIds.add(id);
    agentDisclosures.set(expanded ? ids.at(-1)! : ids[INLINE_AGENT_LIMIT - 1]!, {
      groupId,
      count,
      expanded,
    });
  }

  const isHiddenDeferredTurnAnchor = (entry: WorkLogEntry) =>
    input.toolCallVisibility !== undefined &&
    input.toolCallVisibility !== "showAll" &&
    input.toolCallVisibility !== "zen" &&
    workEntryHiddenByToolCallVisibility(entry, input.toolCallVisibility);

  const isStandaloneNotification = (entry: WorkLogEntry) =>
    entry.itemType === "notification" &&
    !(
      input.isWorking &&
      runIdIsActiveResponse(entry.runId) &&
      isCommandCompletion(entry.structuredPayload)
    );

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
        isStandaloneNotification(entry.entry) ||
        entry.entry.itemType === "todo_list" ||
        entry.entry.questionAnswer !== undefined ||
        isPendingApproval(entry.entry) ||
        !runIdIsActiveResponse(entry.entry.runId) ||
        entry.entry.sourceActivityKind === "context-compaction" ||
        collapsedEntryIds.has(entry.id) ||
        collapsedSupersededEntryIds.has(entry.id) ||
        foldsByAnchorEntryId.has(entry.id) ||
        updateByAnchorEntryId.has(entry.id) ||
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
  const latestVisibleToolEntry = visibleActiveToolEntries.findLast(
    (entry) => entry.entry.itemType !== "notification",
  );
  const latestRunningToolEntry = latestRunningWork(visibleActiveToolEntries, ({ entry }) =>
    workEntryIsActiveTurnActivity(entry) ? entry : null,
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
  const liveGroupSummary = (entries: ReadonlyArray<WorkLogEntry>) =>
    entries.every((entry) => entry.itemType === "reasoning")
      ? null
      : summarizeToolGroup(
          entries,
          resolve,
          input.locale,
          entries.some((entry) => entry.itemType !== "reasoning" && workEntryIsInActiveRun(entry)),
        ).summary;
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
            summary: liveGroupSummary(visibleActiveToolEntries.map((entry) => entry.entry)),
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
  const stoppedByRunId = new Map<RunId, OrchestrationV2ThreadReference>();
  const compactionRuns = new Map<RunId, OrchestrationV2IdleCompaction | undefined>();
  const compactedRunIds = new Set<RunId>();
  const pendingResumeCompactionAgeByRunId = new Map<RunId, string>();
  const resumeCompactionAgeByEntryId = new Map<string, string>();
  for (const entry of timelineEntries) {
    if (
      entry.kind === "message" &&
      entry.message.runId !== null &&
      isCompactionCommandMessage(entry.message)
    ) {
      compactionRuns.set(entry.message.runId, idleCompactionOf(entry.message));
    } else if (entry.kind === "event") {
      const { item } = entry.projectedItem;
      if (item.type === "run_interrupt_request" && item.runId !== null && item.stoppedBy) {
        stoppedByRunId.set(item.runId, item.stoppedBy);
      }
    } else if (entry.kind === "work" && entry.entry.runId) {
      if (timelineEntryIsCompaction(entry)) {
        compactedRunIds.add(entry.entry.runId);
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
        input.activeTurnStartedAt ??
        null,
      ...(activeCompactionRunId !== null ? { compacting: true as const } : {}),
    });
  };
  let hasActivityRow = false;
  let lastCompactionRunId: RunId | null = null;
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
        workEntryIsInActiveRun,
      ),
    );
  };

  for (let index = 0; index < timelineEntries.length; index += 1) {
    const timelineEntry = timelineEntries[index];
    if (!timelineEntry) {
      continue;
    }

    if (input.isWorking && index === activeTurnHeaderIndex) {
      appendWorkingRow();
    }

    if (timelineEntry.id === activeWorkPlacementEntryId) {
      appendActiveWorkRows();
    }

    const updateFold = updateFoldByAnchorEntryId.get(timelineEntry.id);
    if (updateFold) {
      const expanded = input.expandedRunIds?.has(updateFold.key) ?? false;
      const { section } = updateFold;
      const deferredWorkItemIds = section.entries.flatMap((entry) =>
        entry.kind === "work" &&
        entry.entry.projectedItem?.item.deferredWork &&
        !supersededWorkItemIds.has(String(entry.entry.projectedItem.sourceItemId))
          ? [String(entry.entry.projectedItem.sourceItemId)]
          : [],
      );
      const lastHidden = section.entries.findLast((entry) => collapsedEntryIds.has(entry.id));
      nextRows.push({
        kind: "turn-fold",
        id: `turn-fold:${updateFold.key}`,
        ...(deferredWorkItemIds.length > 0 ? { deferredWorkItemIds } : {}),
        ...(section.earlier.length > 0 ? { hasUpdates: true as const } : {}),
        createdAt: section.prompt?.createdAt ?? timelineEntry.createdAt,
        historyEndOrdinal: timelineEntryHistoryOrdinal(
          expanded ? timelineEntry : (lastHidden ?? timelineEntry),
        ),
        runId: updateFold.key,
        label: updateFoldLabel(section, {
          isWorking: input.isWorking,
          latestRun: input.latestRun ?? null,
          resolve,
        }),
        expanded,
      });
    }
    const update = updateByAnchorEntryId.get(timelineEntry.id);
    if (update) {
      const groupId = updateGroupId(update.id);
      const expanded = input.expandedWorkGroupIds?.has(groupId) ?? false;
      nextRows.push({
        kind: "update-line",
        id: `update-line:${update.id}`,
        historyEndOrdinal: timelineEntryHistoryOrdinal(
          expanded ? timelineEntry : update.entries.at(-1),
        ),
        createdAt: update.reply.message.updatedAt,
        groupId,
        headline: updateHeadline(update.reply.message.text),
        expanded,
      });
    }

    const turnFold = mergedFoldAnchorIds.has(timelineEntry.id)
      ? undefined
      : foldsByAnchorEntryId.get(timelineEntry.id);
    if (turnFold) {
      const expanded = input.expandedRunIds?.has(turnFold.runId) ?? false;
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
        label: joinFoldLabel(
          turnFold.label,
          0,
          countSubagents([...turnFold.entryIds].map((id) => timelineEntryById.get(id))),
          resolve,
        ),
        expanded,
      });
    }

    // A stopped compaction's own divider already says it stopped.
    if (
      timelineEntry.kind === "event" &&
      (timelineEntry.projectedItem.item.type === "run_interrupt_request" ||
        (timelineEntry.projectedItem.item.type === "run_interrupt_result" &&
          timelineEntry.projectedItem.item.runId !== null &&
          compactionRuns.has(timelineEntry.projectedItem.item.runId) &&
          compactedRunIds.has(timelineEntry.projectedItem.item.runId)))
    ) {
      continue;
    }

    if (collapsedEntryIds.has(timelineEntry.id)) {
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
      const compacted =
        !(active && reason) &&
        compaction?.type === "compaction" &&
        compaction.status !== "failed" &&
        compaction.status !== "cancelled" &&
        compaction.status !== "interrupted" &&
        !isOrchestrationV2WorkActive(compaction.status);
      const compactionRow: MessagesTimelineRow = {
        kind: "context-compaction",
        id: timelineEntry.id,
        historyEndOrdinal: timelineEntryHistoryOrdinal(timelineEntry),
        ...(title ? { title } : {}),
        ...(compacted ? { compacted: true } : {}),
        ...(failed ? { failed: true } : {}),
        ...(failure ? { failure } : {}),
        createdAt: timelineEntry.createdAt,
        label:
          active && reason ? resolve(IDLE_COMPACTING_LABELS[reason]) : timelineEntry.entry.label,
        tokenCounts:
          compaction?.type === "compaction"
            ? contextCompactionTokenCounts(compaction, input.locale)
            : null,
        active,
      };
      const previousRow = nextRows.at(-1);
      if (
        previousRow?.kind === "context-compaction" &&
        !previousRow.failed &&
        lastCompactionRunId === (compactionRunId ?? null)
      ) {
        nextRows[nextRows.length - 1] = compactionRow;
      } else {
        nextRows.push(compactionRow);
      }
      lastCompactionRunId = compactionRunId ?? null;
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
        isStandaloneNotification(timelineEntry.entry) ||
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
        while (cursor < timelineEntries.length && cursor !== activeTurnHeaderIndex) {
          const nextEntry = timelineEntries[cursor];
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
            isStandaloneNotification(nextEntry.entry) ||
            nextEntry.entry.itemType === "todo_list" ||
            nextEntry.entry.questionAnswer !== undefined ||
            isPendingApproval(nextEntry.entry) ||
            activeWorkEntryIds.has(nextEntry.id) ||
            collapsedEntryIds.has(nextEntry.id) ||
            collapsedSupersededEntryIds.has(nextEntry.id) ||
            foldsByAnchorEntryId.has(nextEntry.id) ||
            updateByAnchorEntryId.has(nextEntry.id) ||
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
        const latestActiveToolEntry = latestRunningWork(visibleGroupedEntries, (entry) =>
          workEntryIsInActiveRun(entry) ? entry : null,
        );
        if (latestActiveToolEntry !== undefined) {
          const groupId = workGroupId(timelineEntry.id);
          const expanded = input.expandedWorkGroupIds?.has(groupId) ?? false;
          nextRows.push({
            kind: "work-live",
            id: `work-live:${timelineEntry.id}`,
            createdAt: timelineEntry.createdAt,
            entry: latestActiveToolEntry,
            groupedEntries: visibleGroupedEntries,
            groupId,
            expanded,
            active: true,
            summary: liveGroupSummary(visibleGroupedEntries),
          });
          hasActivityRow = true;
          if (expanded) {
            nextRows.push(
              expandedWorkGroupRow(groupId, timelineEntry.createdAt, visibleGroupedEntries),
            );
          }
        } else if (
          visibleGroupedEntries.length === 1 &&
          (workLogEntryIsToolLike(visibleGroupedEntries[0]!) ||
            visibleGroupedEntries[0]!.itemType === "notification")
        ) {
          const singleEntry = visibleGroupedEntries[0]!;
          const displayLabel =
            toolGroupAction(singleEntry) === "edit" && !workEntryFileAction(singleEntry)
              ? summarizeToolGroup(visibleGroupedEntries, resolve, input.locale).summary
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
                : summarizeToolGroup(visibleGroupedEntries, resolve, input.locale).summary,
            summaryKind,
            pattern: traceGroupPattern(visibleGroupedEntries),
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
            workEntryIsInActiveRun,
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

    if (timelineEntry.kind === "home-widget") {
      nextRows.push({
        kind: "home-widget",
        id: timelineEntry.id,
        historyEndOrdinal: timelineEntry.historyOrdinal,
        createdAt: timelineEntry.createdAt,
        widgetId: timelineEntry.widgetId,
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
          timelineEntry.projectedItem.item.providerTurnId
      ) {
        nextRows[nextRows.length - 1] = {
          ...previous,
          agentDisclosure: agentDisclosures.get(timelineEntry.id),
          subagents: [
            ...(previous.subagents ?? [previous.projectedItem]),
            timelineEntry.projectedItem,
          ],
        };
        continue;
      }
      const { item, visibility } = timelineEntry.projectedItem;
      const rows =
        visibility === "local" && item.type === "secret_request" && item.secretStatus === "pending"
          ? pendingSecrets
          : nextRows;
      rows.push({
        kind: "event",
        id: timelineEntry.id,
        createdAt: timelineEntry.createdAt,
        projectedItem: timelineEntry.projectedItem,
        agentDisclosure: agentDisclosures.get(timelineEntry.id),
        ...(item.type === "run_interrupt_result" && item.runId !== null
          ? { stoppedBy: stoppedByRunId.get(item.runId) }
          : {}),
      });
      continue;
    }

    const compactionRunId = timelineEntry.message.runId;
    const compactionRun =
      compactionRunId !== null && isCompactionCommandMessage(timelineEntry.message);
    if (compactionRun) {
      if (!compactedRunIds.has(compactionRunId) && compactionRunId !== activeCompactionRunId) {
        const pending = compactionRunId === runningCompactionRunId;
        const reason = compactionRuns.get(compactionRunId);
        nextRows.push({
          kind: "context-compaction",
          id: `compaction:${compactionRunId}`,
          historyEndOrdinal: timelineEntryHistoryOrdinal(timelineEntry),
          createdAt: timelineEntry.createdAt,
          label: pending
            ? reason
              ? resolve(IDLE_COMPACTING_LABELS[reason])
              : resolve(msg("Compacting context"))
            : resolve(msg("Context compaction")),
          tokenCounts: null,
          active: pending,
        });
        lastCompactionRunId = compactionRunId;
      }
      continue;
    }

    const assistantResponseStillInProgress =
      timelineEntry.message.role === "assistant" &&
      runIdIsActiveResponse(timelineEntry.message.runId);

    const showAssistantMeta =
      timelineEntry.message.role === "assistant" &&
      terminalAssistantMessageIds.has(timelineEntry.message.id) &&
      !continuedReplyIds.has(timelineEntry.message.id) &&
      !assistantResponseStillInProgress;

    nextRows.push({
      kind: "message",
      id: timelineEntry.id,
      createdAt: timelineEntry.createdAt,
      message: timelineEntry.message,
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

  const setupHandedOff =
    input.worktreeSetup !== null &&
    input.worktreeSetup !== undefined &&
    worktreeSetupAgentStarted(input.worktreeSetup) &&
    input.latestRun?.startedAt != null;
  const setupOwnsWorkingSlot =
    !setupHandedOff &&
    (input.worktreeSetup?.phase === "running" || input.worktreeSetup?.phase === "done");
  // A working row carries running background setup as a chip, so the card shows only without one.
  const workingRowCarriesSetup =
    nextRows.some((row) => row.kind === "working") ||
    (input.isWorking && !workingRowSuppressed && activeTurnHeaderIndex === timelineEntries.length);
  if (
    input.worktreeSetup &&
    (!setupHandedOff || input.worktreeSetup.phase !== "running" || !workingRowCarriesSetup)
  ) {
    const setupRow = {
      kind: "worktree-setup",
      id: WORKTREE_SETUP_ROW_ID,
      createdAt: input.worktreeSetup.startedAt,
      snapshot: input.worktreeSetup,
      embedded: setupHandedOff,
    } as const;
    const userRows = nextRows.flatMap((row, index) =>
      row.kind === "message" && row.message.role === "user"
        ? [{ index, sentAt: row.createdAt }]
        : [],
    );
    const firstUserRowIndex = userRows[0]?.index ?? -1;
    const workingRowIndex = setupOwnsWorkingSlot
      ? nextRows.findIndex((row) => row.kind === "working")
      : -1;
    // A background setup that settles after a follow-up belongs at the end of that turn.
    const lateTurn = setupHandedOff
      ? worktreeSetupSettledTurn(
          input.worktreeSetup,
          userRows.map((row) => row.sentAt),
        )
      : -1;
    if (lateTurn > 0) {
      nextRows.splice(userRows[lateTurn + 1]?.index ?? nextRows.length, 0, setupRow);
    } else if (workingRowIndex >= 0) {
      nextRows.splice(workingRowIndex + 1, 0, setupRow);
    } else {
      const insertAt = firstUserRowIndex >= 0 ? firstUserRowIndex + 1 : nextRows.length;
      nextRows.splice(
        insertAt,
        0,
        ...(setupOwnsWorkingSlot
          ? [
              {
                kind: "working",
                id: "working-indicator-row",
                createdAt: input.worktreeSetup.startedAt,
              } as const,
              setupRow,
            ]
          : [setupRow]),
      );
    }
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
        createdAt: input.activeTurnStartedAt ?? null,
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
          workEntryIsInActiveRun,
        ),
      );
    } else {
      const waitingOn =
        unsettledRunId === null
          ? 0
          : runningSubagentsAtRunTail(
              withoutSubagentDelegationRows(input.timelineEntries),
              unsettledRunId,
            );
      // The thread's last line already names the subagents it waits on.
      if (waitingOn === 0 || input.workingStatusDocked !== true) {
        nextRows.push({
          kind: "thinking",
          id: LIVE_ACTIVITY_ROW_ID,
          createdAt: input.activeTurnStartedAt ?? null,
          ...(waitingOn > 0 ? { label: waitingOnSubagentsLabel(waitingOn, resolve) } : {}),
        });
      }
    }
  }

  nextRows.push(...pendingSecrets);
  for (const steer of pendingSteers) {
    nextRows.push({
      ...steer,
      showAssistantMeta: false,
      showAssistantCopyButton: false,
      assistantCopyStreaming: false,
      revertTurnCount: revertTurnCountByUserMessageId.get(steer.message.id),
    });
  }
  const setupShowsInWorkingRow = setupHandedOff && input.worktreeSetup?.phase === "running";
  const result = attachTrailingToolGroupsToAssistant(
    attachCreatedThreadSummaries(
      setupShowsInWorkingRow ? nextRows : joinWorkingRowWithUpdates(nextRows),
      timelineEntries,
      collapsedFoldMemberIds,
    ),
  );
  return result.map((row, index) => {
    if (timelineRowIsWorkLog(row) && timelineRowIsWorkLog(result[index + 1])) {
      return { ...row, continuesWorkLog: true };
    }
    if (
      row.kind === "context-compaction" ||
      (row.kind === "event" && row.projectedItem.item.type === "handoff")
    ) {
      return rowSeparatesMessages(result[index - 1], result[index + 1])
        ? { ...row, showDivider: true as const }
        : row;
    }
    if (!timelineRowIsOwnUserMessage(row)) return row;
    const previous = result[index - 1];
    const groupedWithNext = timelineRowIsOwnUserMessage(result[index + 1]);
    const groupedWithPrevious = timelineRowIsOwnUserMessage(previous);
    const continuesSteer =
      groupedWithPrevious && messageIsSteer(row.message) && messageIsSteer(previous.message);
    if (!groupedWithNext && !groupedWithPrevious) return row;
    return { ...row, groupedWithNext, groupedWithPrevious, continuesSteer };
  });
}

function joinWorkingRowWithUpdates(rows: MessagesTimelineRow[]): MessagesTimelineRow[] {
  const index = rows.findIndex((row) => row.kind === "working");
  const working = rows[index];
  const fold = rows[index + 1];
  if (
    working?.kind !== "working" ||
    working.compacting ||
    working.createdAt === null ||
    fold?.kind !== "turn-fold" ||
    !fold.hasUpdates
  ) {
    return rows;
  }
  return rows.toSpliced(index, 2, { ...fold, workingSince: working.createdAt });
}

/** Context rows draw a rule only between a prompt and a reply, or between two replies. */
function rowSeparatesMessages(
  before: MessagesTimelineRow | undefined,
  after: MessagesTimelineRow | undefined,
): boolean {
  return (
    before?.kind === "message" &&
    after?.kind === "message" &&
    before.message.role !== "system" &&
    after.message.role !== "system" &&
    (before.message.role === "user" ||
      after.message.role === "user" ||
      before.message.runId !== after.message.runId)
  );
}

function timelineRowIsOwnUserMessage(
  row: MessagesTimelineRow | undefined,
): row is Extract<MessagesTimelineRow, { kind: "message" }> {
  return (
    row?.kind === "message" &&
    row.message.role === "user" &&
    resolveUserMessagePresentation(row.message).attribution === null
  );
}

function messageIsSteer(message: ChatMessage): boolean {
  return message.inputIntent === "steer" || message.inputIntent === "promoted_queued_to_steer";
}

function timelineRowIsWorkLog(row: MessagesTimelineRow | undefined): boolean {
  return (
    row !== undefined &&
    (row.kind === "work" ||
      row.kind === "work-toggle" ||
      row.kind === "work-live" ||
      row.kind === "thinking" ||
      (row.kind === "event" &&
        (row.projectedItem.item.type === "run_interrupt_result" ||
          row.projectedItem.item.type === "subagent")))
  );
}

function attachCreatedThreadSummaries(
  rows: MessagesTimelineRow[],
  timelineEntries: ReadonlyArray<TimelineEntry>,
  collapsedFoldMemberIds: ReadonlySet<string>,
): MessagesTimelineRow[] {
  const createdByRun = new Map<RunId, Array<Extract<MessagesTimelineRow, { kind: "event" }>>>();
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
  if (createdByRun.size === 0) return rows;

  const terminalIndexes = new Map<RunId, number>();
  for (const [index, row] of rows.entries()) {
    if (row.kind === "message" && row.showAssistantMeta && row.message.runId) {
      terminalIndexes.set(row.message.runId, index);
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

interface MessagesTimelineRowsProjection {
  readonly input: MessagesTimelineRowsInput;
  readonly rows: MessagesTimelineRow[];
}

/**
 * Runless (imported V1) turns and work after a steer fold under synthetic
 * keys, so the entry's own run id is not enough to open them.
 */
export function timelineTurnFoldRunIdsByEntryId(
  input: Pick<
    MessagesTimelineRowsInput,
    | "timelineEntries"
    | "latestRun"
    | "isWorking"
    | "runlessWorkActive"
    | "runningRunId"
    | "toolCallVisibility"
    | "foldBackgroundUpdates"
    | "revealedMessageId"
  >,
  m: M,
): ReadonlyMap<string, RunId> {
  const byEntryId = new Map<string, RunId>();
  const folds = deriveTimelineTurnFolds(input, m);
  for (const fold of folds.values()) {
    for (const entryId of fold.hiddenEntryIds) byEntryId.set(entryId, fold.runId);
  }
  for (const { section, key } of deriveUpdateFolds(
    timelineRowEntries(input),
    folds,
    commandWakeLaunchRunIds(input.timelineEntries),
  )) {
    for (const entry of section.entries) {
      if (byEntryId.has(entry.id)) byEntryId.set(entry.id, key);
    }
    for (const entry of section.earlier.flatMap((update) => update.entries)) {
      if (timelineEntryFoldsWithUpdate(entry)) byEntryId.set(entry.id, key);
    }
  }
  return byEntryId;
}

/** The earlier update an entry is folded into, as the group that opens it. */
export function timelineUpdateGroupIdForEntry(
  input: Parameters<typeof timelineRowEntries>[0],
  entryId: string,
): string | null {
  for (const section of deriveUpdateSections(
    timelineRowEntries(input),
    commandWakeLaunchRunIds(input.timelineEntries),
  )) {
    const update = section.earlier.find(({ entries }) =>
      entries.some((entry) => entry.id === entryId),
    );
    if (update) return updateGroupId(update.id);
  }
  return null;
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

function followsEarlierReply(entries: ReadonlyArray<TimelineEntry>, index: number): boolean {
  for (let before = index - 1; before >= 0; before -= 1) {
    const entry = entries[before]!;
    if (entry.kind === "message" && entry.message.role === "user") return false;
    if (entry.kind === "message" && entry.message.role === "assistant") return true;
  }
  return false;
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
    // A reply that starts to say something takes the place of the one before it.
    if (
      (Boolean(previousEntry.message.text.trim()) !== Boolean(entry.message.text.trim()) ||
        isSubstantiveReply(previousEntry.message) !== isSubstantiveReply(entry.message)) &&
      followsEarlierReply(timelineEntries, index)
    ) {
      return null;
    }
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
  resolve: MessageResolver = mSource,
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
  const sameOrder =
    rows.length === previous.byId.size &&
    rows.every((row, index) => row.id === previous.result[index]?.id);
  const rebuiltIndex = sameOrder ? null : new Map<string, number>();
  let anyChanged = !sameOrder;
  const result = rows.map((row, index) => {
    rebuiltIndex?.set(row.id, index);
    const oldIndex = sameOrder ? index : previous.byId.get(row.id);
    const prior = oldIndex === undefined ? undefined : previous.result[oldIndex];
    const stable = prior && (prior === row || isRowUnchanged(prior, row)) ? prior : row;
    anyChanged ||= previous.result[index] !== stable;
    return stable;
  });
  return anyChanged ? { byId: rebuiltIndex ?? previous.byId, result } : previous;
}

// Reused entries keep their references; only redecoded or rebuilt entries need deep equality.
function sameWorkEntries(a: ReadonlyArray<WorkLogEntry>, b: ReadonlyArray<WorkLogEntry>): boolean {
  if (a.length === b.length && a.every((entry, index) => entry === b[index])) return true;
  return Equal.equals(a, b);
}

function isRowUnchanged(a: MessagesTimelineRow, b: MessagesTimelineRow): boolean {
  if (a.kind !== b.kind || a.id !== b.id || a.continuesWorkLog !== b.continuesWorkLog) return false;

  switch (a.kind) {
    case "working":
      return (
        a.createdAt === (b as typeof a).createdAt && a.compacting === (b as typeof a).compacting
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
    case "worktree-setup": {
      const bw = b as typeof a;
      return a.snapshot === bw.snapshot && a.embedded === bw.embedded;
    }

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

    case "attempt-fold":
    case "turn-fold": {
      const bf = b as typeof a;
      const anchors = a.deferredWorkItemIds ?? [];
      const nextAnchors = bf.deferredWorkItemIds ?? [];
      return (
        a.createdAt === bf.createdAt &&
        a.label === bf.label &&
        a.expanded === bf.expanded &&
        (a.kind !== "turn-fold" ||
          (bf.kind === "turn-fold" &&
            a.hasUpdates === bf.hasUpdates &&
            a.workingSince === bf.workingSince)) &&
        anchors.length === nextAnchors.length &&
        anchors.every((id, index) => id === nextAnchors[index])
      );
    }

    case "update-line": {
      const bu = b as typeof a;
      return (
        a.createdAt === bu.createdAt && a.headline === bu.headline && a.expanded === bu.expanded
      );
    }

    case "context-compaction": {
      const bc = b as typeof a;
      return (
        a.createdAt === bc.createdAt &&
        a.label === bc.label &&
        a.active === bc.active &&
        a.title === bc.title &&
        a.showDivider === bc.showDivider &&
        a.failed === bc.failed &&
        a.failure === bc.failure
      );
    }

    case "proposed-plan":
      return a.proposedPlan === (b as typeof a).proposedPlan;

    case "viewed-images": {
      const bv = b as typeof a;
      return (
        a.createdAt === bv.createdAt &&
        a.images.length === bv.images.length &&
        a.generating.join() === bv.generating.join() &&
        a.images.every(
          (image, index) =>
            image.path === bv.images[index]?.path &&
            image.pending === bv.images[index]?.pending &&
            image.dimensions === bv.images[index]?.dimensions,
        )
      );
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

    case "home-widget": {
      const bw = b as typeof a;
      return a.createdAt === bw.createdAt && a.widgetId === bw.widgetId;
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
        a.stoppedBy === (b as typeof a).stoppedBy &&
        a.showDivider === (b as typeof a).showDivider &&
        shallow(a.agentDisclosure, (b as typeof a).agentDisclosure) &&
        Equal.equals(a.subagents, (b as typeof a).subagents)
      );

    case "work": {
      const bw = b as typeof a;
      return (
        a.isExpandedToolGroup === bw.isExpandedToolGroup &&
        a.displayLabel === bw.displayLabel &&
        sameWorkEntries(a.groupedEntries, bw.groupedEntries)
      );
    }

    case "work-live": {
      const bw = b as typeof a;
      return (
        a.createdAt === bw.createdAt &&
        a.groupId === bw.groupId &&
        a.expanded === bw.expanded &&
        a.active === bw.active &&
        a.summary === bw.summary &&
        Equal.equals(a.entry, bw.entry) &&
        sameWorkEntries(a.groupedEntries, bw.groupedEntries)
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
        a.pattern === bw.pattern &&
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
        a.showAssistantMeta === bm.showAssistantMeta &&
        a.assistantMetaBelow === bm.assistantMetaBelow &&
        a.suppressEmptyResponse === bm.suppressEmptyResponse &&
        a.showAssistantCopyButton === bm.showAssistantCopyButton &&
        a.assistantCopyStreaming === bm.assistantCopyStreaming &&
        a.revertTurnCount === bm.revertTurnCount &&
        a.groupedWithNext === bm.groupedWithNext &&
        a.groupedWithPrevious === bm.groupedWithPrevious &&
        a.continuesSteer === bm.continuesSteer
      );
    }
  }
}

export function handoffRunsSignature(runs: ReadonlyArray<HandoffTimelineRun>): string {
  return runs
    .map(
      (run) =>
        `${run.id}\0${run.providerInstanceId}\0${run.ordinal}\0${run.modelSelection.instanceId}\0${run.modelSelection.model}`,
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
