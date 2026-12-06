import type {
  CommandId,
  OrchestrationV2StoredEvent,
  OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import {
  postContextAgentSessionClosed,
  readGoal,
  type ContextAgentBoardTarget,
} from "@t3tools/provider-context-agent/server";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";

import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { forkParked, ServerActivation, withoutParentSpan } from "../serverActivation.ts";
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
    /** Resolves once no stop is still being tried. */
    readonly drain: Effect.Effect<void>;
  }
>()("t3/contextAgent/ThreadClosedReactor") {}

/** How a person put a thread away. */
type Closing = "archived" | "settled" | "deleted";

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

/** A Goal to stop: the thread, how it was put away, and its engine conversation. */
interface PendingStop {
  readonly threadId: ThreadId;
  readonly closing: Closing;
  readonly target: ContextAgentBoardTarget;
  /** Found on start rather than seen closing: stopped only if the app still runs the Goal. */
  readonly found: boolean;
}

const pendingKey = (stop: PendingStop) => `${stop.threadId}:${stop.closing}`;

class EngineGoalUnread extends Schema.TaggedError<EngineGoalUnread>()("EngineGoalUnread", {}) {
  override get message(): string {
    return "The context-agent app did not say how the conversation's Goal stands.";
  }
}

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  const httpClient = yield* HttpClient.HttpClient;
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

  /** One try: nothing once the thread is back, or for a found stop, once the Goal ended. */
  const attempt = Effect.fnUntraced(function* (stop: PendingStop) {
    if (!stillClosed(stop.closing, yield* orchestrator.getThreadShell(stop.threadId))) return;
    if (stop.found) {
      const goal = yield* readGoal(httpClient, stop.target.appUrl, stop.target.sessionId);
      if (goal._tag === "unread") return yield* new EngineGoalUnread();
      if (
        goal._tag === "unknownSession" ||
        goal.value === null ||
        goal.value.status === "completed" ||
        goal.value.status === "failed"
      ) {
        return;
      }
    }
    // Safe to repeat: the open session's own close may have stopped the Goal already.
    yield* postContextAgentSessionClosed(httpClient, stop.target.appUrl, stop.target.sessionId);
  });

  /**
   * Tries the stop in the background, again with backoff, until it is sent or not wanted. A stop
   * seen closing has just failed, so it waits first; a found one has not been tried yet.
   */
  const keepTrying = (stop: PendingStop) => {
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
      (stop.found ? tries : Effect.delay(tries, RETRY_FIRST)).pipe(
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
      const stop: PendingStop = { threadId, closing, target: target.value, found: false };
      // The same close seen again takes over from its earlier tries.
      yield* FiberMap.remove(trying, pendingKey(stop));
      yield* attempt(stop).pipe(
        Effect.catch((error) =>
          Effect.logWarning(
            "stopping the Goal of a closed context-agent thread failed; trying again until the app takes it",
            { threadId, eventType: stored.event.type, error },
          ).pipe(Effect.andThen(keepTrying(stop))),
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
   * Finds the stops that were still being tried when the server last stopped: archived threads
   * whose Goal, as the thread last showed it, had not ended. Each is checked against the app and
   * stopped only if that Goal still runs there. Settled and deleted threads are not found here:
   * a settled thread does not say whether a person settled it, and a deleted one is not listed.
   */
  const catchUp = Effect.gen(function* () {
    const { archivedThreads } = yield* orchestrator.getShellSnapshot({ location: "archive" });
    yield* Effect.forEach(
      archivedThreads.filter((shell) => shell.goal != null && shell.goal.status !== "complete"),
      (shell) =>
        Effect.flatMap(engineConversation(shell.id), (target) =>
          Option.isNone(target)
            ? Effect.void
            : keepTrying({
                threadId: shell.id,
                closing: "archived",
                target: target.value,
                found: true,
              }),
        ),
      { discard: true },
    );
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("closed context-agent threads were not checked on start", { cause }),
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
