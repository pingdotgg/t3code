import {
  MessageId,
  TurnItemId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type ThreadId,
} from "@t3tools/contracts";
import type {
  NativeHistoryPrefix,
  ProviderAdapterV2,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { NATIVE_HISTORY_ITEM_PREFIX } from "@t3tools/shared/orchestrationV2Timeline";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as RcMap from "effect/RcMap";
import * as Schedule from "effect/Schedule";

import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const IMPORT_ITEM_PREFIX = "agent-session-import:v2:turn-item:";
const ACTIVE_RUN_STATUSES = [
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
] as const satisfies ReadonlyArray<OrchestrationV2Run["status"]>;
const MAX_CACHED_HEADS = 128;
const activeStatuses = new Set<OrchestrationV2Run["status"]>(ACTIVE_RUN_STATUSES);
// A held prompt starts no provider work until released, so it must not pause the mirror.
const blocksSync = (run: OrchestrationV2Run) =>
  activeStatuses.has(run.status) && !(run.status === "queued" && run.queueHeld === true);

type NativeHistory = NonNullable<
  Effect.Success<ReturnType<NonNullable<ProviderAdapterV2["Service"]["readNativeHistory"]>>>
>;
type SyncEvent = Extract<
  OrchestrationV2DomainEvent,
  { type: "message.updated" | "turn-item.updated" | "native-history.items-removed" }
>;
type SyncEventPayload<Event = SyncEvent> = Event extends SyncEvent ? Omit<Event, "id"> : never;

type HistoryRecords = ProjectionStore.ProjectionRecords<
  "providerTurns" | "runs" | "attempts" | "turnItems" | "contextTransfers"
>;
type VisibleMessage = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "user_message" | "assistant_message" }
>;
const tupleKey = (...parts: ReadonlyArray<string>) => parts.map(encodeURIComponent).join(":");

const isVisibleMessage = (item: OrchestrationV2TurnItem): item is VisibleMessage =>
  item.type === "user_message" || item.type === "assistant_message";

function historyRemovalEvent(input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly nativeTurnIds: ReadonlyArray<string>;
  readonly occurredAt: DateTime.Utc;
}):
  | Omit<Extract<OrchestrationV2DomainEvent, { type: "native-history.items-removed" }>, "id">
  | undefined {
  const { threadId, providerThread, turnItems, nativeTurnIds, occurredAt } = input;
  const nativeThread = providerThread.nativeThreadRef;
  if (
    providerThread.appThreadId !== threadId ||
    nativeThread?.strength !== "strong" ||
    !nativeThread.nativeId
  ) {
    return undefined;
  }

  const nativeThreadPrefix = encodeURIComponent(nativeThread.nativeId) + ":";
  const mirrorPrefix =
    NATIVE_HISTORY_ITEM_PREFIX +
    [threadId, providerThread.id].map(encodeURIComponent).join(":") +
    ":";
  const nativeTurns = new Set(nativeTurnIds.map((id) => encodeURIComponent(id)));
  const items = turnItems.flatMap((item) => {
    if (
      item.threadId !== threadId ||
      item.providerThreadId !== providerThread.id ||
      item.runId !== null ||
      !item.id.startsWith(mirrorPrefix) ||
      (item.type !== "user_message" && item.type !== "assistant_message")
    ) {
      return [];
    }
    const ref = item.nativeItemRef;
    const key = ref?.fingerprint;
    if (
      ref?.driver !== providerThread.driver ||
      ref.strength !== "strong" ||
      !key?.startsWith(nativeThreadPrefix) ||
      nativeTurns.has(key.slice(nativeThreadPrefix.length))
    ) {
      return [];
    }
    return [{ turnItemId: item.id, messageId: item.messageId }];
  });

  const [first, ...rest] = items;
  if (first === undefined) return undefined;
  return {
    type: "native-history.items-removed",
    threadId,
    occurredAt,
    payload: { providerThreadId: providerThread.id, items: [first, ...rest] },
  };
}

function importBoundary(
  items: ReadonlyArray<VisibleMessage>,
  turns: NativeHistory["completedTurns"],
): string | undefined {
  const imported = items.filter((item) => item.id.startsWith(IMPORT_ITEM_PREFIX));
  if (imported.at(-1)?.type !== "assistant_message") return undefined;
  const messages = turns.flatMap((turn) =>
    turn.messages.map((message, index) => ({
      turnId: turn.id,
      message,
      isTurnEnd: index === turn.messages.length - 1,
    })),
  );
  // Older imports may include setup text absent from the native view. Anchor on a
  // unique suffix ending with a whole native exchange before importing anything newer.
  for (let length = Math.min(imported.length, 8); length >= 2; length--) {
    const suffix = imported.slice(-length);
    const matches = messages.flatMap(({ turnId, isTurnEnd }, index) => {
      const start = index + 1 - suffix.length;
      if (!isTurnEnd || start < 0) return [];
      let hasUserInFinalTurn = false;
      const exact = suffix.every((item, offset) => {
        const candidate = messages[start + offset]!;
        const role = item.type === "user_message" ? "user" : "assistant";
        if (role === "user" && candidate.turnId === turnId) hasUserInFinalTurn = true;
        return (
          candidate.message.role === role && candidate.message.text.trim() === item.text.trim()
        );
      });
      return exact && hasUserInFinalTurn ? [turnId] : [];
    });
    if (matches.length > 0) return matches.length === 1 ? matches[0] : undefined;
  }
  return undefined;
}

function syncEvents(input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly turn: NativeHistory["completedTurns"][number];
  readonly storedIds: ReadonlySet<string>;
  readonly fallbackTime: DateTime.Utc;
}) {
  const { threadId, providerThread, turn, storedIds, fallbackTime } = input;
  const turnKey = tupleKey(providerThread.nativeThreadRef?.nativeId ?? "", turn.id);
  return turn.messages.flatMap((item) => {
    const base =
      NATIVE_HISTORY_ITEM_PREFIX + tupleKey(threadId, providerThread.id, turnKey, item.id);
    const turnItemId = TurnItemId.make(base);
    if (storedIds.has(turnItemId)) return [];
    const seconds = item.role === "user" ? turn.startedAt : turn.completedAt;
    const at =
      seconds === null
        ? fallbackTime
        : DateTime.make(seconds * 1000).pipe(Option.getOrElse(() => fallbackTime));
    const messageId = MessageId.make(base);
    const message: OrchestrationV2ConversationMessage = {
      id: messageId,
      threadId,
      runId: null,
      nodeId: null,
      role: item.role,
      createdBy: item.role === "user" ? "user" : "agent",
      creationSource: "server",
      text: item.text,
      attachments: [],
      createdAt: at,
      updatedAt: at,
      streaming: false,
    };
    const common = {
      id: turnItemId,
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: providerThread.id,
      providerTurnId: null,
      nativeItemRef: {
        driver: providerThread.driver,
        strength: "strong",
        nativeId: item.id,
        fingerprint: turnKey,
      },
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: at,
      completedAt: at,
      updatedAt: at,
      messageId,
      text: item.text,
    } as const;
    const turnItem: OrchestrationV2TurnItem =
      item.role === "user"
        ? {
            ...common,
            type: "user_message",
            inputIntent: "turn_start",
            createdBy: "user",
            creationSource: "server",
            attachments: [],
          }
        : { ...common, type: "assistant_message", streaming: false };
    return [
      {
        threadId,
        occurredAt: at,
        type: "message.updated",
        payload: message,
      },
      {
        threadId,
        occurredAt: at,
        type: "turn-item.updated",
        payload: turnItem,
      },
    ] satisfies ReadonlyArray<SyncEventPayload>;
  });
}

function planNativeHistorySync(
  records: HistoryRecords,
  providerThread: OrchestrationV2ProviderThread,
  history: NativeHistory,
  cachedImportBoundary: string | undefined,
) {
  const { thread } = records;
  const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
  if (nativeThreadId == null) return null;
  const nativeTurnIds = new Set(history.turnIds);
  const runs = new Map(records.runs.map((run) => [run.id, run]));
  const runAttempts = new Map(records.attempts.map((attempt) => [attempt.id, attempt]));
  const localAnchors = new Map<string, number>();
  const knownLocalTurns = new Set<string>();
  for (const turn of records.providerTurns) {
    const nativeId = turn.nativeTurnRef?.nativeId;
    if (
      turn.providerThreadId !== providerThread.id ||
      turn.nativeTurnRef?.strength !== "strong" ||
      !nativeId ||
      (turn.nativeThreadRef !== undefined && turn.nativeThreadRef.nativeId !== nativeThreadId) ||
      turn.promptDropped
    )
      continue;
    const attempt = turn.runAttemptId === null ? undefined : runAttempts.get(turn.runAttemptId);
    if (attempt?.nativeThreadId !== undefined && attempt.nativeThreadId !== nativeThreadId)
      continue;
    knownLocalTurns.add(nativeId);
    const run = attempt === undefined ? undefined : runs.get(attempt.runId);
    if (run?.status === "rolled_back") continue;
    if (!nativeTurnIds.has(nativeId)) {
      if (turn.status === "completed") return null;
      continue;
    }
    if (run === undefined) continue;
    localAnchors.set(nativeId, run.ordinal);
  }
  const knownTurnKeys = new Set(history.turnIds.map((id) => tupleKey(nativeThreadId, id)));
  const visible = records.turnItems.filter(isVisibleMessage);
  const synced = visible.filter(
    (item) =>
      item.providerThreadId === providerThread.id && item.id.startsWith(NATIVE_HISTORY_ITEM_PREFIX),
  );
  const missingMirrors = synced.filter(
    (item) => !knownTurnKeys.has(item.nativeItemRef?.fingerprint ?? ""),
  );
  const linkedFork = records.contextTransfers.some(
    (transfer) => transfer.type === "fork" && transfer.sourceThreadId === thread.id,
  );
  const removal =
    history.completeInventory && !linkedFork
      ? historyRemovalEvent({
          threadId: thread.id,
          providerThread,
          turnItems: missingMirrors,
          nativeTurnIds: history.turnIds,
          occurredAt: thread.updatedAt,
        })
      : undefined;
  // A partial read cannot prove a mirror is gone; keep it, but let newer turns through.
  if (history.completeInventory && missingMirrors.length !== (removal?.payload.items.length ?? 0))
    return null;
  const storedIds = new Set<string>(synced.map((item) => item.id));
  const baseline =
    thread.historyOrigin === "v1_import" && thread.forkedFrom === null
      ? history.reusedPrefix
        ? cachedImportBoundary
        : importBoundary(visible, history.completedTurns)
      : undefined;
  const positions = new Map(history.turnIds.map((id, index) => [id, index]));
  const firstAnchor = history.turnIds.find((id) => localAnchors.has(id));

  const events: Array<SyncEventPayload> = removal === undefined ? [] : [removal];
  const turnItemsAfterRun = new Map<TurnItemId, number>();
  const completed = new Map(history.completedTurns.map((turn) => [turn.id, turn]));
  const boundaryId = baseline ?? firstAnchor;
  const boundary = boundaryId === undefined ? undefined : positions.get(boundaryId);
  if (boundary === undefined) {
    // Nothing anchors new text, but mirrors the native thread no longer has still go.
    return removal === undefined ? null : { events, turnItemsAfterRun, importBoundary: baseline };
  }
  const anchors = history.turnIds.filter((id) => localAnchors.has(id));
  let anchor = 0;
  let precedingRun = 0;
  let fallbackTime = thread.createdAt;
  for (const [index, id] of history.turnIds.entries()) {
    const ordinal = localAnchors.get(id);
    if (ordinal !== undefined) {
      if (precedingRun > ordinal) return null;
      precedingRun = ordinal;
      anchor++;
      const nativeCompleted = completed.get(id)?.completedAt;
      if (nativeCompleted != null) {
        fallbackTime = DateTime.make(nativeCompleted * 1000).pipe(
          Option.getOrElse(() => fallbackTime),
        );
      }
      continue;
    }
    if (index <= boundary) continue;
    if (knownLocalTurns.has(id)) return null;
    const nextAnchor = anchors[anchor];
    if (nextAnchor !== undefined && localAnchors.get(nextAnchor) === precedingRun) return null;
    const turn = completed.get(id);
    if (!turn) continue;
    for (const event of syncEvents({
      threadId: thread.id,
      providerThread,
      turn,
      storedIds,
      fallbackTime,
    })) {
      events.push(event);
      if (event.type === "turn-item.updated") turnItemsAfterRun.set(event.payload.id, precedingRun);
    }
  }
  return { events, turnItemsAfterRun, importBoundary: baseline };
}

// Every client already scopes a detail subscription to the conversation it is viewing.
// Share one read loop across viewers and stop it as soon as the last subscription closes.
export const makeNativeHistoryWatcher = Effect.fn("NativeHistorySync.makeWatcher")(function* <E>(
  sync: (threadId: ThreadId) => Effect.Effect<void, E>,
) {
  const watches = yield* RcMap.make({
    lookup: (threadId: ThreadId) =>
      sync(threadId).pipe(
        Effect.catch((cause) => Effect.logDebug("Native history read failed", { threadId, cause })),
        Effect.repeat(Schedule.spaced("15 seconds")),
        Effect.forkScoped,
      ),
  });
  return (threadId: ThreadId) => RcMap.get(watches, threadId).pipe(Effect.asVoid);
});

const make = Effect.gen(function* () {
  const projection = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const cachedHeads = new Map<
    ThreadId,
    {
      readonly source: string;
      readonly binding: string;
      readonly head: string;
      readonly prefix: NativeHistoryPrefix | undefined;
      readonly importBoundary: string | undefined;
    }
  >();

  const readBinding = Effect.fn("NativeHistorySync.readBinding")(function* (threadId: ThreadId) {
    const appThread = yield* projection.findThread(threadId);
    if (appThread === null || appThread.deletedAt !== null) return null;
    const { thread, providerThreads, runs } = yield* projection.getThreadRecords(
      threadId,
      ["providerThreads", "runs"],
      { runStatuses: ACTIVE_RUN_STATUSES, includeLatestRun: true },
    );
    if (thread.deletedAt !== null || runs.some(blocksSync)) return null;
    const owned = providerThreads.filter(
      (candidate) =>
        candidate.appThreadId === threadId &&
        candidate.providerInstanceId === thread.providerInstanceId,
    );
    const providerThread =
      thread.activeProviderThreadId === null
        ? owned.length === 1
          ? owned[0]
          : undefined
        : owned.find((candidate) => candidate.id === thread.activeProviderThreadId);
    if (
      providerThread === undefined ||
      providerThread.nativeThreadRef?.strength !== "strong" ||
      !providerThread.nativeThreadRef.nativeId ||
      providerThread.status === "closed" ||
      providerThread.status === "error"
    )
      return null;
    const source = tupleKey(
      providerThread.id,
      providerThread.providerInstanceId,
      providerThread.nativeThreadRef.nativeId,
      thread.historyOrigin ?? "",
    );
    return {
      providerThread,
      source,
      updatedAt: thread.updatedAt,
      binding: tupleKey(
        source,
        providerThread.nativeConversationHeadRef?.nativeId ?? "",
        String(providerThread.lastRunOrdinal ?? ""),
        ...runs.flatMap((run) => [run.id, run.status, String(run.queueHeld === true)]),
      ),
    };
  });

  const syncThread = Effect.fn("NativeHistorySync.syncThread")(function* (threadId: ThreadId) {
    const before = yield* readBinding(threadId);
    if (before === null) return;
    const adapter = yield* registry.get(before.providerThread.providerInstanceId);
    if (adapter.readNativeHistory === undefined) return;
    const candidate = cachedHeads.get(threadId);
    const cached = candidate?.source === before.source ? candidate : undefined;
    const history = yield* adapter.readNativeHistory({
      providerThread: before.providerThread,
      previousHead: cached?.binding === before.binding ? cached.head : undefined,
      ...(cached?.prefix === undefined ? {} : { previousPrefix: cached.prefix }),
    });
    if (history === null) return;

    yield* threadCommands.withLock(
      threadId,
      Effect.gen(function* () {
        const current = yield* readBinding(threadId);
        if (current?.binding !== before.binding || cachedHeads.get(threadId) !== candidate) return;
        const records = yield* projection.getThreadRecords(
          threadId,
          ["runs", "attempts", "providerTurns", "turnItems", "contextTransfers"],
          { turnItemTypes: ["user_message", "assistant_message"] },
        );
        const plan = planNativeHistorySync(
          records,
          current.providerThread,
          history,
          cached?.importBoundary,
        );
        if (plan !== null && plan.events.length > 0) {
          // The sidebar uses event time. Keep it monotonic across the batch while the payloads
          // retain the original message times. Removing a mirror alone is not new activity.
          const activityAt = plan.events.reduce(
            (latest, event) =>
              DateTime.isLessThan(latest, event.occurredAt) ? event.occurredAt : latest,
            records.thread.updatedAt,
          );
          // Projection IDs remain stable; each reappearance or removal needs a new event identity.
          const events = yield* Effect.forEach(plan.events, (event) =>
            ids.allocate
              .event({ threadId })
              .pipe(Effect.map((id) => ({ ...event, id, occurredAt: activityAt }))),
          );
          const stored = yield* eventSink.write({
            events,
            turnItemsAfterRun: plan.turnItemsAfterRun,
            unlessNativeThreadOwned: current.providerThread,
            onlyIf: readBinding(threadId).pipe(
              Effect.map(
                (check) =>
                  check?.binding === current.binding &&
                  DateTime.isLessThanOrEqualTo(check.updatedAt, activityAt),
              ),
              Effect.orElseSucceed(() => false),
            ),
          });
          if (stored.length === 0) return;
        }
        cachedHeads.delete(threadId);
        if (cachedHeads.size >= MAX_CACHED_HEADS) {
          const oldest = cachedHeads.keys().next();
          if (!oldest.done) cachedHeads.delete(oldest.value);
        }
        cachedHeads.set(threadId, {
          source: current.source,
          binding: current.binding,
          head: history.head,
          prefix: plan === null ? undefined : history.prefix,
          importBoundary: plan?.importBoundary,
        });
      }),
    );
  });

  const watchThread = yield* makeNativeHistoryWatcher(syncThread);
  return { syncThread, watchThread };
});

export class NativeHistorySync extends Context.Service<
  NativeHistorySync,
  Effect.Success<typeof make>
>()("t3/orchestration-v2/NativeHistorySync") {}

export const layer = Layer.effect(NativeHistorySync, make);
