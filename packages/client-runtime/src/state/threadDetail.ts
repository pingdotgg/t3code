import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ThreadProjection,
  ScopedThreadRef,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { runAtomCommand } from "./runtime.ts";
import type { createThreadEnvironmentAtoms } from "./threadCommands.ts";
import { sameData, sameDataIgnoring } from "./sameData.ts";

import { resolveHandoffSource } from "../handoff.ts";
import { isBareCompactCommand } from "./composerDispatch.ts";
import {
  canForkFromRun,
  canForkProjectedAssistantItem,
  deriveThreadQueueWorkflowState,
  getUserQueuedThreadRuns,
  resolveActiveThreadRun,
  runStopRequested,
  threadSteersDuringCompaction,
  threadSupportsProviderHandoff,
  type ThreadQueueWorkflowState,
} from "./threadWorkflows.ts";
import { deriveThreadTurnSubagents, type ThreadTurnSubagents } from "./threadSubagents.ts";
import {
  deriveLatestThreadRun,
  deriveProviderExtensionStatuses,
  deriveProviderSubagentStatus,
  deriveResumableRunId,
  deriveRunCompaction,
  deriveRunlessWorkStartedAt,
  deriveThreadActivity,
  deriveThreadRuntime,
  deriveThreadStructureRuntime,
  deriveUsageLimitNoticeRows,
  presentRunStop,
  withoutUsageLimitNoticeRows,
  type RunStopPresentation,
  type UsageLimitNoticeRows,
} from "./threadExecution.ts";
import {
  deriveThreadCheckpointSummaries,
  type ThreadCheckpointSummary,
} from "./threadCheckpoints.ts";
import {
  presentThreadShell,
  threadRuntimeIsActive,
  type EnvironmentThread,
  type EnvironmentThreadShell,
  type EnvironmentThreadStructure,
  type ThreadStructure,
  type ThreadStructureThread,
  type ThreadStructureTurnItem,
  type ThreadStructureVisibleTurnItem,
} from "./models.ts";
import { sameQuietThread } from "./threadShell.ts";
import { workspacePreparationRetryRunIds } from "./turnItemPresentation.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE, type EnvironmentThreadState } from "./threadState.ts";
import {
  createQuestionHistoryProjector,
  derivePendingThreadRequests,
  type PendingThreadRequests,
} from "./threadRequests.ts";
import { arrayElementsEqual, parseThreadKey, threadKey } from "./entities.ts";
import {
  getProjectionArrayReplacementIndex,
  replaceProjectionArrayItem,
} from "./orchestrationV2Projection.ts";

const NO_FORK = Atom.make(null);
const EMPTY_VISIBLE_TURN_ITEMS: OrchestrationV2ThreadProjection["visibleTurnItems"] = Object.freeze(
  [],
);
const EMPTY_THREAD_STRUCTURE_TURN_ITEMS: ReadonlyArray<ThreadStructureVisibleTurnItem> =
  Object.freeze([]);
const EMPTY_CHECKPOINT_SUMMARIES: ReadonlyArray<ThreadCheckpointSummary> = Object.freeze([]);

/**
 * Changes when the agent may have changed the workspace, so file views and host images refresh.
 * File tools are explicit; commands, MCP or dynamic tools and subagents are included because
 * they can mutate the workspace without reporting the paths they touched. Tools still running
 * before the latest settled one are counted, so a background tool that finishes late changes it.
 */
export function deriveWorkspaceMutationId(
  visibleTurnItems: ReadonlyArray<ThreadStructureVisibleTurnItem>,
  latestCheckpointCompletedAt: string | null,
) {
  let itemId: string | null = null;
  let unsettledBefore = 0;
  for (let index = visibleTurnItems.length - 1; index >= 0; index -= 1) {
    const item = visibleTurnItems[index]?.item;
    if (!item) continue;
    if (
      item.type !== "command_execution" &&
      item.type !== "file_change" &&
      item.type !== "dynamic_tool" &&
      item.type !== "subagent"
    ) {
      continue;
    }
    if (item.status === "pending" || item.status === "running" || item.status === "waiting") {
      if (itemId !== null) unsettledBefore += 1;
      continue;
    }
    itemId ??= item.id;
  }
  if (itemId === null && latestCheckpointCompletedAt === null) return null;
  return JSON.stringify(
    unsettledBefore === 0
      ? [itemId, latestCheckpointCompletedAt]
      : [itemId, latestCheckpointCompletedAt, unsettledBefore],
  );
}

type TurnItem = OrchestrationV2ThreadProjection["turnItems"][number];
type VisibleTurnItem = OrchestrationV2ThreadProjection["visibleTurnItems"][number];
type AppThread = OrchestrationV2ThreadProjection["thread"];

// Items are stripped once each: unchanged items keep their identity across
// structure changes, which the incremental timeline relies on.
const structureTurnItems = new WeakMap<TurnItem, ThreadStructureTurnItem>();
const structureVisibleTurnItems = new WeakMap<VisibleTurnItem, ThreadStructureVisibleTurnItem>();

function isNonWorkflowMessageReplacement(
  previous: ReadonlyArray<OrchestrationV2ConversationMessage>,
  next: ReadonlyArray<OrchestrationV2ConversationMessage>,
  workflow: ThreadQueueWorkflowState | null,
): boolean {
  const replacedIndex = getProjectionArrayReplacementIndex(previous, next);
  if (replacedIndex === undefined) return false;
  const before = previous[replacedIndex]!;
  const after = next[replacedIndex]!;
  if (
    before.id !== after.id ||
    (before.delegatedCompletion !== undefined) !== (after.delegatedCompletion !== undefined) ||
    (before.notification !== undefined) !== (after.notification !== undefined)
  ) {
    return false;
  }
  if (workflow === null) return true;
  if (workflow.activeRun?.userMessageId === after.id) return false;
  for (const queued of workflow.queuedRuns) {
    if (queued.messageId === after.id) return false;
  }
  return true;
}

function isPendingRequestItem(item: TurnItem, pendingIds: ReadonlySet<string>): boolean {
  return (
    (item.type === "approval_request" || item.type === "user_input_request") &&
    pendingIds.has(item.requestId)
  );
}

// Queued text, attachments and attribution all come from the message, so its identity covers them.
function queueWorkflowStatesEqual(
  left: ThreadQueueWorkflowState,
  right: ThreadQueueWorkflowState,
): boolean {
  return (
    left.activeRun === right.activeRun &&
    left.isHeld === right.isHeld &&
    left.canSendNow === right.canSendNow &&
    left.canPromoteToSteer === right.canPromoteToSteer &&
    left.stopRequested === right.stopRequested &&
    left.promoteSkipsCompaction === right.promoteSkipsCompaction &&
    left.queuedRuns.length === right.queuedRuns.length &&
    left.queuedRuns.every(
      (queued, index) =>
        queued.run === right.queuedRuns[index]!.run &&
        queued.stopBlocksPromotion === right.queuedRuns[index]!.stopBlocksPromotion &&
        queued.message === right.queuedRuns[index]!.message,
    )
  );
}

function toThreadStructureTurnItem(item: TurnItem): ThreadStructureTurnItem {
  if (item.type !== "assistant_message" && item.type !== "reasoning") return item;
  let structure = structureTurnItems.get(item);
  if (structure === undefined) {
    const { text: _text, updatedAt: _updatedAt, ...rest } = item;
    structure = rest;
    structureTurnItems.set(item, structure);
  }
  return structure;
}

function toThreadStructureVisibleTurnItem(
  visibleItem: VisibleTurnItem,
): ThreadStructureVisibleTurnItem {
  const item = toThreadStructureTurnItem(visibleItem.item);
  if (item === visibleItem.item) return visibleItem;
  let structure = structureVisibleTurnItems.get(visibleItem);
  if (structure === undefined) {
    structure = { ...visibleItem, item };
    structureVisibleTurnItems.set(visibleItem, structure);
  }
  return structure;
}

/** Whether the structure kept every field of this row: true for all but streamed items. */
export function isCompleteTurnItemRow(row: ThreadStructureVisibleTurnItem): row is VisibleTurnItem {
  return row.item.type !== "assistant_message" && row.item.type !== "reasoning";
}

// The open thread is marked visited several times while a reply streams. Visit
// state is read from the shell, or from webDetailShellAtom while the thread is
// not in the shell index yet, so a mark is not structure. Showing the thread
// also records an open, which only ranks search and is read from the shell.
function toThreadStructureThread(thread: AppThread): ThreadStructureThread {
  const {
    updatedAt: _updatedAt,
    lastVisitedAt: _lastVisitedAt,
    opens: _opens,
    ...structure
  } = thread;
  return structure;
}

// `held` mirrors `previousSource`: rows held through streamed text differ only in stripped fields.
function toStructureArray<T, S>(
  source: ReadonlyArray<T>,
  previousSource: ReadonlyArray<T> | undefined,
  held: ReadonlyArray<S> | undefined,
  convert: (item: T) => S,
): ReadonlyArray<S> {
  if (previousSource === undefined || held === undefined) return source.map(convert);
  if (source === previousSource) return held;
  const index = getProjectionArrayReplacementIndex(previousSource, source);
  return index === undefined
    ? source.map(convert)
    : replaceProjectionArrayItem(held, index, convert(source[index]!));
}

function toThreadStructure(
  projection: OrchestrationV2ThreadProjection,
  previousProjection: OrchestrationV2ThreadProjection | null,
  held: ThreadStructure | undefined,
): ThreadStructure {
  const { updatedAt: _updatedAt, ...structure } = projection;
  return {
    ...structure,
    thread: toThreadStructureThread(projection.thread),
    turnItems: toStructureArray(
      projection.turnItems,
      previousProjection?.turnItems,
      held?.turnItems,
      toThreadStructureTurnItem,
    ),
    visibleTurnItems: toStructureArray(
      projection.visibleTurnItems,
      previousProjection?.visibleTurnItems,
      held?.visibleTurnItems,
      toThreadStructureVisibleTurnItem,
    ),
  };
}

const STREAMED_TEXT_IGNORED_KEYS: ReadonlySet<string> = new Set(["text", "updatedAt"]);
const THREAD_STRUCTURE_IGNORED_KEYS: ReadonlySet<string> = new Set([
  "updatedAt",
  "lastVisitedAt",
  "opens",
]);

function isBlankText(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 32 || (code >= 9 && code <= 13)) continue;
    if (code < 128 || !/\s/.test(text[index]!)) return false;
  }
  return true;
}

function sameTurnItemStructure(previous: TurnItem, next: TurnItem): boolean {
  if (previous === next) return true;
  if (
    previous.id !== next.id ||
    previous.type !== next.type ||
    (previous.type !== "assistant_message" && previous.type !== "reasoning")
  ) {
    return false;
  }
  return sameDataIgnoring(previous, next, STREAMED_TEXT_IGNORED_KEYS);
}

// A streaming reply's text also lands on its message; readers of that text read the live thread.
function sameMessageStructure(
  previous: OrchestrationV2ConversationMessage,
  next: OrchestrationV2ConversationMessage,
): boolean {
  if (previous === next) return true;
  if (!previous.streaming || !next.streaming || previous.id !== next.id) return false;
  return sameDataIgnoring(previous, next, STREAMED_TEXT_IGNORED_KEYS);
}

function sameProjectionArray<T>(
  previous: ReadonlyArray<T>,
  next: ReadonlyArray<T>,
  same: (previous: T, next: T) => boolean,
): boolean {
  if (previous === next) return true;
  if (previous.length !== next.length) return false;
  const replacedIndex = getProjectionArrayReplacementIndex(previous, next);
  if (replacedIndex !== undefined) return same(previous[replacedIndex]!, next[replacedIndex]!);
  for (let index = 0; index < previous.length; index += 1) {
    if (!same(previous[index]!, next[index]!)) return false;
  }
  return true;
}

function sameVisibleTurnItemStructure(before: VisibleTurnItem, after: VisibleTurnItem): boolean {
  return (
    before === after ||
    (before.position === after.position &&
      before.visibility === after.visibility &&
      before.sourceThreadId === after.sourceThreadId &&
      before.sourceItemId === after.sourceItemId &&
      sameTurnItemStructure(before.item, after.item))
  );
}

/** Whether `next` only streams more text into assistant messages that were already streaming. */
function sameApartFromStreamedAssistantText(
  previous: OrchestrationV2ThreadProjection["visibleTurnItems"],
  next: OrchestrationV2ThreadProjection["visibleTurnItems"],
): boolean {
  return sameProjectionArray(
    previous,
    next,
    (before, after) =>
      before === after ||
      (before.item.type === "assistant_message" &&
        before.item.streaming &&
        after.item.type === "assistant_message" &&
        after.item.streaming &&
        // An empty message can be absent from the feed until its first visible text.
        isBlankText(before.item.text) === isBlankText(after.item.text) &&
        sameVisibleTurnItemStructure(before, after)),
  );
}

/**
 * Whether `next` only streams more text into assistant messages or reasoning items
 * that were already streaming.
 */
function sameApartFromStreamedTurnText(
  previous: OrchestrationV2ThreadProjection["visibleTurnItems"],
  next: OrchestrationV2ThreadProjection["visibleTurnItems"],
): boolean {
  return sameProjectionArray(
    previous,
    next,
    (before, after) =>
      before === after ||
      ((before.item.type === "assistant_message" || before.item.type === "reasoning") &&
        before.item.streaming &&
        after.item.type === before.item.type &&
        after.item.streaming &&
        // An empty item stays absent or non-expandable until its first visible text.
        isBlankText(before.item.text) === isBlankText(after.item.text) &&
        sameVisibleTurnItemStructure(before, after)),
  );
}

/**
 * Whether `previous` and `next` have the same ThreadStructure: they differ
 * only by text streamed into existing assistant and reasoning items, by a
 * visit mark or by a recorded open. The same items exist, with the same
 * status, and every other field is unchanged.
 */
export function sameThreadStructure(
  previous: OrchestrationV2ThreadProjection,
  next: OrchestrationV2ThreadProjection,
): boolean {
  if (previous === next) return true;
  for (const key in next) {
    if (
      key === "thread" ||
      key === "messages" ||
      key === "turnItems" ||
      key === "visibleTurnItems" ||
      key === "updatedAt"
    ) {
      continue;
    }
    if (
      previous[key as keyof OrchestrationV2ThreadProjection] !==
      next[key as keyof OrchestrationV2ThreadProjection]
    ) {
      return false;
    }
  }
  if (
    previous.thread !== next.thread &&
    !sameDataIgnoring(previous.thread, next.thread, THREAD_STRUCTURE_IGNORED_KEYS)
  ) {
    return false;
  }
  return (
    sameProjectionArray(previous.messages, next.messages, sameMessageStructure) &&
    sameProjectionArray(previous.turnItems, next.turnItems, sameTurnItemStructure) &&
    sameProjectionArray(
      previous.visibleTurnItems,
      next.visibleTurnItems,
      sameVisibleTurnItemStructure,
    )
  );
}

/**
 * Identity-stable derivations of one thread's state. Each `make…` returns a selector that keeps
 * its previous value while its inputs are unchanged, so the detail atoms and a service-side
 * `Stream.map(selector)` followed by `Stream.changes` give the same values.
 * @public
 */
export function makeEnvironmentThreadSelector(environmentId: ScopedThreadRef["environmentId"]) {
  let previousProjection: OrchestrationV2ThreadProjection | null = null;
  let previousValue: EnvironmentThread | null = null;
  return (state: EnvironmentThreadState): EnvironmentThread | null => {
    const projection = Option.getOrNull(state.data);
    if (projection === previousProjection) return previousValue;
    previousProjection = projection;
    previousValue = projection === null ? null : { environmentId, projection };
    return previousValue;
  };
}

/**
 * Streamed assistant and reasoning text replaces an item several times a
 * second. Readers of the thread's structure (runs, requests, which items
 * exist and their status) keep the previous value through those updates.
 * @public
 */
export function makeThreadStructureSelector() {
  let previousProjection: OrchestrationV2ThreadProjection | null = null;
  let previous: EnvironmentThreadStructure | null = null;
  return (next: EnvironmentThread | null): EnvironmentThreadStructure | null => {
    if (next === null) {
      previousProjection = null;
      previous = null;
    } else if (
      previousProjection === null ||
      !sameThreadStructure(previousProjection, next.projection)
    ) {
      previous = {
        environmentId: next.environmentId,
        projection: toThreadStructure(next.projection, previousProjection, previous?.projection),
      };
    }
    // Comparing the latest projection lets consecutive replacements bypass history scans.
    previousProjection = next?.projection ?? null;
    return previous;
  };
}

/**
 * Read from the structure so streamed text does not rescan runs and turn items.
 * @public
 */
export function makeUsageLimitNoticeRowsSelector() {
  let previous: EnvironmentThreadStructure | null = null;
  let value: UsageLimitNoticeRows | null = null;
  return (thread: EnvironmentThreadStructure | null): UsageLimitNoticeRows | null => {
    if (thread !== previous) {
      previous = thread;
      value = thread === null ? null : deriveUsageLimitNoticeRows(thread.projection);
    }
    return value;
  };
}

/**
 * Presentation only: the projection keeps every row for other readers.
 * @public
 */
export function makeVisibleTurnItemsSelector() {
  const projectQuestionHistory = createQuestionHistoryProjector();
  let previousRows: OrchestrationV2ThreadProjection["visibleTurnItems"] | null = null;
  let previousNotice: UsageLimitNoticeRows | null = null;
  let previous = EMPTY_VISIBLE_TURN_ITEMS;
  return (
    projection: OrchestrationV2ThreadProjection,
    notice: UsageLimitNoticeRows | null,
  ): OrchestrationV2ThreadProjection["visibleTurnItems"] => {
    const rows = projectQuestionHistory(projection);
    if (rows !== previousRows || notice !== previousNotice) {
      previousRows = rows;
      previousNotice = notice;
      previous = withoutUsageLimitNoticeRows(rows, notice);
    }
    return previous;
  };
}

/**
 * Each new structure publishes new rows, as readers of the quiet thread expect, even when the
 * structure kept its rows.
 * @public
 */
export function makeQuietVisibleTurnItemsSelector() {
  const projectQuestionHistory = createQuestionHistoryProjector<ThreadStructureVisibleTurnItem>();
  let previousThread: EnvironmentThreadStructure | null = null;
  let previousRows: ReadonlyArray<ThreadStructureVisibleTurnItem> | null = null;
  let value = EMPTY_THREAD_STRUCTURE_TURN_ITEMS;
  return (thread: EnvironmentThreadStructure | null) => {
    if (thread === null) {
      previousThread = null;
      previousRows = null;
      value = EMPTY_THREAD_STRUCTURE_TURN_ITEMS;
    } else if (thread !== previousThread) {
      const rows = projectQuestionHistory(thread.projection);
      value = rows === previousRows ? rows.slice() : rows;
      previousThread = thread;
      previousRows = rows;
    }
    return value;
  };
}

/**
 * Holds while only streamed assistant text moves, so the timeline re-renders on structure;
 * each streaming message reads its text through assistantMessageTextAtom.
 * @public
 */
export function makeTimelineVisibleTurnItemsSelector() {
  // Compared with the last rows seen, not the held ones, so each delta's one-index hint applies.
  let lastSeen = EMPTY_VISIBLE_TURN_ITEMS;
  let previous = EMPTY_VISIBLE_TURN_ITEMS;
  return (next: OrchestrationV2ThreadProjection["visibleTurnItems"]) => {
    if (!sameApartFromStreamedAssistantText(lastSeen, next)) previous = next;
    lastSeen = next;
    return previous;
  };
}

/**
 * Reads Stop from the structure, which holds through streamed text, so it is checked without a
 * scan per chunk.
 * @public
 */
export function makeQueueWorkflowSelector() {
  let previous: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "messages" | "providerThreads" | "providerSessions" | "providerTurns"
  > | null = null;
  let previousStopRequested = false;
  let previousStructure: EnvironmentThreadStructure | null = null;
  let stopRequested = false;
  let value: ThreadQueueWorkflowState | null = null;
  return (
    state: EnvironmentThreadState,
    structure: EnvironmentThreadStructure | null,
  ): ThreadQueueWorkflowState | null => {
    const projection = Option.getOrNull(state.data);
    if (structure !== previousStructure) {
      previousStructure = structure;
      stopRequested =
        structure !== null &&
        runStopRequested(structure.projection, resolveActiveThreadRun(structure.projection)?.id);
    }
    if (projection === null) {
      previous = null;
      value = null;
    } else if (
      previous === null ||
      stopRequested !== previousStopRequested ||
      projection.thread !== previous.thread ||
      projection.runs !== previous.runs ||
      projection.providerThreads !== previous.providerThreads ||
      projection.providerSessions !== previous.providerSessions ||
      projection.providerTurns !== previous.providerTurns ||
      (projection.messages !== previous.messages &&
        (value === null ||
          !isNonWorkflowMessageReplacement(previous.messages, projection.messages, value)))
    ) {
      const next = deriveThreadQueueWorkflowState(projection);
      if (value === null || !queueWorkflowStatesEqual(value, next)) value = next;
      const { thread, runs, messages, providerThreads, providerSessions, providerTurns } =
        projection;
      previous = { thread, runs, messages, providerThreads, providerSessions, providerTurns };
      previousStopRequested = stopRequested;
    } else if (projection.messages !== previous.messages) {
      // Keep the latest messages reference so consecutive streamed replacements stay linked.
      previous = { ...previous, messages: projection.messages };
    }
    return value;
  };
}

function deriveThreadControls(projection: ThreadStructure) {
  const { thread, runs, runtimeRequests } = projection;
  const runtime = deriveThreadStructureRuntime(projection);
  const activeRunId = threadRuntimeIsActive(runtime) ? (runtime?.activeRunId ?? null) : null;
  return {
    thread,
    runs,
    runtimeRequests,
    runtime,
    activeRunId,
    /** Resolve with `presentThreadActivityRun`, which names a starting provider. */
    activity: deriveThreadActivity(projection),
    resumableRunId: deriveResumableRunId(projection, runtime),
    providerSubagentStatus: deriveProviderSubagentStatus(projection),
    runlessWorkStartedAt: deriveRunlessWorkStartedAt(projection),
  };
}

/**
 * What a thread's header and composer read. It holds through a running turn's tool calls, so it
 * leaves out the rows. Every open thread derives it on each structure change: a value that only
 * one client reads belongs in an atom of its own.
 */
export type ThreadControls = ReturnType<typeof deriveThreadControls>;

function deriveThreadComposerControls(controls: ThreadControls, projection: ThreadStructure) {
  const { runs, messages, turnItems, visibleTurnItems } = projection;
  return {
    ...controls,
    messages,
    latestRun: deriveLatestThreadRun(projection),
    extensionStatuses: deriveProviderExtensionStatuses(projection),
    supportsProviderHandoff: threadSupportsProviderHandoff(projection),
    /** Resolve against the composer's model with `resolveHandoffFrom`. */
    handoffSource: resolveHandoffSource(projection),
    compaction: deriveRunCompaction(visibleTurnItems, controls.activeRunId),
    steersDuringCompaction: threadSteersDuringCompaction(projection),
    canRetryWorkspacePreparation: workspacePreparationRetryRunIds(runs, turnItems).size > 0,
    hasDeferredTurnWork: visibleTurnItems.some(
      ({ item }) => item.deferredWork?.deferredTurn === true,
    ),
  };
}

/** As in the quiet thread, a streaming reply's message can hold older text. */
export type ThreadComposerControls = ReturnType<typeof deriveThreadComposerControls>;

/** Keeps `previous` while every field is equal. Arrays that grow with the thread compare by identity. */
function holdControls<A extends ThreadControls>(previous: A | null, next: A): A {
  if (previous === null) return next;
  const held = { ...next };
  let changed = false;
  for (const key in next) {
    if (previous[key] === next[key]) continue;
    if (key !== "runs" && key !== "runtimeRequests" && key !== "messages") {
      if (sameData(previous[key], next[key])) {
        held[key] = previous[key];
        continue;
      }
    }
    changed = true;
  }
  return changed ? held : previous;
}

function makeThreadControlsSelector() {
  let previousProjection: ThreadStructure | null = null;
  let previous: ThreadControls | null = null;
  return (projection: ThreadStructure | null): ThreadControls | null => {
    if (projection !== previousProjection) {
      previousProjection = projection;
      previous =
        projection === null ? null : holdControls(previous, deriveThreadControls(projection));
    }
    return previous;
  };
}

function threadDetailToShell(
  environmentId: ScopedThreadRef["environmentId"],
  projection: ThreadStructure,
): EnvironmentThreadShell {
  const thread = projection.thread;
  const latestRun = deriveLatestThreadRun(projection);
  const runtime = deriveThreadStructureRuntime(projection);
  const pendingRequest =
    projection.runtimeRequests.find((request) => request.status === "pending") ?? null;
  const latestRunRecord = projection.runs.at(-1);
  return presentThreadShell(environmentId, {
    id: thread.id,
    projectId: thread.projectId,
    title: thread.title,
    providerInstanceId: thread.providerInstanceId,
    modelSelection: thread.modelSelection,
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
    branch: thread.branch,
    worktreePath: thread.worktreePath,
    linkedPullRequest: thread.linkedPullRequest ?? null,
    pullRequests: thread.pullRequests,
    branchPullRequest: thread.branchPullRequest ?? null,
    activeProviderThreadId: thread.activeProviderThreadId,
    lineage: thread.lineage,
    forkedFrom: thread.forkedFrom,
    createdBy: thread.createdBy,
    creationSource: thread.creationSource,
    latestRunId: latestRun?.runId ?? null,
    activeRunId: runtime?.activeRunId ?? null,
    status: runtime?.status ?? "idle",
    pendingRuntimeRequest:
      pendingRequest === null
        ? null
        : { id: pendingRequest.id, kind: pendingRequest.kind, createdAt: pendingRequest.createdAt },
    latestVisibleMessage: null,
    latestUserMessageAt:
      projection.messages.findLast((message) => message.role === "user")?.createdAt ?? null,
    hasActionableProposedPlan: false,
    itemCount: projection.turnItems.length,
    visibleItemCount: projection.visibleTurnItems.length,
    createdAt: thread.createdAt,
    updatedAt:
      latestRunRecord?.completedAt ??
      latestRunRecord?.startedAt ??
      latestRunRecord?.requestedAt ??
      thread.createdAt,
    archivedAt: thread.archivedAt,
    settledOverride: thread.settledOverride,
    settledAt: thread.settledAt,
    unsettledAt: thread.unsettledAt,
    activeOrderKey: thread.activeOrderKey,
    autoSettleDisabledAt: thread.autoSettleDisabledAt,
    pinnedAt: thread.pinnedAt,
    pinOrderKey: thread.pinOrderKey,
    snoozedUntil: thread.snoozedUntil ?? null,
    snoozedAt: thread.snoozedAt ?? null,
    deletedAt: thread.deletedAt,
  });
}

/**
 * The web's thread shell from its loaded detail, for direct links that hydrate the detail first.
 * `updatedAt` and `lastVisitedAt` are passed live: the thread structure leaves them out.
 */
function presentThreadShellFromProjection(
  environmentId: ScopedThreadRef["environmentId"],
  projection: ThreadStructure,
  live: {
    readonly updatedAt: OrchestrationV2ThreadProjection["updatedAt"];
    readonly lastVisitedAt: OrchestrationV2ThreadProjection["thread"]["lastVisitedAt"];
  },
): EnvironmentThreadShell {
  const { updatedAt, lastVisitedAt } = live;
  const latestRun = deriveLatestThreadRun(projection);
  const runtime = deriveThreadRuntime({ ...projection, updatedAt });
  const pendingRuntimeRequest =
    projection.runtimeRequests.findLast((request) => request.status === "pending") ?? null;
  return {
    ...presentThreadShell(environmentId, {
      ...projection.thread,
      lastVisitedAt,
      latestRunId: latestRun?.runId ?? null,
      activeRunId: runtime?.activeRunId ?? null,
      status: runtime?.status ?? "idle",
      pendingRuntimeRequest,
      latestVisibleMessage: null,
      latestUserMessageAt:
        projection.messages.findLast((message) => message.role === "user")?.updatedAt ?? null,
      hasActionableProposedPlan: projection.plans.some(
        (plan) => plan.kind === "proposed_plan" && plan.status === "active",
      ),
      providerInstanceHistory: [
        ...new Set(
          projection.providerThreads
            .filter(
              (thread) =>
                thread.appThreadId === projection.thread.id && thread.ownerNodeId === null,
            )
            .map((thread) => thread.providerInstanceId),
        ),
      ],
      goal:
        projection.providerThreads.find(
          (thread) => thread.id === projection.thread.activeProviderThreadId,
        )?.goal ?? null,
      itemCount: projection.turnItems.length,
      visibleItemCount: projection.visibleTurnItems.length,
      updatedAt,
    }),
    latestRun,
    runtime,
  };
}

const LIVE_RUNTIME_KEYS: ReadonlySet<string> = new Set(["updatedAt"]);

/** Keeps `previous` through a run's timestamps and item counts, as the quiet shell does. */
function holdDetailShell(
  previous: EnvironmentThreadShell | null,
  next: EnvironmentThreadShell | null,
): EnvironmentThreadShell | null {
  if (previous === null || next === null) return next;
  return sameQuietThread(previous.source, next.source, threadRuntimeIsActive(next.runtime)) &&
    sameData(previous.latestRun, next.latestRun) &&
    (previous.runtime === null || next.runtime === null
      ? previous.runtime === next.runtime
      : sameDataIgnoring(previous.runtime, next.runtime, LIVE_RUNTIME_KEYS))
    ? previous
    : next;
}

/** @public */
export function makeRunStopSelector() {
  let previous: Pick<ThreadStructure, "runs" | "turnItems"> | null = null;
  let stop: RunStopPresentation | null = null;
  return (
    projection: Pick<ThreadStructure, "runs" | "turnItems"> | null,
  ): RunStopPresentation | null => {
    if (projection === null) {
      previous = null;
      stop = null;
    } else if (projection.runs !== previous?.runs || projection.turnItems !== previous?.turnItems) {
      const { runs, turnItems } = projection;
      previous = { runs, turnItems };
      const next = presentRunStop(previous);
      if (
        next?.state !== stop?.state ||
        next?.runId !== stop?.runId ||
        next?.requestedAt !== stop?.requestedAt ||
        next?.background !== stop?.background
      )
        stop = next;
    }
    return stop;
  };
}

/** @public */
export function makeQueuedCountSelector() {
  let previous: Pick<OrchestrationV2ThreadProjection, "runs" | "messages"> | null = null;
  let count = 0;
  return (state: EnvironmentThreadState): number => {
    const projection = Option.getOrNull(state.data);
    if (projection === null) {
      previous = null;
      count = 0;
    } else if (
      previous === null ||
      projection.runs !== previous.runs ||
      (projection.messages !== previous.messages &&
        !isNonWorkflowMessageReplacement(previous.messages, projection.messages, null))
    ) {
      const { runs, messages } = projection;
      previous = { runs, messages };
      count = getUserQueuedThreadRuns(previous).length;
    } else if (projection.messages !== previous.messages) {
      previous = { runs: projection.runs, messages: projection.messages };
    }
    return count;
  };
}

type SubagentsSource = Pick<OrchestrationV2ThreadProjection, "runs" | "subagents">;

/** @public */
export function makeSubagentsSourceSelector() {
  let previous: SubagentsSource | null = null;
  return (state: EnvironmentThreadState): SubagentsSource | null => {
    const projection = Option.getOrNull(state.data);
    if (projection === null) {
      previous = null;
    } else if (projection.runs !== previous?.runs || projection.subagents !== previous?.subagents) {
      previous = { runs: projection.runs, subagents: projection.subagents };
    }
    return previous;
  };
}

/** @public */
export function makeTurnSubagentsSelector() {
  let previous: SubagentsSource | null = null;
  let value: ThreadTurnSubagents | null = null;
  return (source: SubagentsSource | null): ThreadTurnSubagents | null => {
    if (source === null) {
      previous = null;
      value = null;
    } else if (source !== previous) {
      previous = source;
      value = deriveThreadTurnSubagents(source);
    }
    return value;
  };
}

/** @public */
export function makeCheckpointSummariesSelector() {
  let previous: Pick<ThreadStructure, "checkpoints" | "checkpointScopes" | "messages"> | null =
    null;
  let value = EMPTY_CHECKPOINT_SUMMARIES;
  return (
    projection: Pick<ThreadStructure, "checkpoints" | "checkpointScopes" | "messages"> | null,
  ): ReadonlyArray<ThreadCheckpointSummary> => {
    if (projection === null) {
      previous = null;
      value = EMPTY_CHECKPOINT_SUMMARIES;
    } else if (
      projection.checkpoints !== previous?.checkpoints ||
      projection.checkpointScopes !== previous?.checkpointScopes ||
      projection.messages !== previous?.messages
    ) {
      const { checkpoints, checkpointScopes, messages } = projection;
      const next = deriveThreadCheckpointSummaries({ checkpoints, checkpointScopes, messages });
      // The same checkpoints give the same summaries; messages only pick each assistant message.
      if (
        checkpoints !== previous?.checkpoints ||
        checkpointScopes !== previous?.checkpointScopes ||
        next.some(
          (summary, index) => summary.assistantMessageId !== value[index]?.assistantMessageId,
        )
      )
        value = next;
      previous = { checkpoints, checkpointScopes, messages };
    }
    return value;
  };
}

/** @public */
export function makePendingRequestsSelector() {
  let previousSourceRequests: OrchestrationV2ThreadProjection["runtimeRequests"] | null = null;
  let previousSourceTurnItems: OrchestrationV2ThreadProjection["turnItems"] | null = null;
  let pendingRequests: OrchestrationV2ThreadProjection["runtimeRequests"] = [];
  let pendingIds = new Set<string>();
  let previous: Pick<OrchestrationV2ThreadProjection, "runtimeRequests" | "turnItems"> | null =
    null;
  let value: PendingThreadRequests | null = null;
  return (state: EnvironmentThreadState): PendingThreadRequests | null => {
    const projection = Option.getOrNull(state.data);
    if (projection === null) {
      previousSourceRequests = null;
      previousSourceTurnItems = null;
      pendingRequests = [];
      pendingIds = new Set();
      previous = null;
      value = null;
      return value;
    }
    const sameRequests = projection.runtimeRequests === previousSourceRequests;
    if (sameRequests && previous !== null) {
      if (pendingIds.size === 0 || projection.turnItems === previousSourceTurnItems) {
        previousSourceTurnItems = projection.turnItems;
        return value;
      }
      const replacedIndex =
        previousSourceTurnItems === null
          ? undefined
          : getProjectionArrayReplacementIndex(previousSourceTurnItems, projection.turnItems);
      if (
        replacedIndex !== undefined &&
        !isPendingRequestItem(previousSourceTurnItems![replacedIndex]!, pendingIds) &&
        !isPendingRequestItem(projection.turnItems[replacedIndex]!, pendingIds)
      ) {
        previousSourceTurnItems = projection.turnItems;
        return value;
      }
    }
    if (!sameRequests) {
      previousSourceRequests = projection.runtimeRequests;
      pendingRequests = projection.runtimeRequests.filter(
        (request) => request.status === "pending",
      );
      pendingIds = new Set(pendingRequests.map((request) => request.id));
    }
    previousSourceTurnItems = projection.turnItems;
    const turnItems =
      pendingIds.size === 0
        ? []
        : projection.turnItems.filter((item) => isPendingRequestItem(item, pendingIds));
    if (
      previous === null ||
      !arrayElementsEqual(previous.runtimeRequests, pendingRequests) ||
      !arrayElementsEqual(previous.turnItems, turnItems)
    ) {
      previous = { runtimeRequests: pendingRequests, turnItems };
      value = derivePendingThreadRequests(previous);
    }
    return value;
  };
}

export function createEnvironmentThreadDetailAtoms<E>(
  threadStateAtom: (
    environmentId: ScopedThreadRef["environmentId"],
    threadId: ScopedThreadRef["threadId"],
  ) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentThreadState, E>>,
) {
  const threadStateValueAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get) =>
      AsyncResult.getOrElse(
        get(threadStateAtom(ref.environmentId, ref.threadId)),
        () => EMPTY_ENVIRONMENT_THREAD_STATE,
      ),
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-state-value:${key}`));
  });

  // One selector per atom family over the thread's state value.
  const stateFamily = <A>(
    label: string,
    makeSelector: () => (state: EnvironmentThreadState) => A,
  ) =>
    Atom.family((key: string) => {
      const select = makeSelector();
      return Atom.make((get) => select(get(threadStateValueAtomFamily(key)))).pipe(
        Atom.setIdleTTL(0),
        Atom.withLabel(`${label}:${key}`),
      );
    });

  const threadAtomFamily = Atom.family((key: string) => {
    const select = makeEnvironmentThreadSelector(parseThreadKey(key).environmentId);
    return Atom.make((get) => select(get(threadStateValueAtomFamily(key)))).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`environment-thread:${key}`),
    );
  });

  const quietThreadAtomFamily = Atom.family((key: string) => {
    const select = makeThreadStructureSelector();
    return Atom.make((get) => select(get(threadAtomFamily(key)))).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`environment-quiet-thread:${key}`),
    );
  });

  const usageLimitNoticeRowsAtomFamily = Atom.family((key: string) => {
    const select = makeUsageLimitNoticeRowsSelector();
    return Atom.make((get) => select(get(quietThreadAtomFamily(key)))).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`environment-thread-usage-limit-notice:${key}`),
    );
  });

  const visibleTurnItemsAtomFamily = Atom.family((key: string) => {
    const select = makeVisibleTurnItemsSelector();
    return Atom.make((get): OrchestrationV2ThreadProjection["visibleTurnItems"] => {
      const projection = Option.getOrNull(get(threadStateValueAtomFamily(key)).data);
      if (projection === null) return EMPTY_VISIBLE_TURN_ITEMS;
      return select(projection, get(usageLimitNoticeRowsAtomFamily(key)));
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-visible-turn-items:${key}`));
  });

  const quietVisibleTurnItemsAtomFamily = Atom.family((key: string) => {
    const select = makeQuietVisibleTurnItemsSelector();
    return Atom.make((get) => select(get(quietThreadAtomFamily(key)))).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`environment-quiet-thread-visible-turn-items:${key}`),
    );
  });

  const latestForkTargetAtomFamily = Atom.family((key: string) => {
    const { environmentId, threadId } = parseThreadKey(key);
    return Atom.make((get) => {
      const projectedItem = get(quietVisibleTurnItemsAtomFamily(key)).findLast(
        ({ item }) => item.type === "assistant_message" && item.status === "completed",
      );
      // A jump can leave an older reply on screen with newer history still missing above the seam.
      const history = get(historyAtomFamily(key));
      const gap = history.gaps?.at(-1);
      if (!projectedItem || (gap && projectedItem.item.ordinal < gap.ordinal)) {
        const cursor = gap?.cursor ?? (history.hasMoreHistory ? history.historyCursor : null);
        return cursor
          ? {
              cursor,
              environmentId,
              input: { threadId, ...(gap ? { gapSeamItemId: gap.seamItemId } : {}) },
            }
          : null;
      }
      if (projectedItem.item.runId === null) return null;
      // An inherited reply belongs to the original thread, including its provider session.
      const { sourceThreadId, item } = projectedItem;
      const source = get(
        quietThreadAtomFamily(threadKey({ environmentId, threadId: sourceThreadId })),
      )?.projection;
      const provider = source?.providerThreads.find(
        (thread) => thread.id === item.providerThreadId,
      );
      const capabilities = source?.providerSessions.find(
        (session) => session.id === provider?.providerSessionId,
      )?.capabilities;
      const run = source?.runs.find((candidate) => candidate.id === item.runId);
      if (run && !canForkFromRun(run)) return null;
      return canForkProjectedAssistantItem({ projectedItem, capabilities })
        ? { sourceThreadId, runId: projectedItem.item.runId }
        : null;
    }).pipe(
      Atom.withEquality(sameData),
      Atom.setIdleTTL(0),
      Atom.withLabel(`environment-latest-fork-target:${key}`),
    );
  });

  const timelineVisibleTurnItemsAtomFamily = Atom.family((key: string) => {
    const select = makeTimelineVisibleTurnItemsSelector();
    return Atom.make((get) => select(get(visibleTurnItemsAtomFamily(key)))).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`environment-thread-timeline-visible-turn-items:${key}`),
    );
  });

  // Holds while streamed assistant or reasoning text moves; each streaming row reads
  // assistantMessageTextAtom or reasoningTextAtom directly.
  const isolatedTimelineVisibleTurnItemsAtomFamily = Atom.family((key: string) => {
    let lastSeen = EMPTY_VISIBLE_TURN_ITEMS;
    let previous = EMPTY_VISIBLE_TURN_ITEMS;
    return Atom.make((get) => {
      const next = get(visibleTurnItemsAtomFamily(key));
      if (!sameApartFromStreamedTurnText(lastSeen, next)) previous = next;
      lastSeen = next;
      return previous;
    }).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`environment-thread-isolated-timeline-visible-turn-items:${key}`),
    );
  });

  const makeStreamedItemTextAtomFamily = (
    type: "assistant_message" | "reasoning",
    labelPrefix: string,
  ) =>
    Atom.family((key: string) => {
      const separator = key.lastIndexOf("\u0000");
      const thread = key.slice(0, separator);
      const itemId = key.slice(separator + 1);
      let index = -1;
      return Atom.make((get) => {
        const rows = get(visibleTurnItemsAtomFamily(thread));
        if (index < 0 || rows[index]?.item.id !== itemId) {
          index = rows.findIndex((visibleItem) => visibleItem.item.id === itemId);
        }
        const item = rows[index]?.item;
        return item?.type === type ? item.text : null;
      }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`${labelPrefix}:${key}`));
    });

  const assistantMessageTextAtomFamily = makeStreamedItemTextAtomFamily(
    "assistant_message",
    "environment-thread-assistant-message-text",
  );

  const reasoningTextAtomFamily = makeStreamedItemTextAtomFamily(
    "reasoning",
    "environment-thread-reasoning-text",
  );

  const queueWorkflowAtomFamily = Atom.family((key: string) => {
    const select = makeQueueWorkflowSelector();
    return Atom.make((get) =>
      select(get(threadStateValueAtomFamily(key)), get(quietThreadAtomFamily(key))),
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-queue:${key}`));
  });
  // Read from the structure, which holds through streamed text.
  const structureFamily = <A>(
    label: string,
    makeSelector: () => (projection: ThreadStructure | null) => A,
  ) =>
    Atom.family((key: string) => {
      const select = makeSelector();
      return Atom.make((get) => select(get(quietThreadAtomFamily(key))?.projection ?? null)).pipe(
        Atom.setIdleTTL(0),
        Atom.withLabel(`${label}:${key}`),
      );
    });
  const controlsAtomFamily = structureFamily(
    "environment-thread-controls",
    makeThreadControlsSelector,
  );
  const composerControlsAtomFamily = Atom.family((key: string) => {
    let previous: ThreadComposerControls | null = null;
    return Atom.make((get) => {
      const controls = get(controlsAtomFamily(key));
      const projection = get(quietThreadAtomFamily(key))?.projection ?? null;
      if (controls === null || projection === null) return (previous = null);
      const next = deriveThreadComposerControls(controls, projection);
      return (previous = holdControls(
        previous,
        previous !== null &&
          sameProjectionArray(previous.messages, next.messages, sameMessageStructure)
          ? { ...next, messages: previous.messages }
          : next,
      ));
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-composer-controls:${key}`));
  });
  const detailShellAtomFamily = Atom.family((key: string) => {
    let previous: EnvironmentThreadShell | null = null;
    return Atom.make((get) => {
      const thread = get(quietThreadAtomFamily(key));
      return (previous = holdDetailShell(
        previous,
        thread === null ? null : threadDetailToShell(thread.environmentId, thread.projection),
      ));
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-detail-shell:${key}`));
  });
  // Whether the conversation holds anything for `/compact` to summarize besides `/compact` itself.
  const hasCompactableUserMessageAtomFamily = Atom.family((key: string) =>
    Atom.make((get) =>
      get(quietVisibleTurnItemsAtomFamily(key)).some(
        ({ item }) => item.type === "user_message" && !isBareCompactCommand(item),
      ),
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-compactable:${key}`)),
  );
  const messageLoadedAtomFamily = Atom.family((key: string) => {
    const separator = key.lastIndexOf("\u0000");
    const messageId = key.slice(separator + 1);
    return Atom.make((get) =>
      get(quietVisibleTurnItemsAtomFamily(key.slice(0, separator))).some(({ item }) =>
        item.type === "user_message" || item.type === "assistant_message"
          ? item.messageId === messageId
          : item.type === "proposed_plan" && item.id === messageId,
      ),
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-message-loaded:${key}`));
  });
  const runStopAtomFamily = structureFamily("environment-thread-run-stop", makeRunStopSelector);
  const queuedCountAtomFamily = stateFamily(
    "environment-thread-queue-count",
    makeQueuedCountSelector,
  );
  const subagentsSourceAtomFamily = stateFamily(
    "environment-thread-subagents-source",
    makeSubagentsSourceSelector,
  );
  const turnSubagentsAtomFamily = Atom.family((key: string) => {
    const select = makeTurnSubagentsSelector();
    return Atom.make((get) => select(get(subagentsSourceAtomFamily(key)))).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`environment-thread-turn-subagents:${key}`),
    );
  });
  const checkpointSummariesAtomFamily = structureFamily(
    "environment-thread-checkpoint-summaries",
    makeCheckpointSummariesSelector,
  );

  const lastVisitedAtAtomFamily = Atom.family((key: string) =>
    Atom.make(
      (get) =>
        Option.getOrNull(get(threadStateValueAtomFamily(key)).data)?.thread.lastVisitedAt ?? null,
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-last-visited:${key}`)),
  );
  const updatedAtAtomFamily = Atom.family((key: string) =>
    Atom.make(
      (get) => Option.getOrNull(get(threadStateValueAtomFamily(key)).data)?.updatedAt ?? null,
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-updated-at:${key}`)),
  );
  const webDetailShellAtomFamily = Atom.family((key: string) => {
    let previous: EnvironmentThreadShell | null = null;
    return Atom.make((get) => {
      const thread = get(quietThreadAtomFamily(key));
      const updatedAt = get(updatedAtAtomFamily(key));
      return (previous = holdDetailShell(
        previous,
        thread === null || updatedAt === null
          ? null
          : presentThreadShellFromProjection(thread.environmentId, thread.projection, {
              updatedAt,
              lastVisitedAt: get(lastVisitedAtAtomFamily(key)),
            }),
      ));
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-web-detail-shell:${key}`));
  });
  const worktreePathAtomFamily = Atom.family((key: string) =>
    Atom.make(
      (get) =>
        Option.getOrNull(get(threadStateValueAtomFamily(key)).data)?.thread.worktreePath ?? null,
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-worktree:${key}`)),
  );
  const pendingRequestsAtomFamily = stateFamily(
    "environment-thread-pending-requests",
    makePendingRequestsSelector,
  );

  const statusAtomFamily = Atom.family((key: string) =>
    Atom.make((get) => get(threadStateValueAtomFamily(key)).status).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`environment-thread-status:${key}`),
    ),
  );
  const sequenceAtomFamily = Atom.family((key: string) =>
    Atom.make((get) => get(threadStateValueAtomFamily(key)).sequence).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`environment-thread-sequence:${key}`),
    ),
  );
  const errorOptionAtomFamily = Atom.family((key: string) =>
    Atom.make((get) => get(threadStateValueAtomFamily(key)).error).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`environment-thread-error-option:${key}`),
    ),
  );
  const errorAtomFamily = Atom.family((key: string) =>
    // ThreadSyncError is also an Effect. Atom.make would run it instead of returning it.
    Atom.readable((get) => Option.getOrNull(get(errorOptionAtomFamily(key)))).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`environment-thread-error:${key}`),
    ),
  );
  const historyAtomFamily = Atom.family((key: string) =>
    Atom.make((get) => get(threadStateValueAtomFamily(key)).history).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`environment-thread-history:${key}`),
    ),
  );

  const workspaceMutationIdAtomFamily = Atom.family((key: string) =>
    Atom.make((get) =>
      deriveWorkspaceMutationId(
        get(quietVisibleTurnItemsAtomFamily(key)),
        get(checkpointSummariesAtomFamily(key)).at(-1)?.completedAt ?? null,
      ),
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-workspace-mutation-id:${key}`)),
  );

  return {
    worktreePathAtom: (ref: ScopedThreadRef) => worktreePathAtomFamily(threadKey(ref)),
    workspaceMutationIdAtom: (ref: ScopedThreadRef) =>
      workspaceMutationIdAtomFamily(threadKey(ref)),
    pendingRequestsAtom: (ref: ScopedThreadRef) => pendingRequestsAtomFamily(threadKey(ref)),
    queueWorkflowAtom: (ref: ScopedThreadRef) => queueWorkflowAtomFamily(threadKey(ref)),
    queuedCountAtom: (ref: ScopedThreadRef) => queuedCountAtomFamily(threadKey(ref)),
    controlsAtom: (ref: ScopedThreadRef) => controlsAtomFamily(threadKey(ref)),
    /** `controlsAtom` and what only `apps/mobile`'s composer and thread route read. */
    composerControlsAtom: (ref: ScopedThreadRef) => composerControlsAtomFamily(threadKey(ref)),
    /** The row to show while the shell snapshot lacks the thread; quiet like quietThreadShellAtom. */
    detailShellAtom: (ref: ScopedThreadRef) => detailShellAtomFamily(threadKey(ref)),
    /** The web's `detailShellAtom`: it also carries the goal, plan state, provider history and visit. */
    webDetailShellAtom: (ref: ScopedThreadRef) => webDetailShellAtomFamily(threadKey(ref)),
    hasCompactableUserMessageAtom: (ref: ScopedThreadRef) =>
      hasCompactableUserMessageAtomFamily(threadKey(ref)),
    /** Whether the timeline holds the message, or the proposed plan, with this id. */
    messageLoadedAtom: (ref: ScopedThreadRef, messageId: string) =>
      messageLoadedAtomFamily(`${threadKey(ref)}\u0000${messageId}`),
    runStopAtom: (ref: ScopedThreadRef) => runStopAtomFamily(threadKey(ref)),
    subagentsSourceAtom: (ref: ScopedThreadRef) => subagentsSourceAtomFamily(threadKey(ref)),
    turnSubagentsAtom: (ref: ScopedThreadRef) => turnSubagentsAtomFamily(threadKey(ref)),
    checkpointSummariesAtom: (ref: ScopedThreadRef) =>
      checkpointSummariesAtomFamily(threadKey(ref)),
    stateAtom: (ref: ScopedThreadRef) => threadStateValueAtomFamily(threadKey(ref)),
    threadAtom: (ref: ScopedThreadRef) => threadAtomFamily(threadKey(ref)),
    latestForkTargetAtom: (ref: ScopedThreadRef | null) =>
      ref === null ? NO_FORK : latestForkTargetAtomFamily(threadKey(ref)),
    quietThreadAtom: (ref: ScopedThreadRef) => quietThreadAtomFamily(threadKey(ref)),
    visibleTurnItemsAtom: (ref: ScopedThreadRef) => visibleTurnItemsAtomFamily(threadKey(ref)),
    quietVisibleTurnItemsAtom: (ref: ScopedThreadRef) =>
      quietVisibleTurnItemsAtomFamily(threadKey(ref)),
    timelineVisibleTurnItemsAtom: (ref: ScopedThreadRef) =>
      timelineVisibleTurnItemsAtomFamily(threadKey(ref)),
    isolatedTimelineVisibleTurnItemsAtom: (ref: ScopedThreadRef) =>
      isolatedTimelineVisibleTurnItemsAtomFamily(threadKey(ref)),
    assistantMessageTextAtom: (ref: ScopedThreadRef, itemId: string) =>
      assistantMessageTextAtomFamily(`${threadKey(ref)}\u0000${itemId}`),
    reasoningTextAtom: (ref: ScopedThreadRef, itemId: string) =>
      reasoningTextAtomFamily(`${threadKey(ref)}\u0000${itemId}`),
    statusAtom: (ref: ScopedThreadRef) => statusAtomFamily(threadKey(ref)),
    sequenceAtom: (ref: ScopedThreadRef) => sequenceAtomFamily(threadKey(ref)),
    errorOptionAtom: (ref: ScopedThreadRef) => errorOptionAtomFamily(threadKey(ref)),
    errorAtom: (ref: ScopedThreadRef) => errorAtomFamily(threadKey(ref)),
    historyAtom: (ref: ScopedThreadRef) => historyAtomFamily(threadKey(ref)),
  };
}

export async function resolveLatestForkTarget(
  registry: AtomRegistry.AtomRegistry,
  atom: ReturnType<ReturnType<typeof createEnvironmentThreadDetailAtoms>["latestForkTargetAtom"]>,
  loadEarlier: ReturnType<typeof createThreadEnvironmentAtoms>["loadEarlierHistory"],
) {
  let target = registry.get(atom);
  while (target?.cursor !== undefined) {
    const { cursor, environmentId, input } = target;
    const result = await runAtomCommand(registry, loadEarlier, { environmentId, input });
    if (result._tag !== "Success" || result.value._tag !== "loaded") return null;
    target = registry.get(atom);
    if (target?.cursor === cursor) return null;
  }
  return target;
}
