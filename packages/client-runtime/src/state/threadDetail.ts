import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { runAtomCommand } from "./runtime.ts";
import type { createThreadEnvironmentAtoms } from "./threadCommands.ts";
import { sameData, sameDataIgnoring } from "./sameData.ts";

import {
  canForkFromRun,
  canForkProjectedAssistantItem,
  deriveThreadQueueWorkflowState,
  getUserQueuedThreadRuns,
  resolveActiveThreadRun,
  runStopRequested,
  type ThreadQueueWorkflowState,
} from "./threadWorkflows.ts";
import { changedWorkflowAgents } from "./subagentRuntime.ts";
import {
  deriveWorkflowAgentCounts,
  type WorkflowAgentCounts,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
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
import type {
  EnvironmentThread,
  EnvironmentThreadOutline,
  EnvironmentThreadStructure,
  ThreadStructure,
  ThreadStructureThread,
  ThreadStructureTurnItem,
  ThreadStructureVisibleTurnItem,
} from "./models.ts";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  isThreadCatchingUp,
  type EnvironmentThreadState,
} from "./threadState.ts";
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
const workspaceMutationIdCache = new WeakMap<
  ReadonlyArray<ThreadStructureVisibleTurnItem>,
  { readonly latestCheckpointCompletedAt: string | null; readonly value: string | null }
>();

export function deriveWorkspaceMutationId(
  visibleTurnItems: ReadonlyArray<ThreadStructureVisibleTurnItem>,
  latestCheckpointCompletedAt: string | null,
) {
  const cached = workspaceMutationIdCache.get(visibleTurnItems);
  if (cached !== undefined && cached.latestCheckpointCompletedAt === latestCheckpointCompletedAt) {
    return cached.value;
  }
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
  const value =
    itemId === null && latestCheckpointCompletedAt === null
      ? null
      : JSON.stringify(
          unsettledBefore === 0
            ? [itemId, latestCheckpointCompletedAt]
            : [itemId, latestCheckpointCompletedAt, unsettledBefore],
        );
  workspaceMutationIdCache.set(visibleTurnItems, { latestCheckpointCompletedAt, value });
  return value;
}

type TurnItem = OrchestrationV2ThreadProjection["turnItems"][number];
type VisibleTurnItem = OrchestrationV2ThreadProjection["visibleTurnItems"][number];
type AppThread = OrchestrationV2ThreadProjection["thread"];

// Items are stripped once each: unchanged items keep their identity across
// structure changes, which the incremental timeline relies on.
const structureTurnItems = new WeakMap<TurnItem, ThreadStructureTurnItem>();
const structureVisibleTurnItems = new WeakMap<VisibleTurnItem, ThreadStructureVisibleTurnItem>();
// WeakMap projection caches survive Atom.setIdleTTL(0) teardown so warm thread switches
// reuse derived structures in O(1) without leaking memory after eviction.
const structureThreads = new WeakMap<AppThread, ThreadStructureThread>();
const threadStructureByProjection = new WeakMap<OrchestrationV2ThreadProjection, ThreadStructure>();
const threadOutlineByStructure = new WeakMap<
  ThreadStructure,
  EnvironmentThreadOutline["projection"]
>();
const usageLimitNoticeRowsByStructure = new WeakMap<ThreadStructure, UsageLimitNoticeRows | null>();
const visibleTurnItemsByProjection = new WeakMap<
  OrchestrationV2ThreadProjection,
  {
    readonly notice: UsageLimitNoticeRows | null;
    readonly rows: OrchestrationV2ThreadProjection["visibleTurnItems"];
  }
>();
const quietVisibleTurnItemsByStructure = new WeakMap<
  ThreadStructure,
  ReadonlyArray<ThreadStructureVisibleTurnItem>
>();
const stopRequestedByStructure = new WeakMap<ThreadStructure, boolean>();
const queueWorkflowByProjection = new WeakMap<
  OrchestrationV2ThreadProjection,
  ThreadQueueWorkflowState
>();
const runStopByProjection = new WeakMap<
  Pick<ThreadStructure, "runs" | "turnItems">,
  RunStopPresentation | null
>();
const queuedCountByProjection = new WeakMap<OrchestrationV2ThreadProjection, number>();
const checkpointSummariesByCheckpoints = new WeakMap<
  ThreadStructure["checkpoints"],
  {
    readonly checkpointScopes: ThreadStructure["checkpointScopes"];
    readonly messages: ThreadStructure["messages"];
    readonly value: ReadonlyArray<ThreadCheckpointSummary>;
  }
>();
const pendingRequestsByProjection = new WeakMap<
  OrchestrationV2ThreadProjection,
  {
    readonly pendingRequests: OrchestrationV2ThreadProjection["runtimeRequests"];
    readonly pendingIds: ReadonlySet<string>;
    readonly turnItems: OrchestrationV2ThreadProjection["turnItems"];
    readonly value: PendingThreadRequests;
  }
>();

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
// state is read from the shell, or from lastVisitedAtAtom while the thread is
// not in the shell index yet, so a mark is not structure. Showing the thread
// also records an open, which only ranks search and is read from the shell.
function toThreadStructureThread(thread: AppThread): ThreadStructureThread {
  let structure = structureThreads.get(thread);
  if (structure === undefined) {
    const { updatedAt: _updatedAt, lastVisitedAt: _lastVisitedAt, opens: _opens, ...rest } = thread;
    structure = rest;
    structureThreads.set(thread, structure);
  }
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
    thread:
      held !== undefined && previousProjection?.thread === projection.thread
        ? held.thread
        : toThreadStructureThread(projection.thread),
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
    } else if (previousProjection === null) {
      let projection = threadStructureByProjection.get(next.projection);
      if (projection === undefined) {
        projection = toThreadStructure(next.projection, null, undefined);
        threadStructureByProjection.set(next.projection, projection);
      }
      previous = { environmentId: next.environmentId, projection };
    } else if (!sameThreadStructure(previousProjection, next.projection)) {
      let projection = threadStructureByProjection.get(next.projection);
      if (projection === undefined) {
        projection = toThreadStructure(next.projection, previousProjection, previous?.projection);
        threadStructureByProjection.set(next.projection, projection);
      }
      previous = { environmentId: next.environmentId, projection };
    } else if (previous !== null && !threadStructureByProjection.has(next.projection)) {
      threadStructureByProjection.set(next.projection, previous.projection);
    }
    // Comparing the latest projection lets consecutive replacements bypass history scans.
    previousProjection = next?.projection ?? null;
    return previous;
  };
}

/**
 * Holds through tool starts and finishes, which replace only rows and execution nodes.
 * @public
 */
export function makeThreadOutlineSelector() {
  let previousStructure: ThreadStructure | null = null;
  let previous: EnvironmentThreadOutline | null = null;
  return (next: EnvironmentThreadStructure | null): EnvironmentThreadOutline | null => {
    if (next === null) {
      previousStructure = null;
      previous = null;
      return previous;
    }
    const structure = next.projection;
    if (structure === previousStructure) return previous;
    let same = previousStructure !== null;
    if (previousStructure !== null) {
      for (const key in structure) {
        if (key === "nodes" || key === "turnItems" || key === "visibleTurnItems") continue;
        if (
          structure[key as keyof ThreadStructure] !==
            previousStructure[key as keyof ThreadStructure] &&
          // The structure holds through streamed reply text, then takes its messages with the next tool call.
          !(
            key === "messages" &&
            sameProjectionArray(
              previousStructure.messages,
              structure.messages,
              sameMessageStructure,
            )
          )
        ) {
          same = false;
          break;
        }
      }
    }
    previousStructure = structure;
    if (!same) {
      let projection = threadOutlineByStructure.get(structure);
      if (projection === undefined) {
        const {
          nodes: _nodes,
          turnItems: _turnItems,
          visibleTurnItems: _visibleTurnItems,
          ...rest
        } = structure;
        projection = rest;
        threadOutlineByStructure.set(structure, projection);
      }
      previous = { environmentId: next.environmentId, projection };
    } else if (previous !== null && !threadOutlineByStructure.has(structure)) {
      threadOutlineByStructure.set(structure, previous.projection);
    }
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
      if (thread === null) {
        value = null;
      } else {
        if (usageLimitNoticeRowsByStructure.has(thread.projection)) {
          value = usageLimitNoticeRowsByStructure.get(thread.projection) ?? null;
        } else {
          value = deriveUsageLimitNoticeRows(thread.projection);
          usageLimitNoticeRowsByStructure.set(thread.projection, value);
        }
      }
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
  let previousProjection: OrchestrationV2ThreadProjection | null = null;
  let previousRows: OrchestrationV2ThreadProjection["visibleTurnItems"] | null = null;
  let previousNotice: UsageLimitNoticeRows | null = null;
  let previous = EMPTY_VISIBLE_TURN_ITEMS;
  return (
    projection: OrchestrationV2ThreadProjection,
    notice: UsageLimitNoticeRows | null,
  ): OrchestrationV2ThreadProjection["visibleTurnItems"] => {
    if (projection === previousProjection && notice === previousNotice) {
      return previous;
    }
    const cached = visibleTurnItemsByProjection.get(projection);
    if (cached !== undefined && cached.notice === notice) {
      previousProjection = projection;
      previousRows = null;
      previousNotice = notice;
      previous = cached.rows;
      return previous;
    }
    const rows = projectQuestionHistory(projection);
    previousProjection = projection;
    if (rows !== previousRows || notice !== previousNotice) {
      previousRows = rows;
      previousNotice = notice;
      previous = withoutUsageLimitNoticeRows(rows, notice);
    }
    visibleTurnItemsByProjection.set(projection, { notice, rows: previous });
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
      let rows = quietVisibleTurnItemsByStructure.get(thread.projection);
      if (rows === undefined) {
        rows = projectQuestionHistory(thread.projection);
        quietVisibleTurnItemsByStructure.set(thread.projection, rows);
      }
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
      if (structure === null) {
        stopRequested = false;
      } else {
        let cachedStop = stopRequestedByStructure.get(structure.projection);
        if (cachedStop === undefined) {
          cachedStop = runStopRequested(
            structure.projection,
            resolveActiveThreadRun(structure.projection)?.id,
          );
          stopRequestedByStructure.set(structure.projection, cachedStop);
        }
        stopRequested = cachedStop;
      }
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
      let next = queueWorkflowByProjection.get(projection);
      if (next === undefined) {
        next = deriveThreadQueueWorkflowState(projection);
        queueWorkflowByProjection.set(projection, next);
      }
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
      let next: RunStopPresentation | null;
      if (runStopByProjection.has(projection)) {
        next = runStopByProjection.get(projection) ?? null;
      } else {
        next = presentRunStop(previous);
        runStopByProjection.set(projection, next);
      }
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
      let cached = queuedCountByProjection.get(projection);
      if (cached === undefined) {
        cached = getUserQueuedThreadRuns(previous).length;
        queuedCountByProjection.set(projection, cached);
      }
      count = cached;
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

const NO_WORKFLOW_AGENTS: WorkflowAgentCounts = new Map();

/** Holds its value until a count changes, so a workflow's progress does not rebuild timelines. */
function makeWorkflowAgentCountsSelector() {
  let subagents: SubagentsSource["subagents"] | null = null;
  let value = NO_WORKFLOW_AGENTS;
  return (source: SubagentsSource | null): WorkflowAgentCounts => {
    if (source === null) {
      subagents = null;
      value = NO_WORKFLOW_AGENTS;
    } else if (source.subagents !== subagents) {
      subagents = source.subagents;
      const next = deriveWorkflowAgentCounts(subagents);
      if (changedWorkflowAgents(value, next).size > 0) value = next;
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
      const cached = checkpointSummariesByCheckpoints.get(checkpoints);
      const next =
        cached !== undefined &&
        cached.checkpointScopes === checkpointScopes &&
        cached.messages === messages
          ? cached.value
          : (() => {
              const computed = deriveThreadCheckpointSummaries({
                checkpoints,
                checkpointScopes,
                messages,
              });
              checkpointSummariesByCheckpoints.set(checkpoints, {
                checkpointScopes,
                messages,
                value: computed,
              });
              return computed;
            })();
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
  let pendingIds: ReadonlySet<string> = new Set<string>();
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
    if (previous === null) {
      const cached = pendingRequestsByProjection.get(projection);
      if (cached !== undefined) {
        previousSourceRequests = projection.runtimeRequests;
        previousSourceTurnItems = projection.turnItems;
        pendingRequests = cached.pendingRequests;
        pendingIds = cached.pendingIds;
        previous = { runtimeRequests: cached.pendingRequests, turnItems: cached.turnItems };
        value = cached.value;
        return value;
      }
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
    if (value !== null) {
      pendingRequestsByProjection.set(projection, {
        pendingRequests,
        pendingIds,
        turnItems,
        value,
      });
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

  const threadOutlineAtomFamily = Atom.family((key: string) => {
    const select = makeThreadOutlineSelector();
    return Atom.make((get) => select(get(quietThreadAtomFamily(key)))).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`environment-thread-outline:${key}`),
    );
  });

  // Computed only while read, and held while equal: a screen that reads the run's status from
  // the rows renders when that status changes, not on each tool start and finish.
  const selectedFamily = <S>(
    label: string,
    read: (get: <V>(atom: Atom.Atom<V>) => V, key: string) => S,
  ) => {
    const families = new WeakMap<object, (key: string) => Atom.Atom<unknown>>();
    return <A>(ref: ScopedThreadRef, select: (value: S) => A): Atom.Atom<A> => {
      let family = families.get(select);
      if (family === undefined) {
        family = Atom.family((key: string) =>
          Atom.make((get) => select(read(get, key))).pipe(
            Atom.withEquality(sameData),
            Atom.setIdleTTL(0),
            Atom.withLabel(`${label}:${select.name}:${key}`),
          ),
        );
        families.set(select, family);
      }
      return family(threadKey(ref)) as Atom.Atom<A>;
    };
  };
  const structureValueAtom = selectedFamily(
    "environment-thread-structure-value",
    (get, key) => get(quietThreadAtomFamily(key))?.projection ?? null,
  );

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

  const quietVisibleTurnItemsValueAtom = selectedFamily(
    "environment-quiet-thread-visible-turn-items-value",
    (get, key) => get(quietVisibleTurnItemsAtomFamily(key)),
  );

  const latestForkTargetAtomFamily = Atom.family((key: string) => {
    const { environmentId, threadId } = parseThreadKey(key);
    return Atom.make((get) => {
      const current = get(quietThreadAtomFamily(key))?.projection;
      const activeRun = current ? resolveActiveThreadRun(current) : null;
      if (activeRun && !canForkFromRun(activeRun)) return null;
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
      const source =
        sourceThreadId === threadId
          ? current
          : get(quietThreadAtomFamily(threadKey({ environmentId, threadId: sourceThreadId })))
              ?.projection;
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
  const runStopAtomFamily = structureFamily("environment-thread-run-stop", makeRunStopSelector);
  const queuedCountAtomFamily = stateFamily(
    "environment-thread-queue-count",
    makeQueuedCountSelector,
  );
  const subagentsSourceAtomFamily = stateFamily(
    "environment-thread-subagents-source",
    makeSubagentsSourceSelector,
  );
  const workflowAgentCountsAtomFamily = Atom.family((key: string) => {
    const select = makeWorkflowAgentCountsSelector();
    return Atom.make((get) => select(get(subagentsSourceAtomFamily(key)))).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`environment-thread-workflow-agent-counts:${key}`),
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
  const catchingUpAtomFamily = Atom.family((key: string) =>
    Atom.make((get) => isThreadCatchingUp(get(threadStateValueAtomFamily(key)))).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`environment-thread-catching-up:${key}`),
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
    updatedAtAtom: (ref: ScopedThreadRef) => updatedAtAtomFamily(threadKey(ref)),
    lastVisitedAtAtom: (ref: ScopedThreadRef) => lastVisitedAtAtomFamily(threadKey(ref)),
    pendingRequestsAtom: (ref: ScopedThreadRef) => pendingRequestsAtomFamily(threadKey(ref)),
    queueWorkflowAtom: (ref: ScopedThreadRef) => queueWorkflowAtomFamily(threadKey(ref)),
    queuedCountAtom: (ref: ScopedThreadRef) => queuedCountAtomFamily(threadKey(ref)),
    runStopAtom: (ref: ScopedThreadRef) => runStopAtomFamily(threadKey(ref)),
    subagentsSourceAtom: (ref: ScopedThreadRef) => subagentsSourceAtomFamily(threadKey(ref)),
    workflowAgentCountsAtom: (ref: ScopedThreadRef) =>
      workflowAgentCountsAtomFamily(threadKey(ref)),
    checkpointSummariesAtom: (ref: ScopedThreadRef) =>
      checkpointSummariesAtomFamily(threadKey(ref)),
    stateAtom: (ref: ScopedThreadRef) => threadStateValueAtomFamily(threadKey(ref)),
    threadAtom: (ref: ScopedThreadRef) => threadAtomFamily(threadKey(ref)),
    latestForkTargetAtom: (ref: ScopedThreadRef | null) =>
      ref === null ? NO_FORK : latestForkTargetAtomFamily(threadKey(ref)),
    quietThreadAtom: (ref: ScopedThreadRef) => quietThreadAtomFamily(threadKey(ref)),
    threadOutlineAtom: (ref: ScopedThreadRef) => threadOutlineAtomFamily(threadKey(ref)),
    /**
     * `select(structure)`, held while it stays equal by content. `select` must keep its identity
     * between reads (a module-level function, or one memoized on its inputs) and return a small
     * value: the result is compared on each structure change.
     */
    structureValueAtom,
    /** As `structureValueAtom`, over the rows `quietVisibleTurnItemsAtom` publishes. */
    quietVisibleTurnItemsValueAtom,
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
    catchingUpAtom: (ref: ScopedThreadRef) => catchingUpAtomFamily(threadKey(ref)),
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
