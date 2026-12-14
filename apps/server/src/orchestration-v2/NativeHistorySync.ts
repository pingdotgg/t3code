import type { ThreadId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as EventSink from "./EventSink.ts";
import * as ImportedHistory from "./importedHistory.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const EVENT_PREFIX = "native-history-sync:v1";

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const eventSink = yield* EventSink.EventSinkV2;

  const latestTurnAnchor = Effect.fn("NativeHistorySync.latestTurnAnchor")(function* (
    threadId: ThreadId,
  ) {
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
        runStatuses: ["preparing", "starting", "running", "waiting", "queued"],
      },
    );
    const providerThread = providerThreads[0];
    const turn = providerTurns[0];
    if (
      runs.length > 0 ||
      providerThread === undefined ||
      providerThread.appThreadId !== threadId ||
      providerThread.ownerNodeId !== null ||
      providerThread.providerInstanceId !== thread.modelSelection.instanceId ||
      providerThread.nativeThreadRef?.nativeId == null ||
      turn?.status !== "completed" ||
      turn.nativeTurnRef?.nativeId == null
    )
      return;
    return { thread, providerThread, afterNativeTurnId: turn.nativeTurnRef.nativeId };
  });

  /**
   * Appends the text of provider turns completed outside T3 (such as in Codex Desktop) after the
   * thread's last T3 turn. Returns how many messages were added.
   */
  const sync = Effect.fn("NativeHistorySync.sync")(function* (threadId: ThreadId) {
    const anchor = yield* latestTurnAnchor(threadId);
    if (anchor === undefined) return 0;
    const { thread, providerThread, afterNativeTurnId } = anchor;
    const adapter = yield* registry.get(providerThread.providerInstanceId);
    if ((yield* adapter.getCapabilities()).threads.canReadThreadSnapshotAfterTurn !== true)
      return 0;
    const snapshot = yield* Effect.gen(function* () {
      const live =
        providerThread.providerSessionId === null
          ? undefined
          : Option.getOrUndefined(yield* sessions.get(providerThread.providerSessionId));
      if (live !== undefined) {
        return yield* live.readThreadSnapshot({ providerThread, afterNativeTurnId });
      }
      const project = yield* projects.get(thread.projectId);
      if (Option.isNone(project)) return;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: yield* idAllocator.allocate.providerSession({
          providerInstanceId: providerThread.providerInstanceId,
          threadId,
        }),
        modelSelection: thread.modelSelection,
        runtimePolicy: {
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          cwd: thread.worktreePath ?? project.value.workspaceRoot,
        },
      });
      return yield* session.readThreadSnapshot({ providerThread, afterNativeTurnId });
    }).pipe(Effect.timeout("3 seconds"), Effect.scoped);
    if (!snapshot?.messages.length) return 0;

    // A new run or provider switch can overtake the read. Only append to the same idle tail.
    return yield* threadCommands.withLock(
      threadId,
      Effect.gen(function* () {
        const current = yield* latestTurnAnchor(threadId);
        if (
          current?.afterNativeTurnId !== afterNativeTurnId ||
          current.providerThread.id !== providerThread.id ||
          current.providerThread.nativeThreadRef?.nativeId !==
            providerThread.nativeThreadRef?.nativeId
        )
          return 0;
        const messages = new Map(snapshot.messages.map((message) => [message.id, message]));
        const existing = yield* projections.getMessagesById(threadId, [...messages.keys()]);
        for (const id of existing.keys()) messages.delete(id);
        if (messages.size === 0) return 0;
        const ordinal = yield* projections.getNextTurnItemOrdinal(threadId);
        const events = [...messages.values()].flatMap((message, index) =>
          message.role === "user" || message.role === "assistant"
            ? ImportedHistory.importedMessageEvents({
                prefix: EVENT_PREFIX,
                threadId,
                index: ordinal - 1 + index,
                messageId: message.id,
                message: {
                  role: message.role,
                  text: message.text,
                  createdAt: DateTime.formatIso(message.createdAt),
                },
              })
            : [],
        );
        yield* eventSink.write({ events });
        return messages.size;
      }),
    );
  });

  return { sync };
});

/** Brings in history a provider gained outside T3 before a thread is opened or sent to. */
export class NativeHistorySync extends Context.Service<
  NativeHistorySync,
  Effect.Success<typeof make>
>()("t3/orchestration-v2/NativeHistorySync") {}

export const layer = Layer.effect(NativeHistorySync, make);

export const layerNoop = Layer.succeed(NativeHistorySync, {
  sync: Effect.fn("NativeHistorySync.sync")(function () {
    return Effect.succeed(0);
  }),
});
