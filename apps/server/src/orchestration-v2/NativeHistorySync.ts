import {
  EventId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as EventSink from "./EventSink.ts";
import * as ImportedHistory from "./importedHistory.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const EVENT_PREFIX = "native-history-sync:v1";
const ACTIVE_RUN_STATUSES: ReadonlyArray<OrchestrationV2Run["status"]> = [
  "preparing",
  "starting",
  "running",
  "waiting",
  "queued",
];
// A helper process that never answers must not hold a fiber for the life of the server.
const READ_TIMEOUT = "15 seconds";

/** Brings in the turns a provider ran for a thread outside T3, such as in its own app. */
export class NativeHistorySync extends Context.Service<
  NativeHistorySync,
  {
    /**
     * Appends the messages of turns completed after the thread's last T3 turn and returns how many
     * it added. A thread that is running, or whose provider cannot read them, gets none.
     */
    readonly sync: (threadId: ThreadId) => Effect.Effect<number>;
  }
>()("t3/orchestration-v2/NativeHistorySync") {}

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const eventSink = yield* EventSink.EventSinkV2;

  /** The thread's last T3 turn, when the thread is idle and that turn completed. */
  const lastTurn = Effect.fn("NativeHistorySync.lastTurn")(function* (threadId: ThreadId) {
    const thread = yield* projections.getThread(threadId);
    const active = thread.activeProviderThreadId;
    if (active === null || thread.deletedAt !== null || thread.archivedAt !== null) return;
    const { providerThreads, providerTurns, runs } = yield* projections.getThreadRecords(
      threadId,
      ["providerThreads", "providerTurns", "runs"],
      {
        providerThreadIds: [active],
        providerTurnThreadIds: [active],
        latestProviderTurnOnly: true,
        runStatuses: ACTIVE_RUN_STATUSES,
        includeLatestRun: true,
      },
    );
    const providerThread = providerThreads[0];
    const turn = providerTurns[0];
    if (
      runs.some((run) => ACTIVE_RUN_STATUSES.includes(run.status)) ||
      providerThread === undefined ||
      providerThread.appThreadId !== threadId ||
      providerThread.ownerNodeId !== null ||
      providerThread.providerInstanceId !== thread.modelSelection.instanceId ||
      providerThread.nativeThreadRef?.nativeId == null ||
      turn?.status !== "completed" ||
      turn.nativeTurnRef?.nativeId == null
    )
      return;
    return {
      providerThread,
      afterNativeTurnId: turn.nativeTurnRef.nativeId,
      lastRunOrdinal: Math.max(0, ...runs.map((run) => run.ordinal)),
    };
  });

  const sync = Effect.fn("NativeHistorySync.sync")(
    function* (threadId: ThreadId) {
      const thread = yield* projections.getThread(threadId);
      const adapter = yield* registry.get(thread.modelSelection.instanceId);
      const read = adapter.readMessagesAfterTurn;
      if (read === undefined) return 0;
      const anchor = yield* lastTurn(threadId);
      if (anchor === undefined) return 0;
      const { providerThread, afterNativeTurnId } = anchor;
      const outside = Option.getOrUndefined(
        yield* read({ providerThread, afterNativeTurnId }).pipe(Effect.timeoutOption(READ_TIMEOUT)),
      );
      if (outside === undefined || outside.length === 0) return 0;

      // A send does not wait long for this read, so its run can be under way by now. The messages
      // still belong after the run that was last when the read began, unless the conversation was
      // switched or rewound meanwhile.
      return yield* threadCommands.withLock(
        threadId,
        Effect.gen(function* () {
          const current = yield* projections.getThread(threadId);
          if (current.activeProviderThreadId !== providerThread.id || current.deletedAt !== null)
            return 0;
          const { providerThreads, providerTurns, runs } = yield* projections.getThreadRecords(
            threadId,
            ["providerThreads", "providerTurns", "runs"],
            {
              providerThreadIds: [providerThread.id],
              providerTurnThreadIds: [providerThread.id],
              runStatuses: ["rolled_back"],
            },
          );
          const turns = new Map(
            providerTurns.flatMap((turn) =>
              turn.nativeTurnRef?.nativeId == null ? [] : [[turn.nativeTurnRef.nativeId, turn]],
            ),
          );
          if (
            providerThreads[0]?.nativeThreadRef?.nativeId !==
              providerThread.nativeThreadRef?.nativeId ||
            turns.get(afterNativeTurnId)?.status !== "completed" ||
            runs.some((run) => run.ordinal > anchor.lastRunOrdinal)
          )
            return 0;
          const messages = outside.flatMap((entry) => ("item" in entry ? [] : [entry]));
          const existing = yield* projections.getMessagesById(
            threadId,
            messages.map((message) => message.id),
          );
          // A tool call has no message to look up, so it follows its exchange's messages.
          const importedTurns = new Set(
            messages.flatMap((message) => (existing.has(message.id) ? [message.nativeTurnId] : [])),
          );
          // The read can also return the turn of a run that finished meanwhile.
          const added = outside.filter(
            (entry) =>
              !turns.has(entry.nativeTurnId) &&
              ("item" in entry ? !importedTurns.has(entry.nativeTurnId) : !existing.has(entry.id)),
          );
          if (added.length === 0) return 0;
          yield* eventSink.write({
            // Run-less items otherwise sort ahead of every run.
            runlessTurnItemsAfterRun: anchor.lastRunOrdinal,
            events: added.flatMap((entry, index): ReadonlyArray<OrchestrationV2DomainEvent> =>
              "item" in entry
                ? [
                    {
                      id: EventId.make(`${EVENT_PREFIX}:turn-item:${entry.item.id}`),
                      type: "turn-item.updated",
                      threadId,
                      occurredAt: entry.item.updatedAt,
                      payload: { ...entry.item, threadId, runId: null, nodeId: null },
                    },
                  ]
                : ImportedHistory.importedMessageEvents({
                    prefix: EVENT_PREFIX,
                    threadId,
                    index,
                    messageId: entry.id,
                    message: {
                      role: entry.role,
                      text: entry.text,
                      createdAt: DateTime.formatIso(entry.createdAt),
                    },
                  }),
            ),
          });
          return added.length;
        }),
      );
    },
    // A thread works without these messages, and this runs on every open: stay out of the way.
    (effect, threadId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logDebug("Could not read turns made outside T3", { threadId, cause }).pipe(
            Effect.as(0),
          ),
        ),
      ),
  );

  return NativeHistorySync.of({ sync });
});

export const layer = Layer.effect(NativeHistorySync, make);

export const layerNoop = Layer.succeed(
  NativeHistorySync,
  NativeHistorySync.of({
    sync: Effect.fn("NativeHistorySync.sync")(function () {
      return Effect.succeed(0);
    }),
  }),
);
