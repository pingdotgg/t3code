import {
  MessageId,
  type OrchestrationV2AppThread,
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
  const lastTurn = Effect.fn("NativeHistorySync.lastTurn")(function* (
    thread: OrchestrationV2AppThread,
  ) {
    const threadId = thread.id;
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

  // One read per thread at a time, so its lookup of what is already stored stays true.
  const reading = new Set<ThreadId>();
  const sync = Effect.fn("NativeHistorySync.sync")(
    function* (threadId: ThreadId) {
      if (reading.has(threadId)) return 0;
      reading.add(threadId);
      yield* Effect.addFinalizer(() => Effect.sync(() => reading.delete(threadId)));
      const thread = yield* projections.getThread(threadId);
      const adapter = yield* registry.get(thread.modelSelection.instanceId);
      const read = adapter.readMessagesAfterTurn;
      if (read === undefined) return 0;
      const anchor = yield* lastTurn(thread);
      if (anchor === undefined) return 0;
      const { providerThread, afterNativeTurnId } = anchor;
      const native = Option.getOrUndefined(
        yield* read({ providerThread, afterNativeTurnId }).pipe(Effect.timeoutOption(READ_TIMEOUT)),
      );
      if (native === undefined || native.length === 0) return 0;
      // Messages are stored under one key for every thread, and a native id means nothing outside
      // its own session: another thread's session can hold the same one.
      const session = providerThread.nativeThreadRef?.nativeId ?? providerThread.id;
      const outside = native.map((message) => ({
        ...message,
        id: MessageId.make(`${threadId}:${session}:${message.id}`),
      }));
      // Every later visit reads the same exchange again until T3 runs a turn; stop here then.
      const existing = yield* projections.getMessagesById(
        threadId,
        outside.map((message) => message.id),
      );
      if (outside.every((message) => existing.has(message.id))) return 0;

      // Nothing waits for this read, so a run can be under way by now. The messages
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
          // The read can also return the turn of a run that finished meanwhile.
          const added = outside.filter(
            (message) => !existing.has(message.id) && !turns.has(message.nativeTurnId),
          );
          if (added.length === 0) return 0;
          yield* eventSink.write({
            // Run-less items otherwise sort ahead of every run.
            runlessTurnItemsAfterRun: anchor.lastRunOrdinal,
            events: added.flatMap((message, index) =>
              ImportedHistory.importedMessageEvents({
                prefix: EVENT_PREFIX,
                threadId,
                index,
                messageId: message.id,
                message: {
                  role: message.role,
                  text: message.text,
                  createdAt: DateTime.formatIso(message.createdAt),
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
        Effect.scoped,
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
