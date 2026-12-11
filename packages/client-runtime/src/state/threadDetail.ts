import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ThreadProjection,
  ScopedThreadRef,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { sameData } from "./sameData.ts";

import {
  deriveThreadQueueWorkflowState,
  getUserQueuedThreadRuns,
  resolveActiveThreadRun,
  runStopRequested,
  type ThreadQueueWorkflowState,
} from "./threadWorkflows.ts";
import { deriveThreadTurnSubagents, type ThreadTurnSubagents } from "./threadSubagents.ts";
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
  EnvironmentThreadStructure,
  ThreadStructure,
  ThreadStructureThread,
  ThreadStructureTurnItem,
  ThreadStructureVisibleTurnItem,
} from "./models.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE, type EnvironmentThreadState } from "./threadState.ts";
import {
  createQuestionHistoryProjector,
  derivePendingThreadRequests,
  type PendingThreadRequests,
} from "./threadRequests.ts";
import { arrayElementsEqual, parseThreadKey, threadKey } from "./entities.ts";
import { getProjectionArrayReplacementIndex } from "./orchestrationV2Projection.ts";

const EMPTY_VISIBLE_TURN_ITEMS: OrchestrationV2ThreadProjection["visibleTurnItems"] = Object.freeze(
  [],
);
const EMPTY_THREAD_STRUCTURE_TURN_ITEMS: ReadonlyArray<ThreadStructureVisibleTurnItem> =
  Object.freeze([]);
const EMPTY_CHECKPOINT_SUMMARIES: ReadonlyArray<ThreadCheckpointSummary> = Object.freeze([]);

const workspaceMutationIdCache = new WeakMap<
  ReadonlyArray<ThreadStructureVisibleTurnItem>,
  { readonly checkpointKey: string | null; readonly value: string | null }
>();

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
  const cached = workspaceMutationIdCache.get(visibleTurnItems);
  if (cached !== undefined && cached.checkpointKey === latestCheckpointCompletedAt) {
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
  workspaceMutationIdCache.set(visibleTurnItems, {
    checkpointKey: latestCheckpointCompletedAt,
    value,
  });
  return value;
}

type TurnItem = OrchestrationV2ThreadProjection["turnItems"][number];
type VisibleTurnItem = OrchestrationV2ThreadProjection["visibleTurnItems"][number];
type AppThread = OrchestrationV2ThreadProjection["thread"];

// Items are stripped once each: unchanged items keep their identity across
// structure changes, which the incremental timeline relies on.
const structureTurnItems = new WeakMap<TurnItem, ThreadStructureTurnItem>();
const structureVisibleTurnItems = new WeakMap<VisibleTurnItem, ThreadStructureVisibleTurnItem>();
const structureTurnItemArrays = new WeakMap<
  OrchestrationV2ThreadProjection["turnItems"],
  ReadonlyArray<ThreadStructureTurnItem>
>();
const structureVisibleTurnItemArrays = new WeakMap<
  OrchestrationV2ThreadProjection["visibleTurnItems"],
  ReadonlyArray<ThreadStructureVisibleTurnItem>
>();
const threadStructureMemo = new WeakMap<OrchestrationV2ThreadProjection, ThreadStructure>();
const usageLimitNoticeMemo = new WeakMap<ThreadStructure, UsageLimitNoticeRows | null>();
const resolvedQuestionAnswersMemo = new WeakMap<
  OrchestrationV2ThreadProjection["runtimeRequests"],
  boolean
>();
const hasPendingRuntimeRequestsMemo = new WeakMap<
  OrchestrationV2ThreadProjection["runtimeRequests"],
  boolean
>();
const projectedLiveQuestionRowsMemo = new WeakMap<
  OrchestrationV2ThreadProjection["visibleTurnItems"],
  WeakMap<
    OrchestrationV2ThreadProjection["runtimeRequests"],
    OrchestrationV2ThreadProjection["visibleTurnItems"]
  >
>();
const projectedQuietQuestionRowsMemo = new WeakMap<
  ReadonlyArray<ThreadStructureVisibleTurnItem>,
  WeakMap<
    OrchestrationV2ThreadProjection["runtimeRequests"],
    ReadonlyArray<ThreadStructureVisibleTurnItem>
  >
>();
const activeRunStopRequestedMemo = new WeakMap<ThreadStructure, boolean>();
const runStopMemo = new WeakMap<
  OrchestrationV2ThreadProjection["turnItems"],
  WeakMap<OrchestrationV2ThreadProjection["runs"], RunStopPresentation | null>
>();
const queuedCountMemo = new WeakMap<
  OrchestrationV2ThreadProjection["runs"],
  WeakMap<OrchestrationV2ThreadProjection["messages"], number>
>();
const turnSubagentsMemo = new WeakMap<
  OrchestrationV2ThreadProjection["subagents"],
  WeakMap<OrchestrationV2ThreadProjection["runs"], ThreadTurnSubagents | null>
>();
const checkpointSummariesMemo = new WeakMap<
  OrchestrationV2ThreadProjection["messages"],
  WeakMap<
    OrchestrationV2ThreadProjection["checkpoints"],
    WeakMap<
      OrchestrationV2ThreadProjection["checkpointScopes"],
      ReadonlyArray<ThreadCheckpointSummary>
    >
  >
>();
interface PendingRequestsMemoEntry {
  readonly runtimeRequests: OrchestrationV2ThreadProjection["runtimeRequests"];
  readonly turnItems: OrchestrationV2ThreadProjection["turnItems"];
  readonly value: PendingThreadRequests;
}
const pendingRequestsMemo = new WeakMap<
  OrchestrationV2ThreadProjection["turnItems"],
  WeakMap<OrchestrationV2ThreadProjection["runtimeRequests"], PendingRequestsMemoEntry>
>();
const queueWorkflowMemo = new WeakMap<OrchestrationV2ThreadProjection, ThreadQueueWorkflowState>();
const EMPTY_PENDING_THREAD_REQUESTS: PendingThreadRequests = Object.freeze({
  approvals: Object.freeze([]),
  userInputs: Object.freeze([]),
});
const EMPTY_PENDING_PREVIOUS: Pick<
  OrchestrationV2ThreadProjection,
  "runtimeRequests" | "turnItems"
> = Object.freeze({
  runtimeRequests: Object.freeze([]),
  turnItems: Object.freeze([]),
});

function hasResolvedQuestionAnswers(
  requests: OrchestrationV2ThreadProjection["runtimeRequests"],
): boolean {
  const cached = resolvedQuestionAnswersMemo.get(requests);
  if (cached !== undefined) return cached;
  const result = requests.some(
    (request) => request.status === "resolved" && request.answers !== undefined,
  );
  resolvedQuestionAnswersMemo.set(requests, result);
  return result;
}

function hasPendingRuntimeRequests(
  requests: OrchestrationV2ThreadProjection["runtimeRequests"],
): boolean {
  const cached = hasPendingRuntimeRequestsMemo.get(requests);
  if (cached !== undefined) return cached;
  const result = requests.some((request) => request.status === "pending");
  hasPendingRuntimeRequestsMemo.set(requests, result);
  return result;
}

function memoizedActiveRunStopRequested(projection: ThreadStructure): boolean {
  const cached = activeRunStopRequestedMemo.get(projection);
  if (cached !== undefined) return cached;
  const result = runStopRequested(projection, resolveActiveThreadRun(projection)?.id);
  activeRunStopRequestedMemo.set(projection, result);
  return result;
}

function memoizedPresentRunStop(
  runs: OrchestrationV2ThreadProjection["runs"],
  turnItems: OrchestrationV2ThreadProjection["turnItems"],
): RunStopPresentation | null {
  let byRuns = runStopMemo.get(turnItems);
  if (byRuns !== undefined && byRuns.has(runs)) {
    return byRuns.get(runs) ?? null;
  }
  const value = presentRunStop({ runs, turnItems });
  if (byRuns === undefined) {
    byRuns = new WeakMap();
    runStopMemo.set(turnItems, byRuns);
  }
  byRuns.set(runs, value);
  return value;
}

function memoizedCheckpointSummaries(
  checkpoints: OrchestrationV2ThreadProjection["checkpoints"],
  checkpointScopes: OrchestrationV2ThreadProjection["checkpointScopes"],
  messages: OrchestrationV2ThreadProjection["messages"],
): ReadonlyArray<ThreadCheckpointSummary> {
  let byCheckpoints = checkpointSummariesMemo.get(messages);
  let byScopes = byCheckpoints?.get(checkpoints);
  const cached = byScopes?.get(checkpointScopes);
  if (cached !== undefined) return cached;
  const value = deriveThreadCheckpointSummaries({ checkpoints, checkpointScopes, messages });
  if (byCheckpoints === undefined) {
    byCheckpoints = new WeakMap();
    checkpointSummariesMemo.set(messages, byCheckpoints);
  }
  if (byScopes === undefined) {
    byScopes = new WeakMap();
    byCheckpoints.set(checkpoints, byScopes);
  }
  byScopes.set(checkpointScopes, value);
  return value;
}

function memoizedUsageLimitNoticeRows(projection: ThreadStructure): UsageLimitNoticeRows | null {
  if (usageLimitNoticeMemo.has(projection)) {
    return usageLimitNoticeMemo.get(projection) ?? null;
  }
  const value = deriveUsageLimitNoticeRows(projection);
  usageLimitNoticeMemo.set(projection, value);
  return value;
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
  const {
    updatedAt: _updatedAt,
    lastVisitedAt: _lastVisitedAt,
    opens: _opens,
    ...structure
  } = thread;
  return structure;
}

function toThreadStructure(projection: OrchestrationV2ThreadProjection): ThreadStructure {
  const cached = threadStructureMemo.get(projection);
  if (cached !== undefined) return cached;
  let turnItems = structureTurnItemArrays.get(projection.turnItems);
  if (turnItems === undefined) {
    turnItems = projection.turnItems.map(toThreadStructureTurnItem);
    structureTurnItemArrays.set(projection.turnItems, turnItems);
  }
  let visibleTurnItems = structureVisibleTurnItemArrays.get(projection.visibleTurnItems);
  if (visibleTurnItems === undefined) {
    visibleTurnItems = projection.visibleTurnItems.map(toThreadStructureVisibleTurnItem);
    structureVisibleTurnItemArrays.set(projection.visibleTurnItems, visibleTurnItems);
  }
  const { updatedAt: _updatedAt, ...structure } = projection;
  const result: ThreadStructure = {
    ...structure,
    thread: toThreadStructureThread(projection.thread),
    turnItems,
    visibleTurnItems,
  };
  threadStructureMemo.set(projection, result);
  return result;
}

// Overlays previous's structure on next, so the fields the strip functions
// remove are exactly the ones ignored here.
function sameApartFromStripped<T extends object>(
  same: (left: T, right: T) => boolean,
  previous: T,
  previousStructure: object,
  next: T,
): boolean {
  return (
    Object.keys(previous).length === Object.keys(next).length &&
    same(Object.assign({}, next, previousStructure), next)
  );
}

function sameTurnItemStructure(previous: TurnItem, next: TurnItem): boolean {
  if (previous === next) return true;
  const structure = toThreadStructureTurnItem(previous);
  if (previous.id !== next.id || previous.type !== next.type || structure === previous) {
    return false;
  }
  return sameApartFromStripped(sameData, previous, structure, next);
}

// A streaming reply's text also lands on its message; readers of that text read the live thread.
function sameMessageStructure(
  previous: OrchestrationV2ConversationMessage,
  next: OrchestrationV2ConversationMessage,
): boolean {
  if (previous === next) return true;
  if (!previous.streaming || !next.streaming || previous.id !== next.id) return false;
  const { text: _text, updatedAt: _updatedAt, ...structure } = previous;
  return sameApartFromStripped(sameData, previous, structure, next);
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
  return previous.every((item, index) => same(item, next[index]!));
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
        (before.item.text.trim().length === 0) === (after.item.text.trim().length === 0) &&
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
  for (const key of Object.keys(next) as Array<keyof OrchestrationV2ThreadProjection>) {
    if (
      key === "thread" ||
      key === "messages" ||
      key === "turnItems" ||
      key === "visibleTurnItems" ||
      key === "updatedAt"
    ) {
      continue;
    }
    if (previous[key] !== next[key]) return false;
  }
  if (
    previous.thread !== next.thread &&
    !sameApartFromStripped(
      sameData,
      previous.thread,
      toThreadStructureThread(previous.thread),
      next.thread,
    )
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

type QuestionHistoryProjector<Row extends ThreadStructureVisibleTurnItem> = (projection: {
  readonly visibleTurnItems: ReadonlyArray<Row>;
  readonly runtimeRequests: OrchestrationV2ThreadProjection["runtimeRequests"];
}) => ReadonlyArray<Row>;

interface ThreadDetailMemoBox {
  threadProjection: OrchestrationV2ThreadProjection | null;
  threadValue: EnvironmentThread | null;
  quietProjection: OrchestrationV2ThreadProjection | null;
  quietValue: EnvironmentThreadStructure | null;
  usageLimitThread: EnvironmentThreadStructure | null;
  usageLimitValue: UsageLimitNoticeRows | null;
  liveQuestionProjector: QuestionHistoryProjector<VisibleTurnItem> | null;
  quietQuestionProjector: QuestionHistoryProjector<ThreadStructureVisibleTurnItem> | null;
  visibleRows: OrchestrationV2ThreadProjection["visibleTurnItems"] | null;
  visibleNotice: UsageLimitNoticeRows | null;
  visibleValue: OrchestrationV2ThreadProjection["visibleTurnItems"];
  timelineValue: OrchestrationV2ThreadProjection["visibleTurnItems"];
  queuePrevious: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "messages" | "providerThreads" | "providerSessions" | "providerTurns"
  > | null;
  queuePreviousStopRequested: boolean;
  queuePreviousStructure: EnvironmentThreadStructure | null;
  queueStopRequested: boolean;
  queueValue: ThreadQueueWorkflowState | null;
  runStopPrevious: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems"> | null;
  runStopValue: RunStopPresentation | null;
  queuedCountPrevious: Pick<OrchestrationV2ThreadProjection, "runs" | "messages"> | null;
  queuedCountValue: number;
  subagentsSourcePrevious: Pick<OrchestrationV2ThreadProjection, "runs" | "subagents"> | null;
  turnSubagentsPrevious: Pick<OrchestrationV2ThreadProjection, "runs" | "subagents"> | null;
  turnSubagentsValue: ThreadTurnSubagents | null;
  checkpointSummariesPrevious: Pick<
    OrchestrationV2ThreadProjection,
    "checkpoints" | "checkpointScopes" | "messages"
  > | null;
  checkpointSummariesValue: ReadonlyArray<ThreadCheckpointSummary>;
  pendingRequestsPrevious: Pick<
    OrchestrationV2ThreadProjection,
    "runtimeRequests" | "turnItems"
  > | null;
  pendingRequestsValue: PendingThreadRequests | null;
}

function createThreadDetailMemoBox(): ThreadDetailMemoBox {
  return {
    threadProjection: null,
    threadValue: null,
    quietProjection: null,
    quietValue: null,
    usageLimitThread: null,
    usageLimitValue: null,
    liveQuestionProjector: null,
    quietQuestionProjector: null,
    visibleRows: null,
    visibleNotice: null,
    visibleValue: EMPTY_VISIBLE_TURN_ITEMS,
    timelineValue: EMPTY_VISIBLE_TURN_ITEMS,
    queuePrevious: null,
    queuePreviousStopRequested: false,
    queuePreviousStructure: null,
    queueStopRequested: false,
    queueValue: null,
    runStopPrevious: null,
    runStopValue: null,
    queuedCountPrevious: null,
    queuedCountValue: 0,
    subagentsSourcePrevious: null,
    turnSubagentsPrevious: null,
    turnSubagentsValue: null,
    checkpointSummariesPrevious: null,
    checkpointSummariesValue: EMPTY_CHECKPOINT_SUMMARIES,
    pendingRequestsPrevious: null,
    pendingRequestsValue: null,
  };
}

function clearThreadDetailMemoBox(box: ThreadDetailMemoBox): void {
  box.threadProjection = null;
  box.threadValue = null;
  box.quietProjection = null;
  box.quietValue = null;
  box.usageLimitThread = null;
  box.usageLimitValue = null;
  box.liveQuestionProjector = null;
  box.quietQuestionProjector = null;
  box.visibleRows = null;
  box.visibleNotice = null;
  box.visibleValue = EMPTY_VISIBLE_TURN_ITEMS;
  box.timelineValue = EMPTY_VISIBLE_TURN_ITEMS;
  box.queuePrevious = null;
  box.queuePreviousStopRequested = false;
  box.queuePreviousStructure = null;
  box.queueStopRequested = false;
  box.queueValue = null;
  box.runStopPrevious = null;
  box.runStopValue = null;
  box.queuedCountPrevious = null;
  box.queuedCountValue = 0;
  box.subagentsSourcePrevious = null;
  box.turnSubagentsPrevious = null;
  box.turnSubagentsValue = null;
  box.checkpointSummariesPrevious = null;
  box.checkpointSummariesValue = EMPTY_CHECKPOINT_SUMMARIES;
  box.pendingRequestsPrevious = null;
  box.pendingRequestsValue = null;
}

export function createEnvironmentThreadDetailAtoms<E>(
  threadStateAtom: (
    environmentId: ScopedThreadRef["environmentId"],
    threadId: ScopedThreadRef["threadId"],
  ) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentThreadState, E>>,
  peekRetainedState?: (
    environmentId: ScopedThreadRef["environmentId"],
    threadId: ScopedThreadRef["threadId"],
  ) => EnvironmentThreadState | undefined,
) {
  // Zero-dependency memo box per thread so derived atoms hold no closure references to projections
  // once unmounted; WeakMap entries keyed by evicted projections can then GC immediately.
  const detailCacheAtomFamily = Atom.family((key: string) =>
    Atom.make((get): ThreadDetailMemoBox => {
      const box = createThreadDetailMemoBox();
      get.addFinalizer(() => clearThreadDetailMemoBox(box));
      return box;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-detail-cache:${key}`)),
  );

  const threadStateValueAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get) => {
      const result = get(threadStateAtom(ref.environmentId, ref.threadId));
      if (AsyncResult.isSuccess(result)) {
        if (result.value !== EMPTY_ENVIRONMENT_THREAD_STATE || !result.waiting) {
          return result.value;
        }
        return peekRetainedState?.(ref.environmentId, ref.threadId) ?? result.value;
      }
      if (AsyncResult.isInitial(result)) {
        return (
          peekRetainedState?.(ref.environmentId, ref.threadId) ?? EMPTY_ENVIRONMENT_THREAD_STATE
        );
      }
      return AsyncResult.getOrElse(result, () => EMPTY_ENVIRONMENT_THREAD_STATE);
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-state-value:${key}`));
  });

  const threadAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get) => {
      const cache = get(detailCacheAtomFamily(key));
      const projection = Option.getOrNull(get(threadStateValueAtomFamily(key)).data);
      if (projection === cache.threadProjection) return cache.threadValue;
      cache.threadProjection = projection;
      cache.threadValue =
        projection === null ? null : { environmentId: ref.environmentId, projection };
      return cache.threadValue;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread:${key}`));
  });

  // Streamed assistant and reasoning text replaces an item several times a
  // second. Readers of the thread's structure (runs, requests, which items
  // exist and their status) keep the previous value through those updates.
  const quietThreadAtomFamily = Atom.family((key: string) =>
    Atom.make((get) => {
      const cache = get(detailCacheAtomFamily(key));
      const next = get(threadAtomFamily(key));
      if (next === null) {
        cache.quietProjection = null;
        cache.quietValue = null;
      } else if (
        cache.quietProjection === null ||
        !sameThreadStructure(cache.quietProjection, next.projection)
      ) {
        cache.quietValue = {
          environmentId: next.environmentId,
          projection: toThreadStructure(next.projection),
        };
      }
      // Comparing the latest projection lets consecutive replacements bypass history scans.
      cache.quietProjection = next?.projection ?? null;
      return cache.quietValue;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-quiet-thread:${key}`)),
  );

  // Read from the structure so streamed text does not rescan runs and turn items.
  const usageLimitNoticeRowsAtomFamily = Atom.family((key: string) =>
    Atom.make((get) => {
      const cache = get(detailCacheAtomFamily(key));
      const thread = get(quietThreadAtomFamily(key));
      if (thread !== cache.usageLimitThread) {
        cache.usageLimitThread = thread;
        cache.usageLimitValue =
          thread === null ? null : memoizedUsageLimitNoticeRows(thread.projection);
      }
      return cache.usageLimitValue;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-usage-limit-notice:${key}`)),
  );

  // Presentation only: the projection keeps every row for other readers.
  const visibleTurnItemsAtomFamily = Atom.family((key: string) =>
    Atom.make((get): OrchestrationV2ThreadProjection["visibleTurnItems"] => {
      const cache = get(detailCacheAtomFamily(key));
      const projection = Option.getOrNull(get(threadStateValueAtomFamily(key)).data);
      if (projection === null) {
        cache.visibleRows = null;
        cache.visibleNotice = null;
        cache.visibleValue = EMPTY_VISIBLE_TURN_ITEMS;
        return EMPTY_VISIBLE_TURN_ITEMS;
      }
      let rows: OrchestrationV2ThreadProjection["visibleTurnItems"];
      if (!hasResolvedQuestionAnswers(projection.runtimeRequests)) {
        rows = projection.visibleTurnItems;
      } else {
        let byRequests = projectedLiveQuestionRowsMemo.get(projection.visibleTurnItems);
        const cachedRows = byRequests?.get(projection.runtimeRequests);
        if (cachedRows !== undefined) {
          rows = cachedRows;
        } else {
          const projectQuestionHistory =
            cache.liveQuestionProjector ??
            (cache.liveQuestionProjector = createQuestionHistoryProjector());
          rows = projectQuestionHistory(projection);
          if (byRequests === undefined) {
            byRequests = new WeakMap();
            projectedLiveQuestionRowsMemo.set(projection.visibleTurnItems, byRequests);
          }
          byRequests.set(projection.runtimeRequests, rows);
        }
      }
      const notice = get(usageLimitNoticeRowsAtomFamily(key));
      if (rows !== cache.visibleRows || notice !== cache.visibleNotice) {
        cache.visibleRows = rows;
        cache.visibleNotice = notice;
        cache.visibleValue = withoutUsageLimitNoticeRows(rows, notice);
      }
      return cache.visibleValue;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-visible-turn-items:${key}`)),
  );

  const quietVisibleTurnItemsAtomFamily = Atom.family((key: string) =>
    Atom.make((get) => {
      const cache = get(detailCacheAtomFamily(key));
      const thread = get(quietThreadAtomFamily(key));
      if (thread === null) return EMPTY_THREAD_STRUCTURE_TURN_ITEMS;
      if (!hasResolvedQuestionAnswers(thread.projection.runtimeRequests)) {
        return thread.projection.visibleTurnItems;
      }
      let byRequests = projectedQuietQuestionRowsMemo.get(thread.projection.visibleTurnItems);
      const cachedRows = byRequests?.get(thread.projection.runtimeRequests);
      if (cachedRows !== undefined) return cachedRows;
      const projectQuestionHistory =
        cache.quietQuestionProjector ??
        (cache.quietQuestionProjector =
          createQuestionHistoryProjector<ThreadStructureVisibleTurnItem>());
      const rows = projectQuestionHistory(thread.projection);
      if (byRequests === undefined) {
        byRequests = new WeakMap();
        projectedQuietQuestionRowsMemo.set(thread.projection.visibleTurnItems, byRequests);
      }
      byRequests.set(thread.projection.runtimeRequests, rows);
      return rows;
    }).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`environment-quiet-thread-visible-turn-items:${key}`),
    ),
  );

  // Holds while only streamed assistant text moves, so the timeline re-renders on structure;
  // each streaming message reads its text through assistantMessageTextAtom.
  const timelineVisibleTurnItemsAtomFamily = Atom.family((key: string) =>
    Atom.make((get) => {
      const cache = get(detailCacheAtomFamily(key));
      const next = get(visibleTurnItemsAtomFamily(key));
      if (!sameApartFromStreamedAssistantText(cache.timelineValue, next)) {
        cache.timelineValue = next;
      }
      return cache.timelineValue;
    }).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`environment-thread-timeline-visible-turn-items:${key}`),
    ),
  );

  const assistantMessageTextAtomFamily = Atom.family((key: string) => {
    const separator = key.lastIndexOf("\u0000");
    const thread = key.slice(0, separator);
    const itemId = key.slice(separator + 1);
    let lastIndex = -1;
    return Atom.make((get) => {
      const rows = get(visibleTurnItemsAtomFamily(thread));
      if (lastIndex >= 0 && lastIndex < rows.length) {
        const candidate = rows[lastIndex]!.item;
        if (candidate.id === itemId) {
          return candidate.type === "assistant_message" ? candidate.text : null;
        }
      }
      // Visible and streaming messages sit near the end of long threads; scan backwards.
      for (let index = rows.length - 1; index >= 0; index -= 1) {
        const item = rows[index]!.item;
        if (item.id === itemId) {
          lastIndex = index;
          return item.type === "assistant_message" ? item.text : null;
        }
      }
      lastIndex = -1;
      return null;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-assistant-message-text:${key}`));
  });

  const queueWorkflowAtomFamily = Atom.family((key: string) =>
    Atom.make((get) => {
      const cache = get(detailCacheAtomFamily(key));
      const projection = Option.getOrNull(get(threadStateValueAtomFamily(key)).data);
      // The structure holds through streamed text, so Stop is checked without a scan per chunk.
      const structure = get(quietThreadAtomFamily(key));
      if (structure !== cache.queuePreviousStructure) {
        cache.queuePreviousStructure = structure;
        cache.queueStopRequested =
          structure !== null && memoizedActiveRunStopRequested(structure.projection);
      }
      if (projection === null) {
        cache.queuePrevious = null;
        cache.queueValue = null;
      } else if (
        cache.queuePrevious === null ||
        cache.queueStopRequested !== cache.queuePreviousStopRequested ||
        projection.thread !== cache.queuePrevious.thread ||
        projection.runs !== cache.queuePrevious.runs ||
        (projection.messages !== cache.queuePrevious.messages &&
          !sameProjectionArray(
            cache.queuePrevious.messages,
            projection.messages,
            sameMessageStructure,
          )) ||
        projection.providerThreads !== cache.queuePrevious.providerThreads ||
        projection.providerSessions !== cache.queuePrevious.providerSessions ||
        projection.providerTurns !== cache.queuePrevious.providerTurns
      ) {
        let next = queueWorkflowMemo.get(projection);
        if (next === undefined) {
          next = deriveThreadQueueWorkflowState(projection);
          queueWorkflowMemo.set(projection, next);
        }
        if (cache.queueValue === null || !queueWorkflowStatesEqual(cache.queueValue, next)) {
          cache.queueValue = next;
        }
        const { thread, runs, messages, providerThreads, providerSessions, providerTurns } =
          projection;
        cache.queuePrevious = {
          thread,
          runs,
          messages,
          providerThreads,
          providerSessions,
          providerTurns,
        };
        cache.queuePreviousStopRequested = cache.queueStopRequested;
      } else if (projection.messages !== cache.queuePrevious.messages) {
        cache.queuePrevious = { ...cache.queuePrevious, messages: projection.messages };
      }
      return cache.queueValue;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-queue:${key}`)),
  );
  const runStopAtomFamily = Atom.family((key: string) =>
    Atom.make((get) => {
      const cache = get(detailCacheAtomFamily(key));
      const projection = Option.getOrNull(get(threadStateValueAtomFamily(key)).data);
      if (projection === null) {
        cache.runStopPrevious = null;
        cache.runStopValue = null;
      } else if (
        projection.runs !== cache.runStopPrevious?.runs ||
        projection.turnItems !== cache.runStopPrevious?.turnItems
      ) {
        const { runs, turnItems } = projection;
        cache.runStopPrevious = { runs, turnItems };
        const next = memoizedPresentRunStop(runs, turnItems);
        if (
          next?.state !== cache.runStopValue?.state ||
          next?.runId !== cache.runStopValue?.runId ||
          next?.requestedAt !== cache.runStopValue?.requestedAt ||
          next?.background !== cache.runStopValue?.background
        ) {
          cache.runStopValue = next;
        }
      }
      return cache.runStopValue;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-run-stop:${key}`)),
  );
  const queuedCountAtomFamily = Atom.family((key: string) =>
    Atom.make((get) => {
      const cache = get(detailCacheAtomFamily(key));
      const projection = Option.getOrNull(get(threadStateValueAtomFamily(key)).data);
      if (projection === null) {
        cache.queuedCountPrevious = null;
        cache.queuedCountValue = 0;
      } else if (
        cache.queuedCountPrevious === null ||
        projection.runs !== cache.queuedCountPrevious.runs ||
        (projection.messages !== cache.queuedCountPrevious.messages &&
          !sameProjectionArray(
            cache.queuedCountPrevious.messages,
            projection.messages,
            sameMessageStructure,
          ))
      ) {
        const { runs, messages } = projection;
        cache.queuedCountPrevious = { runs, messages };
        let byMessages = queuedCountMemo.get(runs);
        const cached = byMessages?.get(messages);
        if (cached !== undefined) {
          cache.queuedCountValue = cached;
        } else {
          cache.queuedCountValue = getUserQueuedThreadRuns(cache.queuedCountPrevious).length;
          if (byMessages === undefined) {
            byMessages = new WeakMap();
            queuedCountMemo.set(runs, byMessages);
          }
          byMessages.set(messages, cache.queuedCountValue);
        }
      } else if (projection.messages !== cache.queuedCountPrevious.messages) {
        cache.queuedCountPrevious = { ...cache.queuedCountPrevious, messages: projection.messages };
      }
      return cache.queuedCountValue;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-queue-count:${key}`)),
  );

  const subagentsSourceAtomFamily = Atom.family((key: string) =>
    Atom.make((get) => {
      const cache = get(detailCacheAtomFamily(key));
      const projection = Option.getOrNull(get(threadStateValueAtomFamily(key)).data);
      if (projection === null) {
        cache.subagentsSourcePrevious = null;
      } else if (
        projection.runs !== cache.subagentsSourcePrevious?.runs ||
        projection.subagents !== cache.subagentsSourcePrevious?.subagents
      ) {
        cache.subagentsSourcePrevious = { runs: projection.runs, subagents: projection.subagents };
      }
      return cache.subagentsSourcePrevious;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-subagents-source:${key}`)),
  );

  const turnSubagentsAtomFamily = Atom.family((key: string) =>
    Atom.make((get) => {
      const cache = get(detailCacheAtomFamily(key));
      const source = get(subagentsSourceAtomFamily(key));
      if (source === null) {
        cache.turnSubagentsPrevious = null;
        cache.turnSubagentsValue = null;
      } else if (source !== cache.turnSubagentsPrevious) {
        cache.turnSubagentsPrevious = source;
        const { runs, subagents } = source;
        let byRuns = turnSubagentsMemo.get(subagents);
        const cached = byRuns?.get(runs);
        if (cached !== undefined) {
          cache.turnSubagentsValue = cached;
        } else {
          const derived = deriveThreadTurnSubagents(source);
          cache.turnSubagentsValue = derived;
          if (byRuns === undefined) {
            byRuns = new WeakMap();
            turnSubagentsMemo.set(subagents, byRuns);
          }
          byRuns.set(runs, derived);
        }
      }
      return cache.turnSubagentsValue;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-turn-subagents:${key}`)),
  );

  const checkpointSummariesAtomFamily = Atom.family((key: string) =>
    Atom.make((get) => {
      const cache = get(detailCacheAtomFamily(key));
      const projection = Option.getOrNull(get(threadStateValueAtomFamily(key)).data);
      if (projection === null) {
        cache.checkpointSummariesPrevious = null;
        cache.checkpointSummariesValue = EMPTY_CHECKPOINT_SUMMARIES;
      } else if (
        cache.checkpointSummariesPrevious === null ||
        projection.checkpoints !== cache.checkpointSummariesPrevious.checkpoints ||
        projection.checkpointScopes !== cache.checkpointSummariesPrevious.checkpointScopes ||
        (projection.messages !== cache.checkpointSummariesPrevious.messages &&
          !sameProjectionArray(
            cache.checkpointSummariesPrevious.messages,
            projection.messages,
            sameMessageStructure,
          ))
      ) {
        const { checkpoints, checkpointScopes, messages } = projection;
        const next = memoizedCheckpointSummaries(checkpoints, checkpointScopes, messages);
        // The same checkpoints give the same summaries; messages only pick each assistant message.
        if (
          checkpoints !== cache.checkpointSummariesPrevious?.checkpoints ||
          checkpointScopes !== cache.checkpointSummariesPrevious?.checkpointScopes ||
          next.some(
            (summary, index) =>
              summary.assistantMessageId !==
              cache.checkpointSummariesValue[index]?.assistantMessageId,
          )
        ) {
          cache.checkpointSummariesValue = next;
        }
        cache.checkpointSummariesPrevious = { checkpoints, checkpointScopes, messages };
      } else if (projection.messages !== cache.checkpointSummariesPrevious.messages) {
        cache.checkpointSummariesPrevious = {
          ...cache.checkpointSummariesPrevious,
          messages: projection.messages,
        };
      }
      return cache.checkpointSummariesValue;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-checkpoint-summaries:${key}`)),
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
  const pendingRequestsAtomFamily = Atom.family((key: string) =>
    Atom.make((get) => {
      const cache = get(detailCacheAtomFamily(key));
      const projection = Option.getOrNull(get(threadStateValueAtomFamily(key)).data);
      if (projection === null) {
        cache.pendingRequestsPrevious = null;
        cache.pendingRequestsValue = null;
        return cache.pendingRequestsValue;
      }
      if (!hasPendingRuntimeRequests(projection.runtimeRequests)) {
        cache.pendingRequestsPrevious = EMPTY_PENDING_PREVIOUS;
        cache.pendingRequestsValue = EMPTY_PENDING_THREAD_REQUESTS;
        return cache.pendingRequestsValue;
      }
      let byRequests = pendingRequestsMemo.get(projection.turnItems);
      const cached = byRequests?.get(projection.runtimeRequests);
      if (cached !== undefined) {
        cache.pendingRequestsPrevious = {
          runtimeRequests: cached.runtimeRequests,
          turnItems: cached.turnItems,
        };
        cache.pendingRequestsValue = cached.value;
        return cache.pendingRequestsValue;
      }
      const runtimeRequests = projection.runtimeRequests.filter(
        (request) => request.status === "pending",
      );
      const ids = new Set(runtimeRequests.map((request) => request.id));
      const turnItems = projection.turnItems.filter(
        (item) =>
          (item.type === "approval_request" || item.type === "user_input_request") &&
          ids.has(item.requestId),
      );
      if (
        cache.pendingRequestsPrevious === null ||
        !arrayElementsEqual(cache.pendingRequestsPrevious.runtimeRequests, runtimeRequests) ||
        !arrayElementsEqual(cache.pendingRequestsPrevious.turnItems, turnItems)
      ) {
        cache.pendingRequestsPrevious = { runtimeRequests, turnItems };
        cache.pendingRequestsValue = derivePendingThreadRequests(cache.pendingRequestsPrevious);
      }
      if (cache.pendingRequestsValue !== null) {
        if (byRequests === undefined) {
          byRequests = new WeakMap();
          pendingRequestsMemo.set(projection.turnItems, byRequests);
        }
        byRequests.set(projection.runtimeRequests, {
          runtimeRequests,
          turnItems,
          value: cache.pendingRequestsValue,
        });
      }
      return cache.pendingRequestsValue;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-pending-requests:${key}`)),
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
  const errorAtomFamily = Atom.family((key: string) =>
    Atom.make((get) => Option.getOrNull(get(threadStateValueAtomFamily(key)).error)).pipe(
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
    turnSubagentsAtom: (ref: ScopedThreadRef) => turnSubagentsAtomFamily(threadKey(ref)),
    checkpointSummariesAtom: (ref: ScopedThreadRef) =>
      checkpointSummariesAtomFamily(threadKey(ref)),
    stateAtom: (ref: ScopedThreadRef) => threadStateValueAtomFamily(threadKey(ref)),
    threadAtom: (ref: ScopedThreadRef) => threadAtomFamily(threadKey(ref)),
    quietThreadAtom: (ref: ScopedThreadRef) => quietThreadAtomFamily(threadKey(ref)),
    visibleTurnItemsAtom: (ref: ScopedThreadRef) => visibleTurnItemsAtomFamily(threadKey(ref)),
    quietVisibleTurnItemsAtom: (ref: ScopedThreadRef) =>
      quietVisibleTurnItemsAtomFamily(threadKey(ref)),
    timelineVisibleTurnItemsAtom: (ref: ScopedThreadRef) =>
      timelineVisibleTurnItemsAtomFamily(threadKey(ref)),
    assistantMessageTextAtom: (ref: ScopedThreadRef, itemId: string) =>
      assistantMessageTextAtomFamily(`${threadKey(ref)}\u0000${itemId}`),
    statusAtom: (ref: ScopedThreadRef) => statusAtomFamily(threadKey(ref)),
    sequenceAtom: (ref: ScopedThreadRef) => sequenceAtomFamily(threadKey(ref)),
    errorAtom: (ref: ScopedThreadRef) => errorAtomFamily(threadKey(ref)),
    historyAtom: (ref: ScopedThreadRef) => historyAtomFamily(threadKey(ref)),
  };
}
