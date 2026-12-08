import {
  CommandId,
  GoalWatchdogError,
  MessageId,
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
import * as PubSub from "effect/PubSub";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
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
      ...(options?.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs }),
      ...(options?.maxConsecutiveStalls === undefined
        ? {}
        : { maxConsecutiveStalls: options.maxConsecutiveStalls }),
    });

    switch (decision.action) {
      case "noop": {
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
        yield* store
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
    evaluateThread,
    sweep,
  });
});

export const layer = Layer.effect(GoalWatchdogService, make).pipe(
  Layer.provide(GoalWatchdogStore.layer),
);
