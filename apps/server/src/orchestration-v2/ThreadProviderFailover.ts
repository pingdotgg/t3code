// People's threads, delegated children and workflow threads move to the next provider when theirs
// hits a limit, and back once it resets. Bots do the same in BotService with their own lists.
import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as BotThreads from "../bots/BotThreads.ts";
import { planThreadFailover, planThreadSwitchBack } from "../provider/ProviderFailover.ts";
import { listFailoverInstances } from "../provider/providerFailoverInstances.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";

/** A limit that ended a turn this long before a restart is still failed over at startup. */
const RESTART_FAILOVER_WINDOW_MS = 6 * 60 * 60 * 1000;

export class ThreadProviderFailover extends Context.Service<
  ThreadProviderFailover,
  {
    /** Follows domain events, and fails over turns that hit a limit while the server was down. */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/orchestration-v2/ThreadProviderFailover") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const registry = yield* Effect.serviceOption(ProviderInstanceRegistry.ProviderInstanceRegistry);
  const botThreads = yield* Effect.serviceOption(BotThreads.BotThreads);
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const serviceScope = yield* Effect.scope;
  const switchBackTimers = new Map<ThreadId, Fiber.Fiber<void>>();

  /** The thread when failover applies to it: the setting is on, it is live and not a bot's. */
  const failoverThread = Effect.fn("ThreadProviderFailover.failoverThread")(function* (
    threadId: ThreadId,
  ) {
    const preferences = yield* settings.getSettings;
    if (!preferences.providerFailoverEnabled) return undefined;
    if (Option.isSome(botThreads) && (yield* botThreads.value.forThread(threadId)) !== undefined) {
      return undefined;
    }
    const thread = yield* projections.findThread(threadId);
    if (thread === null || thread.archivedAt !== null) return undefined;
    const fallbacks = preferences.providerFailoverModelSelections;
    return { thread, fallbacks: fallbacks.length === 0 ? undefined : fallbacks };
  });

  const writeNotice = Effect.fn("ThreadProviderFailover.writeNotice")(function* (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly signal: string;
    readonly title: string;
    readonly message: string;
    readonly level: "info" | "warning";
  }) {
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: yield* ids.allocate.event({ threadId: input.threadId }),
          type: "turn-item.updated",
          threadId: input.threadId,
          runId: input.runId,
          occurredAt: now,
          payload: {
            id: ids.derive.runSignalTurnItem({ runId: input.runId, signal: input.signal }),
            threadId: input.threadId,
            runId: input.runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 0,
            status: "completed",
            title: input.title,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "system_notice",
            message: input.message,
            level: input.level,
          },
        },
      ],
    });
  });

  const switchBack: (threadId: ThreadId) => Effect.Effect<void> = Effect.fn(
    "ThreadProviderFailover.switchBack",
  )(
    function* (threadId: ThreadId) {
      const target = yield* failoverThread(threadId);
      if (target === undefined) return;
      const records = yield* projections.getThreadRecords(threadId, ["runs", "turnItems"], {
        turnItemTypes: ["error"],
      });
      const { nameOf } = yield* listFailoverInstances({ registry, adapters, named: [] });
      const plan = planThreadSwitchBack({
        records,
        threadSelection: target.thread.modelSelection,
        nameOf,
        nowMs: DateTime.toEpochMillis(yield* DateTime.now),
      });
      if (plan.type === "wait") {
        yield* armSwitchBack(threadId, plan.untilMs);
        return;
      }
      if (plan.type === "none") return;
      yield* engine.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make(`thread-switch-back:${plan.afterRunId}`),
        threadId,
        modelSelection: plan.to,
        stopBackgroundWork: true,
      });
      yield* writeNotice({
        threadId,
        runId: plan.afterRunId as RunId,
        signal: "thread-switch-back",
        title: "Switched back",
        message: plan.notice,
        level: "info",
      });
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("thread provider switch back failed", { threadId, cause }),
        ),
      ),
  );

  // A thread idle when its own provider resets switches back then, not only after its next turn.
  const armSwitchBack = Effect.fn("ThreadProviderFailover.armSwitchBack")(function* (
    threadId: ThreadId,
    untilMs: number,
  ) {
    const previous = switchBackTimers.get(threadId);
    switchBackTimers.delete(threadId);
    if (previous !== undefined) yield* Fiber.interrupt(previous);
    const delayMs = Math.max(0, untilMs - DateTime.toEpochMillis(yield* DateTime.now)) + 1_000;
    const fiber = yield* Effect.sleep(Duration.millis(delayMs)).pipe(
      Effect.andThen(Effect.sync(() => switchBackTimers.delete(threadId))),
      Effect.andThen(Effect.suspend(() => switchBack(threadId))),
      Effect.forkIn(serviceScope),
    );
    switchBackTimers.set(threadId, fiber);
  });

  const failOver = Effect.fn("ThreadProviderFailover.failOver")(
    function* (threadId: ThreadId, runId: RunId) {
      const target = yield* failoverThread(threadId);
      if (target === undefined) return;
      const records = yield* projections.getThreadRecords(
        threadId,
        ["runs", "turnItems", "messages"],
        { turnItemTypes: ["error"], messageRunIds: [runId], messageRoles: ["user"] },
      );
      const found = yield* listFailoverInstances({
        registry,
        adapters,
        named: (target.fallbacks ?? []).map((selection) => selection.instanceId),
      });
      const plan = planThreadFailover({
        ...found,
        records,
        runId,
        threadSelection: target.thread.modelSelection,
        fallbacks: target.fallbacks,
        nowMs: DateTime.toEpochMillis(yield* DateTime.now),
      });
      if (plan.type === "none") return;
      if (plan.type === "all_blocked") {
        yield* writeNotice({
          threadId,
          runId,
          signal: "thread-failover",
          title: "Every provider is limited",
          message: plan.notice,
          level: "warning",
        });
        return;
      }
      yield* engine.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(plan.messageId),
        messageId: MessageId.make(plan.messageId),
        threadId,
        text: plan.text,
        attachments: [],
        modelSelection: plan.to,
        stopBackgroundWork: true,
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "server",
      });
      yield* writeNotice({
        threadId,
        runId,
        signal: "thread-failover",
        title: "Switched provider",
        message: plan.notice,
        level: "info",
      });
      if (plan.switchBackAtMs !== undefined) yield* armSwitchBack(threadId, plan.switchBackAtMs);
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("thread provider failover failed", { threadId, cause }),
        ),
      ),
  );

  const handle = (event: OrchestrationV2DomainEvent) => {
    if (event.type !== "run.updated") return Effect.void;
    if (event.payload.status === "failed") return failOver(event.threadId, event.payload.id);
    if (event.payload.status === "completed") return switchBack(event.threadId);
    return Effect.void;
  };

  const failOverMissedLimits = Effect.gen(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: true,
      snooze: false,
    });
    for (const thread of candidates) {
      const endedAt = DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt);
      if (!thread.latestRunId || nowMs - endedAt > RESTART_FAILOVER_WINDOW_MS) continue;
      yield* failOver(thread.id, thread.latestRunId);
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("thread provider failover restart scan failed", { cause }),
    ),
  );

  const start: ThreadProviderFailover["Service"]["start"] = Effect.fn(
    "ThreadProviderFailover.start",
  )(function* () {
    yield* Effect.forkScoped(
      Stream.runForEach(engine.streamDomainEvents, handle).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("thread provider failover stopped following events", { cause }),
        ),
      ),
    );
    yield* Effect.forkScoped(failOverMissedLimits);
  });

  return ThreadProviderFailover.of({ start });
});

const layer = Layer.effect(ThreadProviderFailover, make);

/** Runs the service for the server's lifetime. */
export const layerStarted = Layer.effectDiscard(
  ThreadProviderFailover.pipe(Effect.flatMap((service) => service.start())),
).pipe(Layer.provideMerge(layer));
