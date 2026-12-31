import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { isOrchestrationV2TurnItemVisible } from "@t3tools/shared/orchestrationV2Timeline";
import * as DateTime from "effect/DateTime";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Result from "effect/Result";

export type ThreadHistoryRow = OrchestrationV2ProjectedTurnItem & {
  /** The disclosure still owns its loaded rows after the last page clears the cursor. */
  readonly workAnchorId?: string;
};

export type ThreadHistoryGapSeam = {
  readonly seamItemId: string;
  readonly ordinal: number;
  /** Both ends lie in this run, so its collapsed fold stands for the gap. */
  readonly runId?: string;
};

/** The skipped rows strictly between `afterOrdinal` and the seam, loaded from the newest back. */
export type ThreadHistoryGap = ThreadHistoryGapSeam & {
  readonly afterOrdinal: number;
  readonly cursor: string;
};

export type ThreadHistoryMeta = {
  readonly historyCursor: string | null;
  readonly topSeam?: ThreadHistoryGapSeam;
  readonly hasMoreHistory: boolean;
  readonly loading: boolean;
  readonly error: string | null;
  readonly expanded: boolean;
  readonly latestLocalTurnOrdinal: number | null;
  /** In timeline order, between rows of the thread's own: their ordinals place a page. */
  readonly gaps?: ReadonlyArray<ThreadHistoryGap>;
};

/**
 * A run fork's inherited rows and its marker carry another thread's ordinals. They all come
 * before the thread's own rows, whose ordinals alone place a page.
 */
const ownOrdinal = (row: OrchestrationV2ProjectedTurnItem) =>
  row.visibility === "local" ? row.item.ordinal : -1;

export function oldestHistorySeam(
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): ThreadHistoryGapSeam | undefined {
  const first = items.find((row) => row.item.type !== "run_interrupt_request");
  return first && { seamItemId: first.sourceItemId, ordinal: ownOrdinal(first) };
}

export type CutOffRun = Pick<OrchestrationV2Run, "id" | "startedAt">;

/** The finished run the loaded history starts inside. Its loaded rows cannot tell when it began. */
export function cutOffRun(
  first: OrchestrationV2TurnItem | undefined,
  runs: ReadonlyArray<OrchestrationV2Run>,
): CutOffRun | undefined {
  // A prompt, a wake's notification and a folded run's anchor are the start of their run.
  return first === undefined || first.type === "notification" || first.deferredWork !== undefined
    ? undefined
    : runs.find(
        (run) =>
          run.id === first.runId &&
          run.completedAt !== null &&
          (first.type !== "user_message" || first.messageId !== run.userMessageId),
      );
}

/** Whether `cursor` still loads rows the timeline lacks: its top, or one of its gaps. */
export function holdsHistoryCursor(history: ThreadHistoryMeta, cursor: string): boolean {
  return (
    history.historyCursor === cursor || (history.gaps ?? []).some((gap) => gap.cursor === cursor)
  );
}

export const EMPTY_THREAD_HISTORY_META: ThreadHistoryMeta = {
  historyCursor: null,
  hasMoreHistory: false,
  loading: false,
  error: null,
  expanded: false,
  latestLocalTurnOrdinal: null,
};

export function clearActiveHistoryLoading(
  requestCursor: string,
  history: ThreadHistoryMeta,
): ThreadHistoryMeta {
  if (!holdsHistoryCursor(history, requestCursor) || !history.loading) {
    return history;
  }
  return { ...history, loading: false };
}

type HistoryRowKey = (row: OrchestrationV2ProjectedTurnItem) => string;

const projectedItemKey: HistoryRowKey = (row) => `${row.sourceThreadId}:${row.sourceItemId}`;
const sourceItemKey: HistoryRowKey = (row) => row.sourceItemId;

function renumberVisible(
  rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): OrchestrationV2ProjectedTurnItem[] {
  return rows.map((row, position) => (row.position === position ? row : { ...row, position }));
}

// A page that can land between rows the timeline holds goes where its ordinals say.
function placeByOrdinal(
  current: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  page: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  keyOf: HistoryRowKey,
  currentIndex: ReadonlyMap<string, number>,
): OrchestrationV2ProjectedTurnItem[] {
  const unheld = page.filter((row) => !currentIndex.has(keyOf(row)));
  // A page is one stretch of history, so inherited rows it adds are older than any held.
  const merged = unheld.filter((row) => row.visibility !== "local");
  const fresh = merged.length === 0 ? unheld : unheld.filter((row) => row.visibility === "local");
  let next = 0;
  for (const row of current) {
    while (next < fresh.length && fresh[next]!.item.ordinal < ownOrdinal(row))
      merged.push(fresh[next++]!);
    merged.push(row);
  }
  merged.push(...fresh.slice(next));
  return merged;
}

// A page is a contiguous history range, so current rows before its first
// visible row are older than the page start and new page rows sit just
// before the next row both lists share. `shared` lists, ascending, every current
// index whose row the page replaces.
function interleavePage(
  current: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  page: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  keyOf: HistoryRowKey,
  currentIndex: ReadonlyMap<string, number>,
  shared: ReadonlyArray<number>,
): OrchestrationV2ProjectedTurnItem[] {
  const merged: OrchestrationV2ProjectedTurnItem[] = [];
  let pending: OrchestrationV2ProjectedTurnItem[] = [];
  let next = 0;
  let skip = 0;
  const emitCurrentThrough = (end: number) => {
    for (; next < end; next += 1) {
      if (shared[skip] === next) skip += 1;
      else merged.push(current[next]!);
    }
  };
  for (const row of page) {
    const index = currentIndex.get(keyOf(row));
    if (index === undefined) {
      pending.push(row);
      continue;
    }
    emitCurrentThrough(index + 1);
    merged.push(...pending, row);
    pending = [];
  }
  merged.push(...pending);
  emitCurrentThrough(current.length);
  return merged;
}

export function deferredWorkRequiresDeferredTurnPage(
  deferred: NonNullable<OrchestrationV2TurnItem["deferredWork"]>,
): boolean {
  if (deferred.deferredTurn === true) return true;
  // Checkpoint-only folds set `dt: true` on the cursor without setting `deferredTurn: true`.
  const decoded = Base64Url.decodeString(deferred.cursor);
  if (Result.isFailure(decoded)) return false;
  try {
    const parsed: unknown = JSON.parse(decoded.success);
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      "dt" in parsed &&
      (parsed as { readonly dt?: unknown }).dt === true
    );
  } catch {
    return false;
  }
}

export function mergeOlderHistoryIntoProjection(
  projection: OrchestrationV2ThreadProjection,
  olderItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  work?: {
    readonly anchorId: string;
    readonly nextCursor: string | null;
    readonly deferredTurn?: boolean | undefined;
  },
  /** The page may sit between rows already held, as one beside a gap does. */
  detached = false,
): OrchestrationV2ThreadProjection {
  if (olderItems.length === 0 && work === undefined) {
    return projection;
  }

  const start =
    work === undefined
      ? -1
      : projection.visibleTurnItems.findIndex((row) => row.sourceItemId === work.anchorId);
  const anchor = projection.visibleTurnItems[start];
  const deferred = anchor?.item.deferredWork;
  if (work !== undefined && deferred === undefined) return projection;
  if (
    work !== undefined &&
    deferred !== undefined &&
    deferredWorkRequiresDeferredTurnPage(deferred) &&
    work.deferredTurn !== true
  ) {
    return projection;
  }
  const isOwnRow = (row: OrchestrationV2ProjectedTurnItem) =>
    row.sourceThreadId === projection.thread.id;
  // When every row comes from this thread, its item ID alone identifies it.
  const keyOf =
    olderItems.every(isOwnRow) && projection.visibleTurnItems.every(isOwnRow)
      ? sourceItemKey
      : projectedItemKey;
  // Index only the visible rows the page names; the last of any duplicate wins.
  const requestedKeys = new Set(olderItems.map(keyOf));
  const currentIndex = new Map<string, number>();
  const requestedIndices: number[] = [];
  projection.visibleTurnItems.forEach((row, index) => {
    const key = keyOf(row);
    if (!requestedKeys.has(key)) return;
    currentIndex.set(key, index);
    requestedIndices.push(index);
  });
  const rolledBackRuns = new Set(
    projection.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
  );
  // Hidden items can be outside the visible window. Only the page and its anchor need lookups.
  const requestedIds =
    keyOf === sourceItemKey ? requestedKeys : new Set(olderItems.map(sourceItemKey));
  const turnItemIndex = new Map<string, number>();
  const turnItems = projection.turnItems.slice();
  for (let index = 0; index < turnItems.length; index++) {
    const id = turnItems[index]!.id;
    if (requestedIds.has(id) || id === anchor?.item.id) turnItemIndex.set(id, index);
  }
  const pageKeys = new Set<string>();
  const page: ThreadHistoryRow[] = [];
  const earlierWork =
    work &&
    !work.deferredTurn &&
    !projection.runs.find((run) => run.id === anchor?.item.runId)?.completedAt
      ? { workAnchorId: work.anchorId }
      : undefined;
  for (const pageRow of olderItems) {
    if (
      work &&
      anchor &&
      deferred &&
      (pageRow.sourceThreadId !== anchor.sourceThreadId ||
        pageRow.item.ordinal < anchor.item.ordinal ||
        pageRow.item.ordinal > deferred.lastOrdinal)
    )
      continue;
    const key = keyOf(pageRow);
    if (pageKeys.has(key)) continue;
    const currentAt = currentIndex.get(key);
    const held = currentAt !== undefined;
    let row = held ? projection.visibleTurnItems[currentAt]! : pageRow;
    if (!held && (row.visibility === "local" || row.sourceThreadId === projection.thread.id)) {
      const index = turnItemIndex.get(row.sourceItemId);
      const currentItem = index === undefined ? undefined : turnItems[index];
      // Hidden live items stay hidden. Snapshots also retain interrupt requests and
      // pending request cards outside the visible window; their history page shows them.
      if (currentItem !== undefined) {
        if (
          (currentItem.type !== "run_interrupt_request" &&
            currentItem.type !== "approval_request" &&
            currentItem.type !== "user_input_request") ||
          !isOrchestrationV2TurnItemVisible({
            item: currentItem,
            runs: projection.runs,
            attempts: projection.attempts,
            items: projection.turnItems,
          })
        )
          continue;
        row = { ...row, item: currentItem };
      }
      // A rollback can arrive before a history page for rows outside the loaded window.
      if (row.item.runId !== null && rolledBackRuns.has(row.item.runId)) continue;
    }
    pageKeys.add(key);
    page.push(earlierWork ? { ...row, ...earlierWork } : row);
    if (
      (row.visibility === "local" || row.sourceThreadId === projection.thread.id) &&
      !turnItemIndex.has(row.sourceItemId)
    ) {
      turnItemIndex.set(row.sourceItemId, turnItems.length);
      turnItems.push(row.item);
    }
  }
  if (page.length === 0 && work === undefined) return projection;
  let visible: OrchestrationV2ProjectedTurnItem[];
  if (work && anchor && deferred) {
    let end = start + 1;
    while (end < projection.visibleTurnItems.length) {
      const row = projection.visibleTurnItems[end]!;
      if (
        row.sourceThreadId !== anchor.sourceThreadId ||
        row.visibility === "synthetic" ||
        row.item.ordinal > deferred.lastOrdinal
      )
        break;
      end += 1;
    }
    const item = { ...anchor.item };
    if (work.nextCursor === null) delete item.deferredWork;
    else item.deferredWork = { ...deferred, cursor: work.nextCursor };
    const updated = { ...anchor, item, ...earlierWork };
    const section = [
      ...page,
      ...projection.visibleTurnItems.slice(start, end).filter((row) => !pageKeys.has(keyOf(row))),
    ];
    const ordered = section
      .map((row) => (row.sourceItemId === anchor.sourceItemId ? updated : row))
      .sort((left, right) => left.item.ordinal - right.item.ordinal);
    visible = [
      ...projection.visibleTurnItems.slice(0, start),
      ...ordered,
      ...projection.visibleTurnItems.slice(end),
    ];
    if (anchor.visibility === "local") {
      const index = turnItemIndex.get(updated.item.id);
      if (index === undefined) turnItems.push(updated.item);
      else turnItems[index] = updated.item;
    }
  } else {
    const current = projection.visibleTurnItems;
    const first = current[0];
    const last = page.at(-1);
    const isLocal = (row: ThreadHistoryRow) => row.visibility === "local" && isOwnRow(row);
    // Outside deferred work, every held row the page names joins it.
    const overlapsCurrent = requestedIndices.length > 0;
    // A live update can restore a row before the end of the page.
    const crossesCurrent =
      first !== undefined &&
      last !== undefined &&
      first.item.ordinal < last.item.ordinal &&
      current.every(isLocal) &&
      page.every(isLocal);
    if (detached || crossesCurrent) visible = placeByOrdinal(current, page, keyOf, currentIndex);
    else if (overlapsCurrent)
      visible = interleavePage(current, page, keyOf, currentIndex, requestedIndices);
    else visible = [...page, ...current];
  }
  if (
    visible.length === projection.visibleTurnItems.length &&
    visible.every((row, index) => row === projection.visibleTurnItems[index])
  )
    return projection;
  return {
    ...projection,
    turnItems,
    visibleTurnItems: renumberVisible(visible),
  };
}

/** Adds the records of older subagents; a record already held is newer and stays. */
export function mergeOlderSubagentsIntoProjection(
  projection: OrchestrationV2ThreadProjection,
  olderSubagents: ReadonlyArray<OrchestrationV2Subagent> | undefined,
): OrchestrationV2ThreadProjection {
  if (!olderSubagents?.length) return projection;
  const held = new Set(projection.subagents.map((agent) => agent.id));
  const added = olderSubagents.filter((agent) => !held.has(agent.id));
  if (added.length === 0) return projection;
  return { ...projection, subagents: [...added, ...projection.subagents] };
}

function messageFromHistoryTurnItem(
  item: OrchestrationV2TurnItem,
): OrchestrationV2ConversationMessage | null {
  if (item.type === "user_message") {
    if (item.textOmitted === true) return null;
    return {
      id: item.messageId,
      threadId: item.threadId,
      runId: item.runId,
      nodeId: item.nodeId,
      role: "user",
      text: item.text,
      attachments: item.attachments,
      streaming: false,
      createdBy: item.createdBy,
      creationSource: item.creationSource,
      createdAt: item.startedAt ?? item.updatedAt,
      updatedAt: item.updatedAt,
      ...(item.context === undefined ? {} : { context: item.context }),
      ...(item.scheduledTaskId === undefined ? {} : { scheduledTaskId: item.scheduledTaskId }),
      ...(item.senderThreadId === undefined ? {} : { senderThreadId: item.senderThreadId }),
      ...(item.linkedSender === undefined ? {} : { linkedSender: item.linkedSender }),
      ...(item.idleCompaction === undefined ? {} : { idleCompaction: item.idleCompaction }),
      ...(item.workflowScript === undefined ? {} : { workflowScript: item.workflowScript }),
    };
  }
  if (item.type === "assistant_message") {
    if (item.textOmitted === true) return null;
    return {
      id: item.messageId,
      threadId: item.threadId,
      runId: item.runId,
      nodeId: item.nodeId,
      role: "assistant",
      text: item.text,
      attachments: item.attachments ?? [],
      ...(item.mediaSizes === undefined ? {} : { mediaSizes: item.mediaSizes }),
      streaming: item.streaming,
      createdBy: "agent",
      creationSource: "provider",
      createdAt: item.startedAt ?? item.updatedAt,
      updatedAt: item.updatedAt,
    };
  }
  return null;
}

/** Restores pruned local messages from paged turn items; held records stay. */
export function mergeRestoredHistoryMessagesIntoProjection(
  projection: OrchestrationV2ThreadProjection,
  olderItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): OrchestrationV2ThreadProjection {
  if (olderItems.length === 0) return projection;
  const rolledBackRuns = new Set(
    projection.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
  );
  const existingIds = new Set<string>(projection.messages.map((message) => message.id));
  const restored: Array<{
    readonly message: OrchestrationV2ConversationMessage;
    readonly ordinal: number;
  }> = [];
  for (const row of olderItems) {
    if (row.visibility !== "local" && row.sourceThreadId !== projection.thread.id) continue;
    if (row.item.runId !== null && rolledBackRuns.has(row.item.runId)) continue;
    const message = messageFromHistoryTurnItem(row.item);
    if (message === null || existingIds.has(message.id)) continue;
    existingIds.add(message.id);
    restored.push({ message, ordinal: row.item.ordinal });
  }
  if (restored.length === 0) return projection;

  restored.sort((left, right) => {
    if (left.ordinal !== right.ordinal) return left.ordinal - right.ordinal;
    const createdDelta =
      DateTime.toEpochMillis(left.message.createdAt) -
      DateTime.toEpochMillis(right.message.createdAt);
    if (createdDelta !== 0) return createdDelta;
    return left.message.id < right.message.id ? -1 : left.message.id > right.message.id ? 1 : 0;
  });

  const ordinalByMessageId = new Map<string, number>();
  const recordOrdinal = (item: OrchestrationV2TurnItem) => {
    if (item.type !== "user_message" && item.type !== "assistant_message") return;
    if (item.runId !== null && rolledBackRuns.has(item.runId)) return;
    const previous = ordinalByMessageId.get(item.messageId);
    if (previous === undefined || item.ordinal < previous) {
      ordinalByMessageId.set(item.messageId, item.ordinal);
    }
  };
  for (const row of projection.visibleTurnItems) {
    if (row.visibility !== "local" && row.sourceThreadId !== projection.thread.id) continue;
    recordOrdinal(row.item);
  }
  for (const item of projection.turnItems) {
    recordOrdinal(item);
  }
  for (const row of olderItems) {
    if (row.visibility !== "local" && row.sourceThreadId !== projection.thread.id) continue;
    recordOrdinal(row.item);
  }

  const runOrdinalById = new Map<string, number>();
  const unstartedRunIds = new Set<string>();
  const unstartedUserMessageIds = new Set<string>();
  for (const run of projection.runs) {
    runOrdinalById.set(run.id, run.ordinal);
    if (run.status === "queued" || (run.startedAt === null && run.status !== "rolled_back")) {
      unstartedRunIds.add(run.id);
      unstartedUserMessageIds.add(run.userMessageId);
    }
  }
  const isUnstartedMessage = (message: OrchestrationV2ConversationMessage): boolean =>
    unstartedUserMessageIds.has(message.id) ||
    (message.runId !== null && unstartedRunIds.has(message.runId));

  const shouldFlushBefore = (
    candidate: { readonly message: OrchestrationV2ConversationMessage; readonly ordinal: number },
    existing: OrchestrationV2ConversationMessage,
    existingOrdinal: number | undefined,
  ): boolean => {
    if (existingOrdinal !== undefined) {
      if (candidate.ordinal !== existingOrdinal) return candidate.ordinal < existingOrdinal;
      const createdDelta =
        DateTime.toEpochMillis(candidate.message.createdAt) -
        DateTime.toEpochMillis(existing.createdAt);
      if (createdDelta !== 0) return createdDelta < 0;
      return candidate.message.id < existing.id;
    }
    if (isUnstartedMessage(existing) && !isUnstartedMessage(candidate.message)) return true;
    const existingRunOrdinal =
      existing.runId === null ? undefined : runOrdinalById.get(existing.runId);
    const candidateRunOrdinal =
      candidate.message.runId === null ? undefined : runOrdinalById.get(candidate.message.runId);
    if (
      existingRunOrdinal !== undefined &&
      candidateRunOrdinal !== undefined &&
      candidateRunOrdinal !== existingRunOrdinal
    ) {
      return candidateRunOrdinal < existingRunOrdinal;
    }
    const createdDelta =
      DateTime.toEpochMillis(candidate.message.createdAt) -
      DateTime.toEpochMillis(existing.createdAt);
    if (createdDelta !== 0) return createdDelta < 0;
    if (existing.workflowScript === true) return false;
    if (existing.runId !== null && existing.runId === candidate.message.runId) {
      if (existing.role === "user" && candidate.message.role === "assistant") return false;
      if (existing.role === "assistant" && candidate.message.role === "user") return true;
    }
    return true;
  };

  const merged: OrchestrationV2ConversationMessage[] = [];
  let next = 0;
  for (const existing of projection.messages) {
    const existingOrdinal = ordinalByMessageId.get(existing.id);
    while (
      next < restored.length &&
      shouldFlushBefore(restored[next]!, existing, existingOrdinal)
    ) {
      merged.push(restored[next++]!.message);
    }
    merged.push(existing);
  }
  while (next < restored.length) {
    merged.push(restored[next++]!.message);
  }
  return { ...projection, messages: merged };
}

/** Adds deferred/older messages in turn-item ordinal order; a record already held stays. */
export function mergeOlderMessagesIntoProjection(
  projection: OrchestrationV2ThreadProjection,
  olderMessages: ReadonlyArray<OrchestrationV2ConversationMessage> | undefined,
): OrchestrationV2ThreadProjection {
  if (olderMessages === undefined || olderMessages.length === 0) return projection;
  const rolledBackRuns = new Set(
    projection.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
  );
  const held = new Set(projection.messages.map((message) => message.id));
  const added: OrchestrationV2ConversationMessage[] = [];
  for (const message of olderMessages) {
    if (held.has(message.id)) continue;
    if (message.runId !== null && rolledBackRuns.has(message.runId)) continue;
    held.add(message.id);
    added.push(message);
  }
  if (added.length === 0) return projection;
  const ordinalByMessageId = new Map<string, number>();
  for (const row of projection.visibleTurnItems) {
    if (row.item.type === "user_message" || row.item.type === "assistant_message") {
      const existing = ordinalByMessageId.get(row.item.messageId);
      if (existing === undefined || row.item.ordinal < existing) {
        ordinalByMessageId.set(row.item.messageId, row.item.ordinal);
      }
    }
  }
  for (const item of projection.turnItems) {
    if (
      (item.type === "user_message" || item.type === "assistant_message") &&
      (item.runId === null || !rolledBackRuns.has(item.runId))
    ) {
      const existing = ordinalByMessageId.get(item.messageId);
      if (existing === undefined || item.ordinal < existing) {
        ordinalByMessageId.set(item.messageId, item.ordinal);
      }
    }
  }
  const runOrdinalById = new Map<string, number>();
  const unstartedRunIds = new Set<string>();
  const unstartedUserMessageIds = new Set<string>();
  for (const run of projection.runs) {
    runOrdinalById.set(run.id, run.ordinal);
    if (run.status === "queued" || (run.startedAt === null && run.status !== "rolled_back")) {
      unstartedRunIds.add(run.id);
      unstartedUserMessageIds.add(run.userMessageId);
    }
  }
  const isUnstartedMessage = (message: OrchestrationV2ConversationMessage): boolean =>
    unstartedUserMessageIds.has(message.id) ||
    (message.runId !== null && unstartedRunIds.has(message.runId));
  const withoutOrdinal: OrchestrationV2ConversationMessage[] = [];
  const withOrdinal: Array<{
    readonly message: OrchestrationV2ConversationMessage;
    readonly ordinal: number;
  }> = [];
  for (const message of added) {
    const ordinal = ordinalByMessageId.get(message.id);
    if (ordinal === undefined) withoutOrdinal.push(message);
    else withOrdinal.push({ message, ordinal });
  }
  withOrdinal.sort((left, right) => {
    if (left.ordinal !== right.ordinal) return left.ordinal - right.ordinal;
    const createdDelta =
      DateTime.toEpochMillis(left.message.createdAt) -
      DateTime.toEpochMillis(right.message.createdAt);
    if (createdDelta !== 0) return createdDelta;
    return left.message.id < right.message.id ? -1 : left.message.id > right.message.id ? 1 : 0;
  });
  const shouldFlushBefore = (
    candidate: { readonly message: OrchestrationV2ConversationMessage; readonly ordinal: number },
    existing: OrchestrationV2ConversationMessage,
    existingOrdinal: number | undefined,
  ): boolean => {
    if (existingOrdinal !== undefined) {
      if (candidate.ordinal !== existingOrdinal) return candidate.ordinal < existingOrdinal;
      const createdDelta =
        DateTime.toEpochMillis(candidate.message.createdAt) -
        DateTime.toEpochMillis(existing.createdAt);
      if (createdDelta !== 0) return createdDelta < 0;
      return candidate.message.id < existing.id;
    }
    if (existing.workflowScript === true && candidate.message.workflowScript !== true) {
      return false;
    }
    if (candidate.message.workflowScript === true && existing.workflowScript !== true) {
      return true;
    }
    if (isUnstartedMessage(existing)) return true;
    const existingRunOrdinal =
      existing.runId === null ? undefined : runOrdinalById.get(existing.runId);
    const candidateRunOrdinal =
      candidate.message.runId === null ? undefined : runOrdinalById.get(candidate.message.runId);
    if (
      existingRunOrdinal !== undefined &&
      candidateRunOrdinal !== undefined &&
      candidateRunOrdinal !== existingRunOrdinal
    ) {
      return candidateRunOrdinal < existingRunOrdinal;
    }
    return (
      DateTime.toEpochMillis(candidate.message.createdAt) <=
      DateTime.toEpochMillis(existing.createdAt)
    );
  };
  const merged: OrchestrationV2ConversationMessage[] = [...withoutOrdinal];
  let next = 0;
  for (const existing of projection.messages) {
    const existingOrdinal = ordinalByMessageId.get(existing.id);
    while (
      next < withOrdinal.length &&
      shouldFlushBefore(withOrdinal[next]!, existing, existingOrdinal)
    ) {
      merged.push(withOrdinal[next++]!.message);
    }
    merged.push(existing);
  }
  while (next < withOrdinal.length) {
    merged.push(withOrdinal[next++]!.message);
  }
  return { ...projection, messages: merged };
}

export function applyHistoryPageMeta(
  current: ThreadHistoryMeta,
  page: {
    readonly items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
    readonly nextCursor: string | null;
    readonly hasMoreHistory: boolean;
  },
): ThreadHistoryMeta {
  const topSeam =
    page.nextCursor === null ? undefined : (oldestHistorySeam(page.items) ?? current.topSeam);
  return {
    historyCursor: page.nextCursor,
    ...(topSeam === undefined ? {} : { topSeam }),
    hasMoreHistory: page.hasMoreHistory,
    loading: false,
    error: null,
    expanded: true,
    latestLocalTurnOrdinal: current.latestLocalTurnOrdinal,
    ...(current.gaps === undefined ? {} : { gaps: current.gaps }),
  };
}

/**
 * History meta after a page placed by ordinal; `visible` is the timeline before it. The
 * top of the history and each gap are unloaded stretches. One the page lands in keeps what
 * the page left of it: rows above behind the page's cursor, rows below behind its own.
 */
export function applyHistoryRangeMeta(
  current: ThreadHistoryMeta,
  visible: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  page: {
    readonly items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
    readonly nextCursor: string | null;
    readonly hasMoreHistory: boolean;
    readonly detached?: true | undefined;
  },
  requestCursor: string,
): ThreadHistoryMeta {
  // A page carries the stop requests its results need from outside its range. They are
  // rows to show, and say nothing of where the page starts.
  const range = page.items.filter((row) => row.item.type !== "run_interrupt_request");
  const reachesStart = !page.hasMoreHistory || page.nextCursor === null;
  let historyCursor = current.historyCursor;
  let topSeam = current.topSeam;
  let hasMoreHistory = current.hasMoreHistory;
  const gaps: ThreadHistoryGap[] = [];
  const first = topSeam ?? oldestHistorySeam(visible);
  const stretches = [
    ...(current.hasMoreHistory && current.historyCursor !== null && first !== undefined
      ? [
          {
            top: true,
            cursor: current.historyCursor,
            ...first,
            afterOrdinal: -1,
          },
        ]
      : []),
    ...(current.gaps ?? []).map((gap) => ({ ...gap, top: false })),
  ];
  for (const stretch of stretches) {
    const { top, cursor, seamItemId, ordinal, afterOrdinal } = stretch;
    // Any part of a gap inside one run stays inside it.
    const sameRun =
      "runId" in stretch && stretch.runId !== undefined ? { runId: stretch.runId } : {};
    const inside = (row: OrchestrationV2ProjectedTurnItem) =>
      (top || ownOrdinal(row) > afterOrdinal) && ownOrdinal(row) < ordinal;
    const firstCovered = range.find(inside);
    const lastCovered = range.findLast(inside);
    const requested = cursor === requestCursor && page.detached !== true;
    const coversStart = reachesStart || range.some((row) => ownOrdinal(row) <= afterOrdinal);
    const coversEnd = requested || range.some((row) => ownOrdinal(row) >= ordinal);

    if (top) {
      if (reachesStart || requested || firstCovered !== undefined) {
        historyCursor = reachesStart ? null : page.nextCursor;
        hasMoreHistory = !reachesStart;
        if (reachesStart) topSeam = undefined;
        else if (firstCovered !== undefined) {
          topSeam = { seamItemId: firstCovered.sourceItemId, ordinal: ownOrdinal(firstCovered) };
        }
      }
    } else if (firstCovered !== undefined) {
      if (!coversStart && page.nextCursor !== null) {
        gaps.push({
          cursor: page.nextCursor,
          seamItemId: firstCovered.sourceItemId,
          ordinal: ownOrdinal(firstCovered),
          afterOrdinal,
          ...sameRun,
        });
      }
    } else if (!coversStart || !coversEnd) {
      // An older positional cursor can land above its seam after new activity.
      gaps.push({
        cursor: requested ? (page.nextCursor ?? cursor) : cursor,
        seamItemId,
        ordinal,
        afterOrdinal,
        ...sameRun,
      });
    }
    if (!coversEnd && lastCovered !== undefined) {
      gaps.push({
        cursor,
        seamItemId,
        ordinal,
        afterOrdinal: ownOrdinal(lastCovered),
        ...sameRun,
      });
    }
  }
  return {
    historyCursor,
    ...(topSeam === undefined ? {} : { topSeam }),
    hasMoreHistory,
    loading: false,
    error: null,
    expanded: true,
    latestLocalTurnOrdinal: current.latestLocalTurnOrdinal,
    ...(gaps.length === 0 ? {} : { gaps }),
  };
}

/**
 * A folded row can cover multiple seams. A seam past the last rendered item goes in the footer.
 * A gap inside one run stays hidden while `collapsedRun` reports that run's fold collapsed.
 */
export function historyGapSeamsByRow<Row extends { readonly id: string }>(
  seams: ReadonlyArray<ThreadHistoryGapSeam> | undefined,
  rows: ReadonlyArray<Row>,
  endOrdinal: (row: Row) => number | undefined,
  collapsedRun?: (row: Row) => string | undefined,
): ReadonlyMap<string | null, ReadonlyArray<string>> {
  const byRow = new Map<string | null, string[]>();
  if (!seams?.length) return byRow;
  // A run fork's inherited rows come first and carry another thread's ordinals, so a seam is
  // found from the end: its row follows the last one that ends before it. Seams come in
  // timeline order, so each search resumes where the one after it stopped; one out of order
  // starts over, reading the ordinals already computed.
  const ordinals: Array<number | undefined> = [];
  const seamRows: Array<Row | undefined> = [];
  let scan = rows.length - 1;
  let found: number | undefined;
  let previous = Infinity;
  for (let seamIndex = seams.length - 1; seamIndex >= 0; seamIndex--) {
    const seam = seams[seamIndex]!;
    if (!(seam.ordinal <= previous)) {
      scan = rows.length - 1;
      found = undefined;
    }
    previous = seam.ordinal;
    for (; scan >= 0; scan--) {
      if (!(scan in ordinals)) ordinals[scan] = endOrdinal(rows[scan]!);
      const ordinal = ordinals[scan];
      if (ordinal === undefined) continue;
      if (ordinal < seam.ordinal) break;
      found = scan;
    }
    seamRows[seamIndex] = found === undefined ? undefined : rows[found];
  }
  seams.forEach((seam, seamIndex) => {
    const row = seamRows[seamIndex];
    if (seam.runId !== undefined && row !== undefined && collapsedRun?.(row) === seam.runId) {
      return;
    }
    const key = row?.id ?? null;
    const existing = byRow.get(key);
    if (existing) existing.push(seam.seamItemId);
    else byRow.set(key, [seam.seamItemId]);
  });
  return byRow;
}

export function shouldShowLoadEarlierControl(history: ThreadHistoryMeta): boolean {
  return history.hasMoreHistory || history.error !== null;
}

// Steers join a running turn; every other user message opens one. The timeline shows every
// notification as a response boundary, whether it opened its run or arrived mid-run.
function startsTurn(item: OrchestrationV2TurnItem): boolean {
  return (
    item.type === "notification" ||
    (item.type === "user_message" &&
      item.inputIntent !== "steer" &&
      item.inputIntent !== "promoted_queued_to_steer")
  );
}

/** Per-click bounds on automatic "Load earlier" continuation to protect memory and host load. */
export const MAX_AUTO_CONTINUE_HISTORY_PAGES = 16;
export const MAX_AUTO_CONTINUE_HISTORY_ITEMS = 4_000;
export const MAX_AUTO_CONTINUE_HISTORY_BYTES = 8 * 1_048_576;

export interface EarlierHistoryContinuationBudget {
  readonly pages: number;
  readonly items: number;
  readonly bytes: number;
}

export const EMPTY_EARLIER_HISTORY_CONTINUATION_BUDGET: EarlierHistoryContinuationBudget = {
  pages: 0,
  items: 0,
  bytes: 0,
};

/**
 * Advances the per-click continuation budget with `page` and returns the next budget when
 * "Load earlier" should fetch another page to reach the preceding user message (or, when none
 * exists earlier, a human steer, agent turn or notification boundary), or `null` when it should stop.
 */
export function nextEarlierHistoryContinuationBudget(
  page: Pick<
    OrchestrationV2ThreadHistoryPage,
    "items" | "hasMoreHistory" | "detached" | "hasEarlierUserMessage"
  >,
  budget: EarlierHistoryContinuationBudget,
): EarlierHistoryContinuationBudget | null {
  if (page.detached === true || !page.hasMoreHistory) {
    return null;
  }
  const wantsMore =
    page.hasEarlierUserMessage === true ||
    !page.items.some(
      ({ item }) => startsTurn(item) || (item.type === "user_message" && item.createdBy === "user"),
    );
  if (!wantsMore) {
    return null;
  }
  const pages = budget.pages + 1;
  const items = budget.items + page.items.length;
  if (pages >= MAX_AUTO_CONTINUE_HISTORY_PAGES || items >= MAX_AUTO_CONTINUE_HISTORY_ITEMS) {
    return null;
  }
  const bytes = budget.bytes + JSON.stringify(page.items).length;
  if (bytes >= MAX_AUTO_CONTINUE_HISTORY_BYTES) {
    return null;
  }
  return { pages, items, bytes };
}
