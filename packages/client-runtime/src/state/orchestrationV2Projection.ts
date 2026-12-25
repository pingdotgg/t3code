import { applyThreadPullRequestLinkUpdate } from "../threadPullRequests.ts";
import type { MessageId, PlanId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  applyOrchestrationV2ThreadVisit,
  isQueuedProviderThreadPlaceholder,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadTextDelta,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type * as DateTime from "effect/DateTime";
import {
  restoreSubagentBodies,
  restoreTurnItemBodies,
  type DedupedBodySource,
} from "@t3tools/shared/orchestrationV2DedupedBodies";
import {
  createOrchestrationV2TurnItemVisibility,
  isOrchestrationV2TurnItemVisible,
  withPreviousProviderTurnUsage,
} from "@t3tools/shared/orchestrationV2Timeline";

export type ApplyOrchestrationV2ProjectionEventOptions = {
  readonly partialTimeline?: boolean;
  readonly latestLocalTurnOrdinal?: number | null;
};

// Only this exact pair differs at one index. Both keys are weak so hints
// neither retain streaming history nor apply to replacement snapshots.
const arrayReplacements = new WeakMap<
  ReadonlyArray<unknown>,
  WeakMap<ReadonlyArray<unknown>, number>
>();
const arrayAppends = new WeakMap<ReadonlyArray<unknown>, WeakMap<ReadonlyArray<unknown>, true>>();

export function getProjectionArrayReplacementIndex(
  previous: ReadonlyArray<unknown>,
  next: ReadonlyArray<unknown>,
): number | undefined {
  return arrayReplacements.get(previous)?.get(next);
}

export function isProjectionArraySingleAppend(
  previous: ReadonlyArray<unknown>,
  next: ReadonlyArray<unknown>,
): boolean {
  return arrayAppends.get(previous)?.get(next) === true;
}

export function recordProjectionArrayReplacement(
  previous: ReadonlyArray<unknown>,
  next: ReadonlyArray<unknown>,
  index: number,
): void {
  if (previous === next) return;
  let replacements = arrayReplacements.get(previous);
  if (replacements === undefined) {
    replacements = new WeakMap();
    arrayReplacements.set(previous, replacements);
  }
  replacements.set(next, index);
}

function recordProjectionArrayAppend(
  previous: ReadonlyArray<unknown>,
  next: ReadonlyArray<unknown>,
): void {
  if (previous === next) return;
  let appends = arrayAppends.get(previous);
  if (appends === undefined) {
    appends = new WeakMap();
    arrayAppends.set(previous, appends);
  }
  appends.set(next, true);
}

export function replaceProjectionArrayItem<T>(
  items: ReadonlyArray<T>,
  index: number,
  item: T,
): ReadonlyArray<T> {
  const next = items.slice();
  next[index] = item;
  recordProjectionArrayReplacement(items, next, index);
  return next;
}

export function appendProjectionArrayItem<T>(items: ReadonlyArray<T>, item: T): ReadonlyArray<T> {
  const next = [...items, item];
  recordProjectionArrayAppend(items, next);
  return next;
}

type Identified = { readonly id: unknown };
// Ids of an array prefix mapped to their first or last index. Arrays derived by
// append or same-id replacement share their source's prefix, so a long thread
// finds a new id without rereading its history. Shared maps are never mutated.
type IdPrefix = { readonly indexes: ReadonlyMap<unknown, number>; readonly length: number };

const MIN_INDEXED_LENGTH = 256;
const MAX_UNINDEXED_SUFFIX = 128;
const STREAMED_TAIL = 16;
const firstIdPrefixes = new WeakMap<ReadonlyArray<Identified>, IdPrefix>();
const lastIdPrefixes = new WeakMap<ReadonlyArray<Identified>, IdPrefix>();

function idPrefix(
  prefixes: WeakMap<ReadonlyArray<Identified>, IdPrefix>,
  items: ReadonlyArray<Identified>,
  keepLast: boolean,
): IdPrefix | undefined {
  if (items.length < MIN_INDEXED_LENGTH) return undefined;
  const cached = prefixes.get(items);
  if (cached !== undefined && items.length - cached.length <= MAX_UNINDEXED_SUFFIX) return cached;
  const indexes = new Map<unknown, number>();
  for (let index = 0; index < items.length; index += 1) {
    const id = items[index]!.id;
    if (keepLast || !indexes.has(id)) indexes.set(id, index);
  }
  const prefix = { indexes, length: items.length };
  prefixes.set(items, prefix);
  return prefix;
}

function findEntityIndex(items: ReadonlyArray<Identified>, id: unknown): number {
  const prefix = idPrefix(firstIdPrefixes, items, false);
  if (prefix === undefined) return items.findIndex((candidate) => candidate.id === id);
  const index = prefix.indexes.get(id);
  if (index !== undefined) return index;
  for (let candidate = prefix.length; candidate < items.length; candidate += 1) {
    if (items[candidate]!.id === id) return candidate;
  }
  return -1;
}

function findLastIdIndex(items: ReadonlyArray<Identified>, id: unknown): number {
  // Streamed updates land on the newest items, so check those before any index.
  let index = items.length - 1;
  const tailEnd = Math.max(0, items.length - STREAMED_TAIL);
  for (; index >= tailEnd; index -= 1) {
    if (items[index]!.id === id) return index;
  }
  const prefix = idPrefix(lastIdPrefixes, items, true);
  const end = prefix?.length ?? 0;
  for (; index >= end; index -= 1) {
    if (items[index]!.id === id) return index;
  }
  return prefix?.indexes.get(id) ?? -1;
}

// Every id of `items` keeps its index in `next`.
function shareIdPrefixes(items: ReadonlyArray<Identified>, next: ReadonlyArray<Identified>): void {
  const first = firstIdPrefixes.get(items);
  if (first !== undefined) firstIdPrefixes.set(next, first);
  const last = lastIdPrefixes.get(items);
  if (last !== undefined) lastIdPrefixes.set(next, last);
}

function appendById<T extends Identified>(items: ReadonlyArray<T>, item: T): ReadonlyArray<T> {
  const next = appendProjectionArrayItem(items, item);
  shareIdPrefixes(items, next);
  return next;
}

function replaceById<T extends Identified>(
  items: ReadonlyArray<T>,
  index: number,
  item: T,
): ReadonlyArray<T> {
  const next = replaceProjectionArrayItem(items, index, item);
  shareIdPrefixes(items, next);
  return next;
}

function findEntity<T extends Identified>(items: ReadonlyArray<T>, id: unknown): T | undefined {
  const index = findEntityIndex(items, id);
  return index === -1 ? undefined : items[index];
}

function upsertEntity<T extends Identified>(items: ReadonlyArray<T>, item: T): ReadonlyArray<T> {
  const index = findEntityIndex(items, item.id);
  if (index === -1) return appendById(items, item);
  return replaceById(items, index, item);
}

// The server's reasoning preview is the settled text with whitespace collapsed, cut with `…`.
// A mismatch means the provider corrected the text, so prior streamed text is stale.
function reasoningPreviewMatches(preview: string, text: string): boolean {
  const collapse = (value: string) => value.replace(/\s+/gu, " ").trim();
  return collapse(text).startsWith(
    collapse(preview.endsWith("…") ? preview.slice(0, -1) : preview),
  );
}

// A deduped item repeats a record the stream just sent, so search newest first.
function latestBodies(projection: OrchestrationV2ThreadProjection): DedupedBodySource {
  return {
    messageText: (id) => {
      const index = findLastIdIndex(projection.messages, id);
      return index === -1 ? undefined : projection.messages[index]!.text;
    },
    checkpointFiles: (id) => {
      const index = findLastIdIndex(projection.checkpoints, id);
      return index === -1 ? undefined : projection.checkpoints[index]!.files;
    },
    subagent: (id) => {
      const index = findLastIdIndex(projection.subagents, id);
      return index === -1 ? undefined : projection.subagents[index];
    },
  };
}

function removeVisibleItem(
  rows: OrchestrationV2ThreadProjection["visibleTurnItems"],
  sourceItemId: OrchestrationV2TurnItem["id"],
): OrchestrationV2ThreadProjection["visibleTurnItems"] {
  const index = rows.findIndex((row) => row.sourceItemId === sourceItemId);
  if (index === -1) return rows;
  return renumberVisibleItems([...rows.slice(0, index), ...rows.slice(index + 1)]);
}

function renumberVisibleItems(
  rows: OrchestrationV2ThreadProjection["visibleTurnItems"],
): OrchestrationV2ThreadProjection["visibleTurnItems"] {
  return rows.map((row, position) => (row.position === position ? row : { ...row, position }));
}

function shouldShowLocalTurnItem(
  projection: OrchestrationV2ThreadProjection,
  item: OrchestrationV2TurnItem,
): boolean {
  return isOrchestrationV2TurnItemVisible({
    item,
    runs: projection.runs,
    attempts: projection.attempts,
    items: projection.turnItems,
  });
}

function activeVisibleTurnItems(
  projection: OrchestrationV2ThreadProjection,
  restoreQueued?: { readonly runId?: OrchestrationV2Run["id"] },
): OrchestrationV2ThreadProjection["visibleTurnItems"] {
  const rows = projection.visibleTurnItems;
  const isVisible = createOrchestrationV2TurnItemVisibility({
    runs: projection.runs,
    attempts: projection.attempts,
    items: projection.turnItems,
  });
  // A queued message may already be visible, especially when reopening a cache. Match
  // those rows during the visibility pass instead of searching the timeline for each one.
  let queued: Map<OrchestrationV2TurnItem["id"], OrchestrationV2TurnItem> | undefined;
  if (restoreQueued !== undefined) {
    for (const item of projection.turnItems) {
      if (
        item.type === "user_message" &&
        item.inputIntent === "queued_turn" &&
        (restoreQueued.runId === undefined || item.runId === restoreQueued.runId) &&
        isVisible(item)
      ) {
        queued ??= new Map();
        queued.set(item.id, item);
      }
    }
  }
  let next: Array<(typeof rows)[number]> | null = null;
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    if (row.visibility === "local") {
      if (!isVisible(row.item)) {
        next ??= rows.slice(0, index);
        continue;
      }
      const item = queued?.get(row.sourceItemId);
      if (item && item.threadId === row.sourceThreadId && item.ordinal === row.item.ordinal) {
        queued?.delete(item.id);
        if (item !== row.item) {
          next ??= rows.slice(0, index);
          next.push({ ...row, item });
          continue;
        }
      }
    }
    next?.push(row);
  }
  let visibleTurnItems = next === null ? rows : renumberVisibleItems(next);
  if (queued) {
    for (const item of queued.values()) {
      visibleTurnItems = upsertVisibleTurnItem(
        { ...projection, visibleTurnItems },
        item,
        false,
        null,
      );
    }
  }
  return visibleTurnItems;
}

function oldestLocalTurnOrdinal(
  rows: OrchestrationV2ThreadProjection["visibleTurnItems"],
): number | null {
  let oldest: number | null = null;
  for (const row of rows) {
    if (row.visibility !== "local") continue;
    if (oldest === null || row.item.ordinal < oldest) {
      oldest = row.item.ordinal;
    }
  }
  return oldest;
}

const UNFINISHED_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

function shouldDropMissingPartialTurnItem(
  projection: OrchestrationV2ThreadProjection,
  item: OrchestrationV2TurnItem,
  latestLocalTurnOrdinal: number | null | undefined,
): boolean {
  // A queued run keeps the ordinal it got when queued, so a steer sent later
  // can raise the watermark past it. Items of a run that has not finished are
  // new, not unloaded history: the first lands while the run is still queued,
  // and a bounded window can start after the ones before it.
  if (
    item.runId !== null &&
    projection.runs.some((run) => run.id === item.runId && UNFINISHED_RUN_STATUSES.has(run.status))
  ) {
    return false;
  }
  if (projection.visibleTurnItems.some((row) => row.sourceItemId === item.id)) {
    return false;
  }
  if (item.runId === null) {
    return isBelowPartialWindow(projection, item, latestLocalTurnOrdinal);
  }
  if (
    projection.visibleTurnItems.some(
      (row) =>
        row.visibility === "local" &&
        row.item.runId === item.runId &&
        row.item.ordinal <= item.ordinal,
    )
  ) {
    return false;
  }
  return isBelowPartialWindow(projection, item, latestLocalTurnOrdinal);
}

function isBelowPartialWindow(
  projection: OrchestrationV2ThreadProjection,
  item: OrchestrationV2TurnItem,
  latestLocalTurnOrdinal: number | null | undefined,
): boolean {
  if (
    latestLocalTurnOrdinal !== null &&
    latestLocalTurnOrdinal !== undefined &&
    item.ordinal <= latestLocalTurnOrdinal
  ) {
    return true;
  }
  const oldest = oldestLocalTurnOrdinal(projection.visibleTurnItems);
  return oldest !== null && item.ordinal < oldest;
}

type VisibleRows = OrchestrationV2ThreadProjection["visibleTurnItems"];
type VisibleOrderMeta = { readonly monotonic: boolean; readonly maxLocalOrdinal: number };

const visibleSourceIdPrefixes = new WeakMap<VisibleRows, IdPrefix>();
const visibleOrderMetas = new WeakMap<VisibleRows, VisibleOrderMeta>();

function visibleSourceIdPrefix(rows: VisibleRows): IdPrefix | undefined {
  if (rows.length < MIN_INDEXED_LENGTH) return undefined;
  const cached = visibleSourceIdPrefixes.get(rows);
  if (cached !== undefined && rows.length - cached.length <= MAX_UNINDEXED_SUFFIX) return cached;
  const indexes = new Map<unknown, number>();
  for (let index = 0; index < rows.length; index += 1) {
    indexes.set(rows[index]!.sourceItemId, index);
  }
  const prefix = { indexes, length: rows.length };
  visibleSourceIdPrefixes.set(rows, prefix);
  return prefix;
}

function findLastVisibleRowIndex(rows: VisibleRows, sourceItemId: unknown): number {
  let index = rows.length - 1;
  const tailEnd = Math.max(0, rows.length - STREAMED_TAIL);
  for (; index >= tailEnd; index -= 1) {
    if (rows[index]!.sourceItemId === sourceItemId) return index;
  }
  const prefix = visibleSourceIdPrefix(rows);
  const end = prefix?.length ?? 0;
  for (; index >= end; index -= 1) {
    if (rows[index]!.sourceItemId === sourceItemId) return index;
  }
  return prefix?.indexes.get(sourceItemId) ?? -1;
}

function getVisibleOrderMeta(rows: VisibleRows): VisibleOrderMeta {
  const cached = visibleOrderMetas.get(rows);
  if (cached !== undefined) return cached;
  let monotonic = true;
  let maxLocalOrdinal = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    if (row.position !== index) {
      monotonic = false;
    }
    if (row.visibility === "local") {
      if (row.item.ordinal > maxLocalOrdinal) {
        maxLocalOrdinal = row.item.ordinal;
      }
    }
  }
  const meta = { monotonic, maxLocalOrdinal };
  visibleOrderMetas.set(rows, meta);
  return meta;
}

function shareVisibleMeta(
  previous: VisibleRows,
  next: VisibleRows,
  nextMeta: VisibleOrderMeta | undefined,
): void {
  const prefix = visibleSourceIdPrefixes.get(previous);
  if (prefix !== undefined) visibleSourceIdPrefixes.set(next, prefix);
  if (nextMeta !== undefined) visibleOrderMetas.set(next, nextMeta);
}

function runAffectsVisibility(run: OrchestrationV2Run | undefined): boolean {
  if (run === undefined) return false;
  return (
    run.status === "rolled_back" ||
    run.status === "queued" ||
    (run.status === "cancelled" && run.startedAt == null)
  );
}

function upsertVisibleTurnItem(
  projection: OrchestrationV2ThreadProjection,
  item: OrchestrationV2TurnItem,
  partialTimeline: boolean,
  latestLocalTurnOrdinal: number | null | undefined,
): OrchestrationV2ThreadProjection["visibleTurnItems"] {
  const rows = projection.visibleTurnItems;
  const index = findLastVisibleRowIndex(rows, item.id);
  const next = {
    position: 0,
    visibility: "local" as const,
    sourceThreadId: item.threadId,
    sourceItemId: item.id,
    item,
  };
  const previous = index === -1 ? undefined : rows[index]!;
  if (
    previous !== undefined &&
    previous.visibility === next.visibility &&
    previous.sourceThreadId === next.sourceThreadId
  ) {
    if (previous.item === item) return rows;
    if (previous.item.ordinal === item.ordinal) {
      const updated = replaceProjectionArrayItem(rows, index, {
        ...next,
        position: previous.position,
      });
      shareVisibleMeta(rows, updated, visibleOrderMetas.get(rows));
      return updated;
    }
  }
  if (
    index === -1 &&
    partialTimeline &&
    shouldDropMissingPartialTurnItem(projection, item, latestLocalTurnOrdinal)
  ) {
    return rows;
  }
  if (index === -1) {
    const meta = getVisibleOrderMeta(rows);
    if (meta.monotonic && item.ordinal > meta.maxLocalOrdinal) {
      const appended = appendProjectionArrayItem(rows, { ...next, position: rows.length });
      shareVisibleMeta(rows, appended, { monotonic: true, maxLocalOrdinal: item.ordinal });
      return appended;
    }
  }
  // The item goes before the first later local row, as if its old row were
  // removed first. Inserts, reorders, and inherited-to-local changes need
  // this ordering pass; replacements above preserve every other row.
  let insertion = rows.length;
  for (let candidate = 0; candidate < rows.length; candidate += 1) {
    const row = rows[candidate]!;
    if (
      candidate !== index &&
      row.visibility === "local" &&
      (row.item.ordinal > item.ordinal ||
        (row.item.ordinal === item.ordinal &&
          String(row.item.id).localeCompare(String(item.id)) > 0))
    ) {
      insertion = candidate;
      break;
    }
  }
  const updated: Array<(typeof rows)[number]> = [];
  for (let source = 0; source < rows.length; source += 1) {
    if (source === insertion) updated.push(next);
    if (source !== index) updated.push(rows[source]!);
  }
  if (insertion === rows.length) updated.push(next);
  for (let position = 0; position < updated.length; position += 1) {
    const row = updated[position]!;
    if (row.position !== position) updated[position] = { ...row, position };
  }
  return updated;
}

// Older caches can retain delivered queued input hidden by the former visibility rule.
// Request cards retained outside the window must not be pulled into the timeline.
export function restoreCachedProjectionVisibility(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection {
  const visibleTurnItems = activeVisibleTurnItems(projection, {});
  return visibleTurnItems === projection.visibleTurnItems
    ? projection
    : { ...projection, visibleTurnItems };
}

export function applyOrchestrationV2ProjectionEvent(
  projection: OrchestrationV2ThreadProjection | null,
  event: OrchestrationV2DomainEvent,
  options?: ApplyOrchestrationV2ProjectionEventOptions,
): OrchestrationV2ThreadProjection | null {
  if (projection === null || event.threadId !== projection.thread.id) return projection;

  const partialTimeline = options?.partialTimeline === true;
  const latestLocalTurnOrdinal = options?.latestLocalTurnOrdinal;
  const base = event.cleanup === true ? projection : { ...projection, updatedAt: event.occurredAt };
  switch (event.type) {
    case "thread.pull-request-link-updated":
      return {
        ...projection,
        thread: applyThreadPullRequestLinkUpdate(projection.thread, event.payload),
      };
    case "thread.created":
    case "thread.archived":
    case "thread.unarchived":
    case "thread.deleted":
    case "thread.settled":
    case "thread.unsettled":
    case "thread.snoozed":
    case "thread.unsnoozed":
    case "thread.auto-settle-set":
    case "thread.pinned":
    case "thread.unpinned":
    case "thread.pin-reordered":
    case "thread.metadata-updated":
    case "thread.runtime-mode-updated":
    case "thread.interaction-mode-updated":
    case "thread.model-selection-updated":
    case "thread.provider-switched":
    case "thread.guest-share-updated":
      return { ...base, thread: event.payload };
    // Reordering and PR refreshes keep the orchestrator's activity time, as the server does.
    case "thread.active-reordered":
    case "thread.pull-request-synced":
    case "thread.issue-synced":
      return { ...base, thread: event.payload, updatedAt: event.payload.updatedAt };
    // Visited tracking, tags and tool overrides are not activity: skip the updatedAt bump.
    case "thread.visited":
    case "thread.tags-updated":
    case "thread.tool-overrides-updated":
    case "thread.marked-unread":
      return { ...projection, thread: event.payload };
    case "thread.visit-recorded":
      return {
        ...projection,
        thread: applyOrchestrationV2ThreadVisit(projection.thread, event.payload),
      };
    case "run.created":
    case "run.updated": {
      // Lifecycle updates carry the run as it was when the turn started. What the run returned
      // is written by its own event, and an update without it must not take it away.
      const known = findEntity(base.runs, event.payload.id);
      const run =
        event.payload.output === undefined && known?.output !== undefined
          ? { ...event.payload, output: known.output }
          : event.payload;
      const next = { ...base, runs: upsertEntity(base.runs, run) };
      if (!runAffectsVisibility(known) && !runAffectsVisibility(run)) {
        return next;
      }
      const leftQueue = known?.status === "queued" && run.status !== "queued";
      return {
        ...next,
        visibleTurnItems: activeVisibleTurnItems(next, leftQueue ? { runId: run.id } : undefined),
      };
    }
    case "run.background-work-cancelled":
      return {
        ...base,
        runs: base.runs.map((run) =>
          run.id === event.payload.runId
            ? {
                ...run,
                restartCancelledBackgroundWork: event.payload.restartCancelledBackgroundWork,
              }
            : run,
        ),
      };
    case "run.output-submitted":
      return {
        ...base,
        runs: base.runs.map((run) =>
          run.id === event.payload.runId ? { ...run, output: event.payload.output } : run,
        ),
      };
    case "run-attempt.created":
    case "run-attempt.updated": {
      const known = findEntity(base.attempts, event.payload.id);
      const next = { ...base, attempts: upsertEntity(base.attempts, event.payload) };
      if (known?.status !== "superseded" && event.payload.status !== "superseded") {
        return next;
      }
      return { ...next, visibleTurnItems: activeVisibleTurnItems(next) };
    }
    case "node.updated":
      return { ...base, nodes: upsertEntity(base.nodes, event.payload) };
    case "subagent.updated":
      return {
        ...base,
        subagents: upsertEntity(
          base.subagents,
          restoreSubagentBodies(event.payload, findEntity(base.subagents, event.payload.id)),
        ),
      };
    // Session lifecycle is not activity, as on the server.
    case "provider-session.attached":
    case "provider-session.updated":
      return {
        ...projection,
        providerSessions: upsertEntity(projection.providerSessions, event.payload),
      };
    case "provider-session.detached":
      return {
        ...projection,
        providerSessions: projection.providerSessions.filter(
          (session) => session.id !== event.payload.providerSessionId,
        ),
      };
    case "provider-thread.updated":
      return {
        ...base,
        thread:
          event.payload.appThreadId === base.thread.id &&
          !isQueuedProviderThreadPlaceholder(event.payload)
            ? { ...base.thread, activeProviderThreadId: event.payload.id }
            : base.thread,
        providerThreads: upsertEntity(base.providerThreads, event.payload),
      };
    case "provider-turn.updated":
      return {
        ...base,
        providerTurns: upsertEntity(
          base.providerTurns,
          withPreviousProviderTurnUsage(base.providerTurns, event.payload),
        ),
      };
    case "runtime-request.updated":
      return { ...base, runtimeRequests: upsertEntity(base.runtimeRequests, event.payload) };
    case "message.updated":
      return { ...base, messages: upsertEntity(base.messages, event.payload) };
    case "plan.updated":
      return { ...base, plans: upsertEntity(base.plans, event.payload) };
    case "turn-item.updated": {
      let payload = restoreTurnItemBodies(event.payload, latestBodies(projection));
      const itemIndex = findLastIdIndex(projection.turnItems, payload.id);
      const previous = itemIndex === -1 ? undefined : projection.turnItems[itemIndex];
      const deferredWork = previous?.deferredWork;
      if (deferredWork !== undefined) payload = { ...payload, deferredWork };
      if (
        payload.type === "reasoning" &&
        payload.textOmitted === true &&
        previous?.type === "reasoning" &&
        previous.textOmitted !== true &&
        previous.text.length > payload.text.length &&
        reasoningPreviewMatches(payload.text, previous.text)
      ) {
        // Keep already-streamed text on screen while `textOmitted` triggers the final detail fetch.
        payload = { ...payload, text: previous.text };
      }
      if (
        partialTimeline &&
        itemIndex === -1 &&
        shouldDropMissingPartialTurnItem(projection, payload, latestLocalTurnOrdinal)
      ) {
        return projection;
      }
      const turnItems =
        itemIndex === -1
          ? appendById(projection.turnItems, payload)
          : replaceById(projection.turnItems, itemIndex, payload);
      const next = { ...base, turnItems };
      // Only interrupt requests can change another item's visibility. Streaming
      // text/tool updates must not recheck every row against every run.
      const visible =
        payload.type === "run_interrupt_request" || previous?.type === "run_interrupt_request"
          ? { ...next, visibleTurnItems: activeVisibleTurnItems(next) }
          : next;
      return {
        ...next,
        visibleTurnItems: shouldShowLocalTurnItem(next, payload)
          ? upsertVisibleTurnItem(visible, payload, partialTimeline, latestLocalTurnOrdinal)
          : removeVisibleItem(visible.visibleTurnItems, payload.id),
      };
    }
    case "checkpoint-scope.created":
      return { ...base, checkpointScopes: upsertEntity(base.checkpointScopes, event.payload) };
    case "checkpoint.captured":
      return { ...base, checkpoints: upsertEntity(base.checkpoints, event.payload) };
    case "checkpoint.rollback-requested":
      return base;
    case "context-handoff.updated":
      return { ...base, contextHandoffs: upsertEntity(base.contextHandoffs, event.payload) };
    case "context-transfer.created":
    case "context-transfer.updated":
      return { ...base, contextTransfers: upsertEntity(base.contextTransfers, event.payload) };
  }
}

function applyTurnItemTextDelta(
  projection: OrchestrationV2ThreadProjection,
  input: {
    readonly id: TurnItemId;
    readonly expectedType: "any" | "assistant_message" | "proposed_plan";
    readonly expectedRecordId?: MessageId | PlanId;
    readonly offset: number;
    readonly chunk: string;
    readonly occurredAt: DateTime.Utc;
    readonly updatedAt: DateTime.Utc;
    readonly done?: true;
  },
  options?: ApplyOrchestrationV2ProjectionEventOptions,
): OrchestrationV2ThreadProjection | null {
  let itemIndex = projection.turnItems.length - 1;
  while (itemIndex >= 0 && projection.turnItems[itemIndex]!.id !== input.id) {
    itemIndex -= 1;
  }
  if (itemIndex === -1) return null;
  const existing = projection.turnItems[itemIndex]!;
  if (
    existing.type !== "assistant_message" &&
    existing.type !== "reasoning" &&
    existing.type !== "proposed_plan"
  ) {
    return null;
  }
  if (input.expectedType !== "any" && existing.type !== input.expectedType) {
    return null;
  }
  if (
    input.expectedType === "assistant_message" &&
    existing.type === "assistant_message" &&
    existing.messageId !== input.expectedRecordId
  ) {
    return null;
  }
  if (
    input.expectedType === "proposed_plan" &&
    existing.type === "proposed_plan" &&
    existing.planId !== input.expectedRecordId
  ) {
    return null;
  }
  if (!existing.streaming || existing.status !== "running") return null;

  const previousText = existing.type === "proposed_plan" ? existing.markdown : existing.text;
  if (previousText.length !== input.offset) return null;

  const nextText = `${previousText}${input.chunk}`;
  const nextStatus = input.done === true ? ("completed" as const) : existing.status;
  const nextStreaming = input.done === true ? false : existing.streaming;
  const nextCompletedAt = input.done === true ? input.updatedAt : existing.completedAt;
  const nextItem: OrchestrationV2TurnItem =
    existing.type === "proposed_plan"
      ? {
          ...existing,
          status: nextStatus,
          streaming: nextStreaming,
          completedAt: nextCompletedAt,
          markdown: nextText,
          updatedAt: input.updatedAt,
        }
      : {
          ...existing,
          status: nextStatus,
          streaming: nextStreaming,
          completedAt: nextCompletedAt,
          text: nextText,
          updatedAt: input.updatedAt,
        };

  const partialTimeline = options?.partialTimeline === true;
  const latestLocalTurnOrdinal = options?.latestLocalTurnOrdinal;
  const turnItems = replaceById(projection.turnItems, itemIndex, nextItem);
  const next = { ...projection, updatedAt: input.occurredAt, turnItems };
  const rows = projection.visibleTurnItems;
  for (let visibleIndex = rows.length - 1; visibleIndex >= 0; visibleIndex -= 1) {
    const row = rows[visibleIndex]!;
    if (row.sourceItemId === nextItem.id) {
      if (
        row.visibility === "local" &&
        row.sourceThreadId === nextItem.threadId &&
        row.item.ordinal === nextItem.ordinal
      ) {
        return {
          ...next,
          visibleTurnItems: replaceProjectionArrayItem(rows, visibleIndex, {
            ...row,
            item: nextItem,
          }),
        };
      }
      break;
    }
  }
  return {
    ...next,
    visibleTurnItems: shouldShowLocalTurnItem(next, nextItem)
      ? upsertVisibleTurnItem(next, nextItem, partialTimeline, latestLocalTurnOrdinal)
      : removeVisibleItem(next.visibleTurnItems, nextItem.id),
  };
}

/** Returns null when the delta's base record or offset does not match so callers can resync. */
export function applyOrchestrationV2ThreadTextDelta(
  projection: OrchestrationV2ThreadProjection | null,
  delta: OrchestrationV2ThreadTextDelta,
  options?: ApplyOrchestrationV2ProjectionEventOptions,
): OrchestrationV2ThreadProjection | null {
  if (projection === null) return null;
  switch (delta.target) {
    case "message": {
      let messageIndex = projection.messages.length - 1;
      while (messageIndex >= 0 && projection.messages[messageIndex]!.id !== delta.id) {
        messageIndex -= 1;
      }
      if (messageIndex === -1) return null;
      const existing = projection.messages[messageIndex]!;
      if (!existing.streaming || existing.text.length !== delta.offset) return null;
      const messageUpdatedAt = delta.updatedAt ?? delta.occurredAt;
      const nextMessage = {
        ...existing,
        text: `${existing.text}${delta.chunk}`,
        updatedAt: messageUpdatedAt,
        streaming: delta.done === true ? false : existing.streaming,
      };
      const messages = replaceById(projection.messages, messageIndex, nextMessage);
      const nextProjection: OrchestrationV2ThreadProjection = {
        ...projection,
        updatedAt: delta.occurredAt,
        messages,
      };
      if (delta.mirrorItemId === undefined) return nextProjection;
      return applyTurnItemTextDelta(
        nextProjection,
        {
          id: delta.mirrorItemId,
          expectedType: "assistant_message",
          expectedRecordId: delta.id,
          offset: delta.offset,
          chunk: delta.chunk,
          occurredAt: delta.occurredAt,
          updatedAt: delta.mirrorUpdatedAt ?? messageUpdatedAt,
          ...(delta.done === true ? { done: true as const } : {}),
        },
        options,
      );
    }
    case "turn-item":
      return applyTurnItemTextDelta(
        projection,
        {
          id: delta.id,
          expectedType: "any",
          offset: delta.offset,
          chunk: delta.chunk,
          occurredAt: delta.occurredAt,
          updatedAt: delta.updatedAt ?? delta.occurredAt,
          ...(delta.done === true ? { done: true as const } : {}),
        },
        options,
      );
    case "plan": {
      let planIndex = projection.plans.length - 1;
      while (planIndex >= 0 && projection.plans[planIndex]!.id !== delta.id) {
        planIndex -= 1;
      }
      if (planIndex === -1) return null;
      const existing = projection.plans[planIndex]!;
      if (
        existing.kind !== "proposed_plan" ||
        (existing.status !== "draft" && existing.status !== "active") ||
        existing.markdown.length !== delta.offset
      ) {
        return null;
      }
      const nextPlan = {
        ...existing,
        markdown: `${existing.markdown}${delta.chunk}`,
      };
      const plans = replaceById(projection.plans, planIndex, nextPlan);
      const nextProjection: OrchestrationV2ThreadProjection = {
        ...projection,
        updatedAt: delta.occurredAt,
        plans,
      };
      if (delta.mirrorItemId === undefined) return nextProjection;
      return applyTurnItemTextDelta(
        nextProjection,
        {
          id: delta.mirrorItemId,
          expectedType: "proposed_plan",
          expectedRecordId: delta.id,
          offset: delta.offset,
          chunk: delta.chunk,
          occurredAt: delta.occurredAt,
          updatedAt: delta.mirrorUpdatedAt ?? delta.occurredAt,
        },
        options,
      );
    }
  }
}
