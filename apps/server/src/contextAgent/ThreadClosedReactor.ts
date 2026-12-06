import type { CommandId, OrchestrationV2StoredEvent, ThreadId } from "@t3tools/contracts";
import { postContextAgentSessionClosed } from "@t3tools/provider-context-agent/server";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";

import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { contextAgentBoardTarget } from "./ContextAgentBoard.ts";

/**
 * Stops a context-agent thread's Goal when a person archives, settles or deletes the thread, and
 * archives its engine conversation. The provider session does the same when it is still open; this
 * covers a thread whose session already closed, so putting the thread away always stops the Goal.
 * An automatic settle only tidies the thread list and leaves the Goal running.
 */
export class ThreadClosedReactor extends Context.Service<
  ThreadClosedReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (stored: OrchestrationV2StoredEvent) => Effect.Effect<void>;
  }
>()("t3/contextAgent/ThreadClosedReactor") {}

const closesThread = (stored: OrchestrationV2StoredEvent) =>
  stored.event.type === "thread.archived" ||
  stored.event.type === "thread.settled" ||
  stored.event.type === "thread.deleted";

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  const httpClient = yield* HttpClient.HttpClient;

  // The server's own settle commits under the thread.auto-settle command.
  const settledAutomatically = (commandId: CommandId | null) =>
    commandId === null
      ? Effect.succeed(false)
      : Effect.map(
          receipts.getByCommandId(commandId),
          Option.exists((receipt) => receipt.commandType === "thread.auto-settle"),
        );

  const engineConversation = Effect.fnUntraced(function* (threadId: ThreadId) {
    const { providerThreads } = yield* orchestrator.getThreadRecords(threadId, ["providerThreads"]);
    const settings = yield* serverSettings.getSettings;
    return contextAgentBoardTarget(providerThreads, settings.providerInstances);
  });

  const handle: ThreadClosedReactor["Service"]["handle"] = Effect.fnUntraced(
    function* (stored) {
      if (!closesThread(stored)) return;
      if (stored.event.type === "thread.settled" && (yield* settledAutomatically(stored.commandId)))
        return;
      const target = yield* engineConversation(stored.event.threadId);
      if (Option.isNone(target)) return;
      // Safe to repeat: the open session's own close may have stopped the Goal already.
      yield* postContextAgentSessionClosed(httpClient, target.value.appUrl, target.value.sessionId);
    },
    (effect, stored) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("stopping the Goal of a closed context-agent thread failed", {
            threadId: stored.event.threadId,
            eventType: stored.event.type,
            cause,
          }),
        ),
      ),
  );

  const start: ThreadClosedReactor["Service"]["start"] = Effect.fn("ThreadClosedReactor.start")(
    function* () {
      // An unreachable app holds a request for its whole timeout; it must not hold up the next one.
      const closings = yield* FiberSet.make();
      // Read now, so a thread closed before the stream subscribes is read back from the store.
      const latest = yield* eventSink.latestSequence();
      yield* forkParked(
        eventSink.stream({ afterSequence: latest }).pipe(
          Stream.filter(closesThread),
          Stream.runForEach((stored) => FiberSet.run(closings, handle(stored))),
          Effect.catchCause((cause) =>
            Effect.logWarning("context-agent thread close event stream failed", { cause }),
          ),
        ),
      );
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("starting to follow closed context-agent threads failed", { cause }),
    ),
  );

  return ThreadClosedReactor.of({ start, handle });
});

export const layer = Layer.effect(ThreadClosedReactor, make);
