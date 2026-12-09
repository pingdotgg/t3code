import type {
  CommandId,
  OrchestrationV2StoredEvent,
  OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import { postContextAgentSessionClosed } from "@t3tools/provider-context-agent/server";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";

import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { forkParked, ServerActivation, withoutParentSpan } from "../serverActivation.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { contextAgentBoardTarget } from "./ContextAgentBoard.ts";
import * as GoalStopStore from "./GoalStopStore.ts";

/**
 * Stops a context-agent thread's Goal and archives its engine conversation when a person archives,
 * settles or deletes the thread, even with its session closed. An automatic settle leaves the Goal
 * running. A stop the app has not taken stays in the `GoalStopStore` across server restarts.
 */
export class ThreadClosedReactor extends Context.Service<
  ThreadClosedReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (stored: OrchestrationV2StoredEvent) => Effect.Effect<void>;
    /** Resolves once no stop is still being tried. */
    readonly drain: Effect.Effect<void>;
  }
>()("ca-desktop/contextAgent/ThreadClosedReactor") {}

type Closing = GoalStopStore.GoalStopClosing;

const closingOf = (stored: OrchestrationV2StoredEvent): Closing | null =>
  stored.event.type === "thread.archived"
    ? "archived"
    : stored.event.type === "thread.settled"
      ? "settled"
      : stored.event.type === "thread.deleted"
        ? "deleted"
        : null;

const closesThread = (stored: OrchestrationV2StoredEvent) => closingOf(stored) !== null;

/** Whether the thread is still put away as `closing` put it; a thread brought back keeps its Goal. */
const stillClosed = (closing: Closing, shell: OrchestrationV2ThreadShell | null) =>
  closing === "deleted" ||
  shell === null ||
  shell.archivedAt !== null ||
  (closing === "settled" && shell.settledOverride === "settled");

const RETRY_FIRST = Duration.seconds(1);
// The app may stay down for long; the cap bounds how long the Goal runs on once it is back.
const RETRY = Schedule.exponential(RETRY_FIRST).pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
);

const pendingKey = (stop: GoalStopStore.GoalStopKey) => `${stop.threadId}:${stop.closing}`;

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  const httpClient = yield* HttpClient.HttpClient;
  const store = yield* GoalStopStore.GoalStopStore;
  /** The stops still being tried, one for each way a thread was put away, and the start's look. */
  const trying = yield* FiberMap.make<string, void, never>();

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

  /** One try: nothing once the thread is back. */
  const attempt = Effect.fnUntraced(function* (stop: GoalStopStore.GoalStop) {
    if (!stillClosed(stop.closing, yield* orchestrator.getThreadShell(stop.threadId))) return;
    // Safe to repeat: the open session's own close may have stopped the Goal already.
    yield* postContextAgentSessionClosed(httpClient, stop.appUrl, stop.sessionId);
  });

  /**
   * Tries the stop in the background, again with backoff, until it is sent or not wanted, and then
   * forgets it. A stop seen closing has just failed, so it waits first; one kept from before the
   * server started has not been tried yet.
   */
  const keepTrying = (stop: GoalStopStore.GoalStop, waitFirst: boolean) => {
    const tries = attempt(stop).pipe(
      Effect.tapError((error) =>
        Effect.logDebug("the context-agent app did not take a Goal stop yet", {
          threadId: stop.threadId,
          error,
        }),
      ),
      Effect.retry(RETRY),
    );
    return FiberMap.run(
      trying,
      pendingKey(stop),
      (waitFirst ? Effect.delay(tries, RETRY_FIRST) : tries).pipe(
        Effect.andThen(store.remove(stop)),
        Effect.catchCause((cause) =>
          Effect.logWarning("trying to stop the Goal of a closed context-agent thread stopped", {
            threadId: stop.threadId,
            cause,
          }),
        ),
      ),
    ).pipe(Effect.asVoid);
  };

  const handle: ThreadClosedReactor["Service"]["handle"] = Effect.fnUntraced(
    function* (stored) {
      const closing = closingOf(stored);
      if (closing === null) return;
      if (closing === "settled" && (yield* settledAutomatically(stored.commandId))) return;
      const threadId = stored.event.threadId;
      const target = yield* engineConversation(threadId);
      if (Option.isNone(target)) return;
      const stop: GoalStopStore.GoalStop = { threadId, closing, ...target.value };
      // The same close seen again takes over from its earlier tries.
      yield* FiberMap.remove(trying, pendingKey(stop));
      // Kept before the first try, so a server that stops during it tries again on start.
      yield* store.add(stop);
      yield* attempt(stop).pipe(
        Effect.andThen(store.remove(stop)),
        Effect.catch((error) =>
          Effect.logWarning(
            "stopping the Goal of a closed context-agent thread failed; trying again until the app takes it",
            { threadId, eventType: stored.event.type, error },
          ).pipe(Effect.andThen(keepTrying(stop, true))),
        ),
      );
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

  /**
   * Tries again the stops that were still being tried when the server last stopped. A stop the app
   * took was forgotten then, so a Goal brought back in the app after its thread closed runs on.
   */
  const catchUp = Effect.flatMap(store.list, (stops) =>
    Effect.forEach(stops, (stop) => keepTrying(stop, false), { discard: true }),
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
      // Kept with the stops it starts, so draining waits for it too; it waits for activation.
      const activation = (yield* ServerActivation) ?? Effect.void;
      yield* FiberMap.run(trying, "start", withoutParentSpan(Effect.andThen(activation, catchUp)));
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("starting to follow closed context-agent threads failed", { cause }),
    ),
  );

  return ThreadClosedReactor.of({ start, handle, drain: FiberMap.awaitEmpty(trying) });
});

export const layer = Layer.effect(ThreadClosedReactor, make);
