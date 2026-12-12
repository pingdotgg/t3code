import {
  CommandId,
  GoalWatchdogError,
  MessageId,
  RunId,
  type GoalWatchdogGetInput,
  type GoalWatchdogGetResult,
  type GoalWatchdogSetInput,
  type GoalWatchdogSetResult,
  type GoalWatchdogSnapshot,
  type OrchestrationV2DomainEvent,
  type ThreadId,
} from "@t3tools/contracts";
import { routineSpan } from "@t3tools/shared/observability";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import {
  evaluateGoalWatchdogThread,
  type GoalWatchdogEvaluateOptions,
} from "./GoalWatchdogLogic.ts";
import * as GoalWatchdogStore from "./GoalWatchdogStore.ts";

const TERMINAL_RUN_STATUSES = new Set(["completed", "failed", "interrupted", "cancelled"]);

function isTerminalRunEvent(event: OrchestrationV2DomainEvent): boolean {
  return event.type === "run.updated" && TERMINAL_RUN_STATUSES.has(event.payload.status);
}

export class GoalWatchdogService extends Context.Service<
  GoalWatchdogService,
  {
    readonly get: (
      input: GoalWatchdogGetInput,
    ) => Effect.Effect<GoalWatchdogGetResult, GoalWatchdogError>;
    readonly set: (
      input: GoalWatchdogSetInput,
    ) => Effect.Effect<GoalWatchdogSetResult, GoalWatchdogError>;
    readonly subscribe: () => Stream.Stream<GoalWatchdogSnapshot, GoalWatchdogError>;
    readonly listEvents: (
      threadId: ThreadId,
      limit?: number,
    ) => Effect.Effect<ReadonlyArray<GoalWatchdogStore.GoalWatchdogAuditEvent>, GoalWatchdogError>;
    readonly evaluateThread: (
      threadId: ThreadId,
      options?: Partial<GoalWatchdogEvaluateOptions>,
    ) => Effect.Effect<void, GoalWatchdogError>;
    readonly sweep: (
      options?: Partial<GoalWatchdogEvaluateOptions>,
    ) => Effect.Effect<void, GoalWatchdogError>;
  }
>()("t3/goalWatchdog/GoalWatchdogService") {}

const make = Effect.gen(function* () {
  const store = yield* GoalWatchdogStore.GoalWatchdogStore;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const scheduler = yield* Scheduler.Scheduler;
  const eventSinkOpt = yield* Effect.serviceOption(EventSink.EventSinkV2);
  const idsOpt = yield* Effect.serviceOption(IdAllocator.IdAllocatorV2);
  const evalLock = yield* Semaphore.make(1);
  const updates = yield* PubSub.unbounded<GoalWatchdogSnapshot>();

  const readSnapshot = Effect.fn("GoalWatchdogService.readSnapshot")(function* () {
    const records = yield* store
      .listAll()
      .pipe(Effect.mapError((cause) => new GoalWatchdogError({ operation: "subscribe", cause })));
    return {
      threads: records.map(GoalWatchdogStore.recordToThreadState),
    } satisfies GoalWatchdogSnapshot;
  });

  const publishSnapshot = Effect.fnUntraced(function* () {
    const snapshot = yield* readSnapshot();
    yield* PubSub.publish(updates, snapshot);
  });

  const emitStallSystemNotice = Effect.fn("GoalWatchdogService.emitStallSystemNotice")(function* (
    threadId: ThreadId,
    latestRunId: string | null,
    reason: string,
    nowMs: number,
  ) {
    if (Option.isNone(eventSinkOpt) || Option.isNone(idsOpt) || latestRunId === null) {
      return;
    }
    const eventSink = eventSinkOpt.value;
    const ids = idsOpt.value;
    const runId = RunId.make(latestRunId);
    const now = DateTime.makeUnsafe(nowMs);
    yield* Effect.gen(function* () {
      const eventId = yield* ids.allocate.event({ threadId });
      yield* eventSink.write({
        events: [
          {
            id: eventId,
            type: "turn-item.updated",
            threadId,
            runId,
            occurredAt: now,
            payload: {
              id: ids.derive.runSignalTurnItem({ runId, signal: "goal-watchdog-stalled" }),
              threadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 0,
              status: "completed",
              title: "Goal watchdog paused",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "system_notice",
              message: reason,
            },
          },
        ],
      });
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("goal-watchdog.stall-notice-failed", { threadId, cause }),
      ),
    );
  });

  const get: GoalWatchdogService["Service"]["get"] = Effect.fn("GoalWatchdogService.get")(
    function* (input) {
      const record = yield* store
        .get(input.threadId)
        .pipe(
          Effect.mapError(
            (cause) => new GoalWatchdogError({ operation: "get", threadId: input.threadId, cause }),
          ),
        );
      return {
        state: record ? GoalWatchdogStore.recordToThreadState(record) : null,
      };
    },
  );

  const listEvents: GoalWatchdogService["Service"]["listEvents"] = Effect.fn(
    "GoalWatchdogService.listEvents",
  )(function* (threadId, limit) {
    return yield* store
      .listEvents(threadId, limit)
      .pipe(
        Effect.mapError((cause) => new GoalWatchdogError({ operation: "get", threadId, cause })),
      );
  });

  const set: GoalWatchdogService["Service"]["set"] = Effect.fn("GoalWatchdogService.set")(
    function* (input) {
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const record = yield* store
        .setEnabled({
          threadId: input.threadId,
          enabled: input.enabled,
          nowIso,
        })
        .pipe(
          Effect.mapError(
            (cause) => new GoalWatchdogError({ operation: "set", threadId: input.threadId, cause }),
          ),
        );
      yield* store
        .appendEvent({
          threadId: input.threadId,
          kind: input.enabled ? "enabled" : "disabled",
          reason: input.enabled ? "Enabled goal watchdog." : "Cancelled goal watchdog.",
          continuationCount: record.continuationCount,
          consecutiveStalls: record.consecutiveStalls,
          nowIso,
        })
        .pipe(Effect.ignore);
      yield* Effect.logInfo(input.enabled ? "goal-watchdog.enabled" : "goal-watchdog.disabled", {
        threadId: input.threadId,
      });
      yield* publishSnapshot().pipe(Effect.ignore);
      return {
        state: GoalWatchdogStore.recordToThreadState(record),
      };
    },
  );

  const subscribe: GoalWatchdogService["Service"]["subscribe"] = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const live = Stream.fromPubSub(updates);
        const initial = yield* readSnapshot();
        return Stream.concat(Stream.make(initial), live);
      }),
    );

  const evaluateThreadUnlocked = Effect.fn("GoalWatchdogService.evaluateThreadUnlocked")(function* (
    threadId: ThreadId,
    options?: Partial<GoalWatchdogEvaluateOptions>,
  ) {
    const record = yield* store
      .get(threadId)
      .pipe(
        Effect.mapError((cause) => new GoalWatchdogError({ operation: "get", threadId, cause })),
      );
    if (!record || !record.enabled || record.status !== "active") {
      return;
    }

    const nowMs = options?.nowMs ?? DateTime.toEpochMillis(yield* DateTime.now);
    const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    const snapshot = yield* store
      .readMonitorSnapshot({
        threadId,
        enabledAt: record.enabledAt,
      })
      .pipe(
        Effect.mapError((cause) => new GoalWatchdogError({ operation: "get", threadId, cause })),
      );

    const decision = evaluateGoalWatchdogThread(record, snapshot, {
      nowMs,
      ...(options?.singleIdleMs === undefined ? {} : { singleIdleMs: options.singleIdleMs }),
      ...(options?.swarmIdleMs === undefined ? {} : { swarmIdleMs: options.swarmIdleMs }),
      ...(options?.stallBackoffMs === undefined ? {} : { stallBackoffMs: options.stallBackoffMs }),
      ...(options?.maxConsecutiveStalls === undefined
        ? {}
        : { maxConsecutiveStalls: options.maxConsecutiveStalls }),
    });

    switch (decision.action) {
      case "noop": {
        yield* Effect.logDebug("goal-watchdog.skip", {
          threadId,
          skipReason: decision.skipReason,
        });
        if (decision.idleSince !== record.idleSince) {
          yield* store
            .updateIdleState({
              threadId,
              idleSince: decision.idleSince,
              nowIso,
            })
            .pipe(
              Effect.mapError(
                (cause) => new GoalWatchdogError({ operation: "set", threadId, cause }),
              ),
            );
          yield* store
            .appendEvent({
              threadId,
              kind: "skip",
              reason: decision.skipReason,
              continuationCount: record.continuationCount,
              consecutiveStalls: record.consecutiveStalls,
              nowIso,
            })
            .pipe(Effect.ignore);
        }
        return;
      }
      case "stop": {
        yield* store
          .recordStop({
            threadId,
            status: decision.status,
            reason: decision.reason,
            nowIso,
          })
          .pipe(
            Effect.mapError(
              (cause) => new GoalWatchdogError({ operation: "set", threadId, cause }),
            ),
          );
        yield* store
          .appendEvent({
            threadId,
            kind: "stop",
            reason: decision.reason,
            continuationCount: record.continuationCount,
            consecutiveStalls: record.consecutiveStalls,
            nowIso,
          })
          .pipe(Effect.ignore);
        yield* Effect.logInfo("goal-watchdog.stop", {
          threadId,
          status: decision.status,
          reason: decision.reason,
        });
        yield* publishSnapshot().pipe(Effect.ignore);
        return;
      }
      case "backoff": {
        yield* store
          .recordBackoff({
            threadId,
            consecutiveStalls: decision.consecutiveStalls,
            reason: decision.reason,
            nowIso,
          })
          .pipe(
            Effect.mapError(
              (cause) => new GoalWatchdogError({ operation: "set", threadId, cause }),
            ),
          );
        yield* store
          .appendEvent({
            threadId,
            kind: "backoff",
            reason: decision.reason,
            continuationCount: record.continuationCount,
            consecutiveStalls: decision.consecutiveStalls,
            nowIso,
          })
          .pipe(Effect.ignore);
        yield* emitStallSystemNotice(
          threadId,
          snapshot.latestRun?.id ?? null,
          decision.reason,
          nowMs,
        );
        yield* Effect.logWarning("goal-watchdog.backoff", {
          threadId,
          consecutiveStalls: decision.consecutiveStalls,
          reason: decision.reason,
        });
        yield* publishSnapshot().pipe(Effect.ignore);
        return;
      }
      case "wake": {
        const identity = `goal-watchdog:${threadId}:${decision.wakeKey}`;
        yield* threads
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(identity),
            messageId: MessageId.make(identity),
            threadId,
            text: decision.prompt,
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
          })
          .pipe(
            Effect.mapError(
              (cause) => new GoalWatchdogError({ operation: "set", threadId, cause }),
            ),
          );
        const updated = yield* store
          .recordWake({
            threadId,
            nextConsecutiveStalls: decision.nextConsecutiveStalls,
            nextFingerprint: decision.nextFingerprint,
            stallReason: decision.stallReason,
            observedRunId: decision.observedRunId,
            nowIso,
          })
          .pipe(
            Effect.mapError(
              (cause) => new GoalWatchdogError({ operation: "set", threadId, cause }),
            ),
          );
        yield* store
          .appendEvent({
            threadId,
            kind: "wake",
            reason: decision.stallReason ?? `mode=${decision.mode}`,
            continuationCount: updated?.continuationCount ?? record.continuationCount + 1,
            consecutiveStalls: decision.nextConsecutiveStalls,
            nowIso,
          })
          .pipe(Effect.ignore);
        yield* Effect.logInfo("goal-watchdog.wake", {
          threadId,
          mode: decision.mode,
          continuationCount: updated?.continuationCount ?? record.continuationCount + 1,
          consecutiveStalls: decision.nextConsecutiveStalls,
          stallReason: decision.stallReason,
        });
        yield* publishSnapshot().pipe(Effect.ignore);
        return;
      }
    }
  });

  const evaluateThread: GoalWatchdogService["Service"]["evaluateThread"] = Effect.fn(
    "GoalWatchdogService.evaluateThread",
  )(function* (threadId, options) {
    yield* evalLock.withPermits(1)(evaluateThreadUnlocked(threadId, options));
  });

  const sweep: GoalWatchdogService["Service"]["sweep"] = Effect.fn("GoalWatchdogService.sweep", {
    attributes: routineSpan,
  })(function* (options) {
    const active = yield* store
      .listActive()
      .pipe(Effect.mapError((cause) => new GoalWatchdogError({ operation: "get", cause })));
    for (const record of active) {
      yield* evaluateThread(record.threadId, options).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("goal-watchdog.sweep-thread-failed", {
            threadId: record.threadId,
            cause,
          }),
        ),
      );
    }
  });

  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      isTerminalRunEvent(event)
        ? evaluateThread(event.threadId).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("goal-watchdog.event-eval-failed", {
                threadId: event.threadId,
                cause,
              }),
            ),
          )
        : Effect.void,
    ),
  );

  yield* scheduler.register("goal-watchdog", sweep());

  return GoalWatchdogService.of({
    get,
    set,
    subscribe,
    listEvents,
    evaluateThread,
    sweep,
  });
});

export const layer = Layer.effect(GoalWatchdogService, make).pipe(
  Layer.provide(GoalWatchdogStore.layer),
);
