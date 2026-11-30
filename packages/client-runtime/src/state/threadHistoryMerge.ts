import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import { isOrchestrationV2TurnItemVisible } from "@t3tools/shared/orchestrationV2Timeline";

/**
 * Rows the timeline skipped to show a page far back: the ones just before the row
 * `seamItemId`, which `cursor` loads from the newest back.
 */
export type ThreadHistoryGap = {
  readonly cursor: string;
  readonly seamItemId: string;
};

export type ThreadHistoryMeta = {
  readonly historyCursor: string | null;
  readonly hasMoreHistory: boolean;
  readonly loading: boolean;
  readonly error: string | null;
  readonly expanded: boolean;
  readonly latestLocalTurnOrdinal: number | null;
  /** In timeline order. Only a thread of its own rows has any: their ordinals place a page. */
  readonly gaps?: ReadonlyArray<ThreadHistoryGap>;
};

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

function projectedItemKey(row: OrchestrationV2ProjectedTurnItem): string {
  return `${row.sourceThreadId}:${row.sourceItemId}`;
}

function renumberVisible(
  rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): OrchestrationV2ProjectedTurnItem[] {
  return rows.map((row, position) => (row.position === position ? row : { ...row, position }));
}

// A page that can land between rows the timeline holds goes where its ordinals say.
function placeByOrdinal(
  current: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  page: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): OrchestrationV2ProjectedTurnItem[] {
  const held = new Set(current.map(projectedItemKey));
  const fresh = page.filter((row) => !held.has(projectedItemKey(row)));
  const merged: OrchestrationV2ProjectedTurnItem[] = [];
  let next = 0;
  for (const row of current) {
    while (next < fresh.length && fresh[next]!.item.ordinal < row.item.ordinal)
      merged.push(fresh[next++]!);
    merged.push(row);
  }
  merged.push(...fresh.slice(next));
  return merged;
}

// A page is a contiguous history range, so current rows before its first
// visible row are older than the page start and new page rows sit just
// before the next row both lists share.
function interleavePage(
  current: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  page: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  pageKeys: ReadonlySet<string>,
): OrchestrationV2ProjectedTurnItem[] {
  const currentIndex = new Map(current.map((row, index) => [projectedItemKey(row), index]));
  const merged: OrchestrationV2ProjectedTurnItem[] = [];
  let pending: OrchestrationV2ProjectedTurnItem[] = [];
  let next = 0;
  const emitCurrentThrough = (end: number) => {
    for (; next < end; next += 1) {
      const row = current[next]!;
      if (!pageKeys.has(projectedItemKey(row))) merged.push(row);
    }
  };
  for (const row of page) {
    const index = currentIndex.get(projectedItemKey(row));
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

export function mergeOlderHistoryIntoProjection(
  projection: OrchestrationV2ThreadProjection,
  olderItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  work?: { readonly anchorId: string; readonly nextCursor: string | null },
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
  const currentByKey = new Map(
    projection.visibleTurnItems.map((row) => [projectedItemKey(row), row]),
  );
  const rolledBackRuns = new Set(
    projection.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
  );
  const turnItemById = new Map(projection.turnItems.map((item) => [String(item.id), item]));
  const pageKeys = new Set<string>();
  const page: OrchestrationV2ProjectedTurnItem[] = [];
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
    const key = projectedItemKey(pageRow);
    if (pageKeys.has(key)) continue;
    let row = currentByKey.get(key) ?? pageRow;
    if (
      !currentByKey.has(key) &&
      (row.visibility === "local" || row.sourceThreadId === projection.thread.id)
    ) {
      const currentItem = turnItemById.get(String(row.sourceItemId));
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
    page.push(row);
    if (
      (row.visibility === "local" || row.sourceThreadId === projection.thread.id) &&
      !turnItemById.has(String(row.sourceItemId))
    )
      turnItemById.set(String(row.sourceItemId), row.item);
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
    const updated = { ...anchor, item };
    const section = [
      ...page,
      ...projection.visibleTurnItems
        .slice(start, end)
        .filter((row) => !pageKeys.has(projectedItemKey(row))),
    ];
    const ordered = section
      .map((row) => (row.sourceItemId === anchor.sourceItemId ? updated : row))
      .sort((left, right) => left.item.ordinal - right.item.ordinal);
    visible = [
      ...projection.visibleTurnItems.slice(0, start),
      ...ordered,
      ...projection.visibleTurnItems.slice(end),
    ];
    if (anchor.visibility === "local") turnItemById.set(String(updated.item.id), updated.item);
  } else {
    visible = detached
      ? placeByOrdinal(projection.visibleTurnItems, page)
      : interleavePage(projection.visibleTurnItems, page, pageKeys);
  }
  if (
    visible.length === projection.visibleTurnItems.length &&
    visible.every((row, index) => row === projection.visibleTurnItems[index])
  )
    return projection;
  return {
    ...projection,
    turnItems: [...turnItemById.values()],
    visibleTurnItems: renumberVisible(visible),
  };
}

/** Adds the records of older subagents; a record already held is newer and stays. */
export function mergeOlderSubagentsIntoProjection(
  projection: OrchestrationV2ThreadProjection,
  olderSubagents: ReadonlyArray<OrchestrationV2Subagent> | undefined,
): OrchestrationV2ThreadProjection {
  const held = new Set(projection.subagents.map((agent) => agent.id));
  const added = olderSubagents?.filter((agent) => !held.has(agent.id)) ?? [];
  if (added.length === 0) return projection;
  return { ...projection, subagents: [...added, ...projection.subagents] };
}

export function applyHistoryPageMeta(
  current: ThreadHistoryMeta,
  page: {
    readonly nextCursor: string | null;
    readonly hasMoreHistory: boolean;
  },
): ThreadHistoryMeta {
  return {
    historyCursor: page.nextCursor,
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
  const loaded = visible.filter((row) => row.item.type !== "run_interrupt_request");
  const index = new Map(loaded.map((row, position) => [row.sourceItemId as string, position]));
  const fresh = range.filter((row) => !index.has(row.sourceItemId));
  const reachesStart = !page.hasMoreHistory || page.nextCursor === null;
  let historyCursor = current.historyCursor;
  let hasMoreHistory = current.hasMoreHistory;
  const gaps: ThreadHistoryGap[] = [];
  const stretches = [
    ...(current.hasMoreHistory && current.historyCursor !== null && loaded.length > 0
      ? [{ top: true, cursor: current.historyCursor, seam: 0 }]
      : []),
    ...(current.gaps ?? []).flatMap((gap) => {
      const seam = index.get(gap.seamItemId);
      return seam === undefined ? [] : [{ top: false, cursor: gap.cursor, seam }];
    }),
  ];
  for (const stretch of stretches) {
    const seamRow = loaded[stretch.seam]!;
    const below = seamRow.item.ordinal;
    const above = stretch.seam === 0 ? -1 : loaded[stretch.seam - 1]!.item.ordinal;
    const landed = fresh.filter((row) => row.item.ordinal > above && row.item.ordinal < below);
    if (landed.length === 0) {
      // A page asked from this stretch that brought nothing new for it has closed it.
      if (stretch.top && reachesStart) {
        historyCursor = null;
        hasMoreHistory = false;
      } else if (stretch.cursor !== requestCursor || page.detached === true) {
        if (!stretch.top) gaps.push({ cursor: stretch.cursor, seamItemId: seamRow.sourceItemId });
      } else if (stretch.top) {
        historyCursor = page.nextCursor;
        hasMoreHistory = page.hasMoreHistory;
      }
      continue;
    }
    const openAbove = !reachesStart && !range.some((row) => row.item.ordinal <= above);
    const openBelow =
      (stretch.cursor !== requestCursor || page.detached === true) &&
      !range.some((row) => row.item.ordinal >= below);
    if (stretch.top) {
      historyCursor = openAbove ? page.nextCursor : null;
      hasMoreHistory = openAbove;
    } else if (openAbove && page.nextCursor !== null) {
      gaps.push({ cursor: page.nextCursor, seamItemId: landed[0]!.sourceItemId });
    }
    if (openBelow) gaps.push({ cursor: stretch.cursor, seamItemId: seamRow.sourceItemId });
  }
  return {
    historyCursor,
    hasMoreHistory,
    loading: false,
    error: null,
    expanded: true,
    latestLocalTurnOrdinal: current.latestLocalTurnOrdinal,
    ...(gaps.length === 0 ? {} : { gaps }),
  };
}

export type ThreadHistoryGapSeam = { readonly seamItemId: string; readonly ordinal: number };

export function historyGapSeams(
  history: ThreadHistoryMeta,
  visible: ReadonlyArray<{
    readonly sourceItemId: string;
    readonly item: { readonly ordinal: number };
  }>,
): ReadonlyArray<ThreadHistoryGapSeam> {
  return (history.gaps ?? []).flatMap((gap) => {
    const ordinal = visible.find((row) => row.sourceItemId === gap.seamItemId)?.item.ordinal;
    return ordinal === undefined ? [] : [{ seamItemId: gap.seamItemId, ordinal }];
  });
}

/** A folded row can cover multiple seams. A seam past the last rendered item goes in the footer. */
export function historyGapSeamsByRow<Row extends { readonly id: string }>(
  seams: ReadonlyArray<ThreadHistoryGapSeam> | undefined,
  rows: ReadonlyArray<Row>,
  endOrdinal: (row: Row) => number | undefined,
): ReadonlyMap<string | null, ReadonlyArray<string>> {
  const byRow = new Map<string | null, string[]>();
  if (!seams?.length) return byRow;
  const ordinals = rows.map(endOrdinal);
  for (const seam of seams) {
    const index = ordinals.findIndex((ordinal) => ordinal !== undefined && ordinal >= seam.ordinal);
    const key = rows[index]?.id ?? null;
    const existing = byRow.get(key);
    if (existing) existing.push(seam.seamItemId);
    else byRow.set(key, [seam.seamItemId]);
  }
  return byRow;
}

export function shouldShowLoadEarlierControl(history: ThreadHistoryMeta): boolean {
  return history.hasMoreHistory || history.error !== null;
}
