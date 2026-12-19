import {
  OrchestrationV2ConversationMessage,
  OrchestrationV2PlanArtifact,
  OrchestrationV2TurnItem,
  type MessageId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2ThreadTextDelta,
  type PlanId,
  type TurnItemId,
} from "@t3tools/contracts";
import type * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { omitLocalVisibleTurnItems } from "@t3tools/shared/orchestrationV2BoundedSnapshot";
import { dedupeSnapshotBodies } from "@t3tools/shared/orchestrationV2DedupedBodies";

import { extendsPrefix } from "./assistantStreaming.ts";
import { estimateSerializedBytes } from "./LiveStreamBudget.ts";
import {
  buildBoundedThreadProjection,
  type BoundedProjectionResult,
  type DetachedPrompt,
} from "./threadHistoryPaging.ts";
import {
  capProjectionCheckpointFilesForWire,
  compactProjectionItemBodiesForWire,
  projectThreadProjectionForWire,
} from "./WireProjection.ts";

export const THREAD_RESUME_MAX_REPLAY_EVENTS = 128;

export const THREAD_RESUME_MAX_REPLAY_ENCODED_BYTES = 1_048_576;

/** Decoded objects and temporary strings exceed stored JSON size, even before wire slimming. */
const THREAD_RESUME_MAX_RAW_PAYLOAD_BYTES = 1_048_576;

export function isThreadReplayRawPayloadSafe(rawPayloadBytes: number): boolean {
  return rawPayloadBytes <= THREAD_RESUME_MAX_RAW_PAYLOAD_BYTES;
}

export function threadReplayEncodedBytes(
  items: ReadonlyArray<unknown>,
  limit: number = THREAD_RESUME_MAX_REPLAY_ENCODED_BYTES,
): number {
  let total = 0;
  for (const item of items) {
    if (item !== null && typeof item === "object") {
      total += estimateSerializedBytes(item);
    } else {
      const encoded = JSON.stringify(item);
      total += Buffer.byteLength(encoded ?? "", "utf8");
    }
    if (total > limit) break;
  }
  return total;
}

type ThreadSnapshotStreamItem = Extract<
  OrchestrationV2ThreadStreamItem,
  { readonly kind: "snapshot" }
>;

export function boundedSnapshotResponseFields(input: {
  readonly bounded: BoundedProjectionResult;
  readonly compactTurnItems: boolean;
  readonly dedupeBodies: boolean;
  readonly compactIds: boolean;
  readonly compactItemBodies?: boolean;
  readonly compactItemFields?: boolean;
  readonly compactRecords?: boolean;
}) {
  const { bounded } = input;
  const capped = capProjectionCheckpointFilesForWire(bounded.projection);
  const compacted =
    input.compactItemBodies === true ? compactProjectionItemBodiesForWire(capped) : capped;
  // Dedupe keeps shared items one object, which the compaction's identity check needs.
  const projection = input.dedupeBodies ? dedupeSnapshotBodies(compacted) : compacted;
  const compactProjection = input.compactTurnItems ? omitLocalVisibleTurnItems(projection) : null;
  return {
    projection: compactProjection ?? projection,
    historyCursor: bounded.historyCursor,
    hasMoreHistory: bounded.hasMoreHistory,
    latestLocalTurnOrdinal: bounded.latestLocalTurnOrdinal,
    ...(bounded.historyGapCursor === undefined
      ? {}
      : { historyGapCursor: bounded.historyGapCursor }),
    ...(compactProjection === null ? {} : { turnItemsOmitLocalVisible: true as const }),
    ...(input.compactIds ? { idTable: true as const } : {}),
    ...(input.compactItemFields ? { compactItemFields: true as const } : {}),
    ...(input.compactRecords ? { compactRecords: true as const } : {}),
  };
}

export function buildBoundedThreadStreamSnapshot(input: {
  readonly snapshotSequence: number;
  readonly projection: OrchestrationV2ThreadProjection;
  readonly compactTurnItems?: boolean;
  readonly dedupeBodies?: boolean;
  readonly compactIds?: boolean;
  readonly compactItemBodies?: boolean;
  readonly compactItemFields?: boolean;
  readonly compactRecords?: boolean;
  readonly pruneOffWindowMessages?: boolean;
  readonly detachedPrompt?: DetachedPrompt | undefined;
}): ThreadSnapshotStreamItem {
  const bounded = buildBoundedThreadProjection({
    snapshotSequence: input.snapshotSequence,
    projection: projectThreadProjectionForWire(input.projection),
    pruneOffWindowMessages: input.pruneOffWindowMessages === true,
    detachedPrompt: input.detachedPrompt,
  });
  return {
    kind: "snapshot",
    snapshotSequence: input.snapshotSequence,
    ...boundedSnapshotResponseFields({
      bounded,
      compactTurnItems: input.compactTurnItems === true,
      dedupeBodies: input.dedupeBodies === true,
      compactIds: input.compactIds === true,
      compactItemBodies: input.compactItemBodies === true,
      compactItemFields: input.compactItemFields === true,
      compactRecords: input.compactRecords === true,
    }),
  };
}

export type ThreadResumePlan =
  | {
      readonly mode: "replay";
      readonly afterSequence: number;
      readonly throughSequence: number;
    }
  | { readonly mode: "snapshot" };

/** Bound event count and encoded bytes; replace excessive replay with one current snapshot. */
export function decideThreadResume(input: {
  readonly afterSequence: number;
  readonly highWater: number;
  readonly replayEventCount: number;
  readonly replayEncodedBytes: number;
}): ThreadResumePlan {
  if (
    input.afterSequence > input.highWater ||
    input.replayEventCount > THREAD_RESUME_MAX_REPLAY_EVENTS ||
    input.replayEncodedBytes > THREAD_RESUME_MAX_REPLAY_ENCODED_BYTES
  ) {
    return { mode: "snapshot" };
  }
  return {
    mode: "replay",
    afterSequence: input.afterSequence,
    throughSequence: input.highWater,
  };
}

const LIVE_TEXT_DELTA_MEMORY = 32;

function deltaValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") {
    return false;
  }
  if (DateTime.isDateTime(left) && DateTime.isDateTime(right)) {
    return DateTime.toEpochMillis(left) === DateTime.toEpochMillis(right);
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    for (let index = 0; index < left.length; index++) {
      if (!deltaValuesEqual(left[index], right[index])) return false;
    }
    return true;
  }
  const leftObj = left as Readonly<Record<string, unknown>>;
  const rightObj = right as Readonly<Record<string, unknown>>;
  let leftCount = 0;
  for (const key in leftObj) {
    if (!Object.hasOwn(leftObj, key)) continue;
    leftCount++;
    if (!Object.hasOwn(rightObj, key) || !deltaValuesEqual(leftObj[key], rightObj[key])) {
      return false;
    }
  }
  let rightCount = 0;
  for (const key in rightObj) {
    if (Object.hasOwn(rightObj, key)) rightCount++;
  }
  return leftCount === rightCount;
}

function sameRecordExcept(
  left: object,
  right: object,
  ignore1: string,
  ignore2?: string,
  ignore3?: string,
  ignore4?: string,
  ignore5?: string,
): boolean {
  const leftObj = left as Readonly<Record<string, unknown>>;
  const rightObj = right as Readonly<Record<string, unknown>>;
  let leftCount = 0;
  for (const key in leftObj) {
    if (!Object.hasOwn(leftObj, key)) continue;
    leftCount++;
    if (
      key === ignore1 ||
      key === ignore2 ||
      key === ignore3 ||
      key === ignore4 ||
      key === ignore5
    ) {
      continue;
    }
    if (!Object.hasOwn(rightObj, key) || !deltaValuesEqual(leftObj[key], rightObj[key])) {
      return false;
    }
  }
  let rightCount = 0;
  for (const key in rightObj) {
    if (!Object.hasOwn(rightObj, key)) continue;
    rightCount++;
    if (
      key !== ignore1 &&
      key !== ignore2 &&
      key !== ignore3 &&
      key !== ignore4 &&
      key !== ignore5 &&
      !Object.hasOwn(leftObj, key)
    ) {
      return false;
    }
  }
  return leftCount === rightCount;
}

type StreamableTextTurnItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "assistant_message" | "reasoning" | "proposed_plan" }
>;
type StreamableProposedPlan = Extract<
  OrchestrationV2PlanArtifact,
  { readonly kind: "proposed_plan" }
>;
type ThreadEventStreamItem = Extract<OrchestrationV2ThreadStreamItem, { readonly kind: "event" }>;

function rememberBounded<K, V>(memory: Map<K, V>, key: K, value: V): void {
  memory.delete(key);
  memory.set(key, value);
  if (memory.size > LIVE_TEXT_DELTA_MEMORY) {
    memory.delete(memory.keys().next().value as K);
  }
}

function sameInstant(left: DateTime.Utc, right: DateTime.Utc): boolean {
  return DateTime.toEpochMillis(left) === DateTime.toEpochMillis(right);
}

function sameNullableInstant(left: DateTime.Utc | null, right: DateTime.Utc | null): boolean {
  return left === right || (left !== null && right !== null && sameInstant(left, right));
}

function isStreamableTextTurnItem(item: OrchestrationV2TurnItem): item is StreamableTextTurnItem {
  return (
    item.type === "assistant_message" || item.type === "reasoning" || item.type === "proposed_plan"
  );
}

function isStreamableProposedPlan(
  plan: OrchestrationV2PlanArtifact,
): plan is StreamableProposedPlan {
  return plan.kind === "proposed_plan" && (plan.status === "draft" || plan.status === "active");
}

function turnItemText(item: StreamableTextTurnItem): string {
  return item.type === "proposed_plan" ? item.markdown : item.text;
}

function sameTurnItemExceptStreamingFields(
  previous: StreamableTextTurnItem,
  next: StreamableTextTurnItem,
): boolean {
  if (previous.type !== next.type) {
    return false;
  }
  if (previous.type === "proposed_plan") {
    return sameRecordExcept(
      previous,
      next,
      "markdown",
      "updatedAt",
      "streaming",
      "status",
      "completedAt",
    );
  }
  return sameRecordExcept(
    previous,
    next,
    "text",
    "updatedAt",
    "streaming",
    "status",
    "completedAt",
  );
}

function matchMessageDelta(
  previous: OrchestrationV2ConversationMessage | undefined,
  item: ThreadEventStreamItem & {
    readonly event: Extract<ThreadEventStreamItem["event"], { readonly type: "message.updated" }>;
  },
) {
  const next = item.event.payload;
  if (
    previous === undefined ||
    !previous.streaming ||
    previous.id !== next.id ||
    previous.role !== next.role ||
    !extendsPrefix(next.text, previous.text) ||
    !sameRecordExcept(previous, next, "text", "updatedAt", "streaming")
  ) {
    return null;
  }
  return {
    offset: previous.text.length,
    chunk: next.text.slice(previous.text.length),
    done: !next.streaming,
    occurredAt: item.event.occurredAt,
    updatedAt: next.updatedAt,
    next,
  } as const;
}

function matchTurnItemDelta(
  previous: StreamableTextTurnItem | undefined,
  item: ThreadEventStreamItem & {
    readonly event: Extract<ThreadEventStreamItem["event"], { readonly type: "turn-item.updated" }>;
  },
) {
  const next = item.event.payload;
  if (
    previous === undefined ||
    !isStreamableTextTurnItem(next) ||
    previous.type !== next.type ||
    !previous.streaming ||
    previous.status !== "running" ||
    (next.type === "assistant_message" && next.textOmitted === true)
  ) {
    return null;
  }
  let done = false;
  if (next.streaming) {
    if (next.status !== "running" || !sameNullableInstant(next.completedAt, previous.completedAt)) {
      return null;
    }
  } else {
    if (
      next.status !== "completed" ||
      next.completedAt === null ||
      !sameInstant(next.completedAt, next.updatedAt)
    ) {
      return null;
    }
    done = true;
  }
  const previousText = turnItemText(previous);
  const nextText = turnItemText(next);
  if (
    !extendsPrefix(nextText, previousText) ||
    !sameTurnItemExceptStreamingFields(previous, next)
  ) {
    return null;
  }
  return {
    offset: previousText.length,
    chunk: nextText.slice(previousText.length),
    done,
    occurredAt: item.event.occurredAt,
    updatedAt: next.updatedAt,
    next,
  } as const;
}

function matchPlanDelta(
  previous: StreamableProposedPlan | undefined,
  item: ThreadEventStreamItem & {
    readonly event: Extract<ThreadEventStreamItem["event"], { readonly type: "plan.updated" }>;
  },
) {
  const next = item.event.payload;
  if (
    previous === undefined ||
    !isStreamableProposedPlan(next) ||
    previous.status !== next.status ||
    !extendsPrefix(next.markdown, previous.markdown) ||
    !sameRecordExcept(previous, next, "markdown")
  ) {
    return null;
  }
  return {
    offset: previous.markdown.length,
    chunk: next.markdown.slice(previous.markdown.length),
    occurredAt: item.event.occurredAt,
    next,
  } as const;
}

function makeLiveTextDeltaBatchEncoder(options?: {
  readonly compactDeltas?: boolean;
}): (
  items: Arr.NonEmptyReadonlyArray<OrchestrationV2ThreadStreamItem>,
) => Arr.NonEmptyReadonlyArray<OrchestrationV2ThreadStreamItem> {
  const compactDeltaMarker = options?.compactDeltas === true ? { compactDelta: true as const } : {};
  const messages = new Map<MessageId, OrchestrationV2ConversationMessage>();
  const turnItems = new Map<TurnItemId, StreamableTextTurnItem>();
  const plans = new Map<PlanId, StreamableProposedPlan>();

  const clear = () => {
    messages.clear();
    turnItems.clear();
    plans.clear();
  };

  const recordMessage = (message: OrchestrationV2ConversationMessage) => {
    if (message.streaming) rememberBounded(messages, message.id, message);
    else messages.delete(message.id);
  };

  const recordTurnItem = (turnItem: OrchestrationV2TurnItem) => {
    if (
      isStreamableTextTurnItem(turnItem) &&
      turnItem.streaming &&
      turnItem.status === "running" &&
      !(turnItem.type === "assistant_message" && turnItem.textOmitted === true)
    ) {
      rememberBounded(turnItems, turnItem.id, turnItem);
      return;
    }
    turnItems.delete(turnItem.id);
  };

  const recordPlan = (plan: OrchestrationV2PlanArtifact) => {
    if (isStreamableProposedPlan(plan)) rememberBounded(plans, plan.id, plan);
    else plans.delete(plan.id);
  };

  const seedFromSnapshot = (snapshot: ThreadSnapshotStreamItem) => {
    clear();
    const messageTextById = new Map(
      snapshot.projection.messages.map((message) => [message.id, message.text] as const),
    );
    for (const message of snapshot.projection.messages) {
      if (message.streaming) rememberBounded(messages, message.id, message);
    }
    for (const plan of snapshot.projection.plans) {
      if (isStreamableProposedPlan(plan)) rememberBounded(plans, plan.id, plan);
    }
    // Snapshots can omit local visible turnItems and blank mirrored message text; mirror what the client restores.
    const seedTurnItem = (turnItem: OrchestrationV2TurnItem) => {
      if (
        !isStreamableTextTurnItem(turnItem) ||
        !turnItem.streaming ||
        turnItem.status !== "running"
      ) {
        return;
      }
      if (turnItem.type === "assistant_message" && turnItem.textOmitted === true) {
        const restoredText = messageTextById.get(turnItem.messageId);
        if (restoredText === undefined) return;
        const { textOmitted: _textOmitted, ...rest } = turnItem;
        rememberBounded(turnItems, turnItem.id, { ...rest, text: restoredText });
        return;
      }
      rememberBounded(turnItems, turnItem.id, turnItem);
    };
    for (const turnItem of snapshot.projection.turnItems) seedTurnItem(turnItem);
    if (snapshot.turnItemsOmitLocalVisible === true) {
      for (const row of snapshot.projection.visibleTurnItems) {
        if (row.visibility === "local" || row.sourceThreadId === snapshot.projection.thread.id) {
          seedTurnItem(row.item);
        }
      }
    }
  };

  return (items) => {
    const out: Array<OrchestrationV2ThreadStreamItem> = [];
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]!;
      if (item.kind === "snapshot") {
        seedFromSnapshot(item);
        out.push(item);
        continue;
      }
      if (item.kind !== "event") {
        out.push(item);
        continue;
      }
      const { event } = item;
      if (event.type === "thread.deleted") {
        clear();
        out.push(item);
        continue;
      }
      if (event.type === "message.updated") {
        const matched = matchMessageDelta(messages.get(event.payload.id), { ...item, event });
        if (matched === null) {
          recordMessage(event.payload);
          out.push(item);
          continue;
        }
        const nextItem = items[index + 1];
        if (
          nextItem !== undefined &&
          nextItem.kind === "event" &&
          nextItem.event.type === "turn-item.updated" &&
          nextItem.event.threadId === event.threadId &&
          nextItem.sequence >= item.sequence &&
          nextItem.event.payload.type === "assistant_message" &&
          nextItem.event.payload.messageId === event.payload.id
        ) {
          const mirror = matchTurnItemDelta(turnItems.get(nextItem.event.payload.id), {
            ...nextItem,
            event: nextItem.event,
          });
          if (
            mirror !== null &&
            mirror.offset === matched.offset &&
            mirror.chunk === matched.chunk &&
            mirror.done === matched.done
          ) {
            recordMessage(matched.next);
            recordTurnItem(mirror.next);
            const occurredAt = mirror.occurredAt;
            const delta: OrchestrationV2ThreadTextDelta = {
              kind: "text-delta",
              sequence: nextItem.sequence,
              target: "message",
              id: matched.next.id,
              mirrorItemId: mirror.next.id,
              offset: matched.offset,
              chunk: matched.chunk,
              occurredAt,
              ...(sameInstant(matched.updatedAt, occurredAt)
                ? {}
                : { updatedAt: matched.updatedAt }),
              ...(sameInstant(mirror.updatedAt, matched.updatedAt)
                ? {}
                : { mirrorUpdatedAt: mirror.updatedAt }),
              ...(matched.done ? { done: true as const } : {}),
              ...compactDeltaMarker,
            };
            out.push(delta);
            index += 1;
            continue;
          }
        }
        recordMessage(matched.next);
        const delta: OrchestrationV2ThreadTextDelta = {
          kind: "text-delta",
          sequence: item.sequence,
          target: "message",
          id: matched.next.id,
          offset: matched.offset,
          chunk: matched.chunk,
          occurredAt: matched.occurredAt,
          ...(sameInstant(matched.updatedAt, matched.occurredAt)
            ? {}
            : { updatedAt: matched.updatedAt }),
          ...(matched.done ? { done: true as const } : {}),
          ...compactDeltaMarker,
        };
        out.push(delta);
        continue;
      }
      if (event.type === "plan.updated") {
        const matched = matchPlanDelta(plans.get(event.payload.id), { ...item, event });
        if (matched === null) {
          recordPlan(event.payload);
          out.push(item);
          continue;
        }
        const nextItem = items[index + 1];
        if (
          nextItem !== undefined &&
          nextItem.kind === "event" &&
          nextItem.event.type === "turn-item.updated" &&
          nextItem.event.threadId === event.threadId &&
          nextItem.sequence >= item.sequence &&
          nextItem.event.payload.type === "proposed_plan" &&
          nextItem.event.payload.planId === event.payload.id
        ) {
          const mirror = matchTurnItemDelta(turnItems.get(nextItem.event.payload.id), {
            ...nextItem,
            event: nextItem.event,
          });
          if (
            mirror !== null &&
            !mirror.done &&
            mirror.offset === matched.offset &&
            mirror.chunk === matched.chunk
          ) {
            recordPlan(matched.next);
            recordTurnItem(mirror.next);
            const occurredAt = mirror.occurredAt;
            const delta: OrchestrationV2ThreadTextDelta = {
              kind: "text-delta",
              sequence: nextItem.sequence,
              target: "plan",
              id: matched.next.id,
              mirrorItemId: mirror.next.id,
              offset: matched.offset,
              chunk: matched.chunk,
              occurredAt,
              ...(sameInstant(mirror.updatedAt, occurredAt)
                ? {}
                : { mirrorUpdatedAt: mirror.updatedAt }),
              ...compactDeltaMarker,
            };
            out.push(delta);
            index += 1;
            continue;
          }
        }
        recordPlan(matched.next);
        const delta: OrchestrationV2ThreadTextDelta = {
          kind: "text-delta",
          sequence: item.sequence,
          target: "plan",
          id: matched.next.id,
          offset: matched.offset,
          chunk: matched.chunk,
          occurredAt: matched.occurredAt,
          ...compactDeltaMarker,
        };
        out.push(delta);
        continue;
      }
      if (event.type === "turn-item.updated") {
        const matched = matchTurnItemDelta(turnItems.get(event.payload.id), { ...item, event });
        if (matched === null) {
          recordTurnItem(event.payload);
          out.push(item);
          continue;
        }
        recordTurnItem(matched.next);
        const delta: OrchestrationV2ThreadTextDelta = {
          kind: "text-delta",
          sequence: item.sequence,
          target: "turn-item",
          id: matched.next.id,
          offset: matched.offset,
          chunk: matched.chunk,
          occurredAt: matched.occurredAt,
          ...(sameInstant(matched.updatedAt, matched.occurredAt)
            ? {}
            : { updatedAt: matched.updatedAt }),
          ...(matched.done ? { done: true as const } : {}),
          ...compactDeltaMarker,
        };
        out.push(delta);
        continue;
      }
      out.push(item);
    }
    return isNonEmpty(out) ? out : items;
  };
}

function isNonEmpty<A>(items: ReadonlyArray<A>): items is Arr.NonEmptyReadonlyArray<A> {
  return items.length > 0;
}

/**
 * Per-subscriber wire encoder: replaces append-only streaming text/reasoning/plan updates with
 * compact `text-delta` items and fuses adjacent mirrored record+turn-item updates into one frame.
 */
export function withLiveTextDeltas<E, R>(
  stream: Stream.Stream<OrchestrationV2ThreadStreamItem, E, R>,
  options?: { readonly compactDeltas?: boolean },
): Stream.Stream<OrchestrationV2ThreadStreamItem, E, R> {
  return Stream.fromPull(
    Effect.gen(function* () {
      const pull = yield* Stream.toPull(stream);
      const encodeBatch = makeLiveTextDeltaBatchEncoder(options);
      return Effect.map(pull, encodeBatch);
    }),
  ).pipe(Stream.scoped);
}
