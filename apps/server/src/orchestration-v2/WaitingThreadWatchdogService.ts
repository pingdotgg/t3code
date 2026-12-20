import {
  CommandId,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  OrchestrationV2WakeCheckThreadError,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ThreadWatchdog,
  type OrchestrationV2WakeCheckThreadInput,
  type OrchestrationV2WakeCheckThreadResult,
  type ThreadId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  buildCoordinatorSilentAlertMessage,
  buildWatchdogCheckMessage,
  DEFAULT_WAITING_THREAD_WATCHDOG_CONFIG,
  evaluateWatchdogDecision,
  eventCanAffectWatchdog,
  isThreadEligibleForWatchdog,
  monitoredTasksFingerprint,
  WATCHDOG_MANUAL_MESSAGE_PREFIX,
  watchdogAlertCommandId,
  watchdogAlertMessageId,
  watchdogCheckCommandId,
  watchdogCheckMessageId,
  watchdogStateCommandId,
  type WaitingThreadWatchdogConfig,
} from "./WaitingThreadWatchdog.ts";

export const WaitingThreadWatchdogConfigRef = Context.Reference<WaitingThreadWatchdogConfig>(
  "t3/orchestration-v2/WaitingThreadWatchdogConfig",
  {
    defaultValue: () => DEFAULT_WAITING_THREAD_WATCHDOG_CONFIG,
  },
);

export class WaitingThreadWatchdogService extends Context.Service<
  WaitingThreadWatchdogService,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly sweep: Effect.Effect<void>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    readonly wakeCheck: (
      input: OrchestrationV2WakeCheckThreadInput,
    ) => Effect.Effect<OrchestrationV2WakeCheckThreadResult, OrchestrationV2WakeCheckThreadError>;
  }
>()("t3/orchestration-v2/WaitingThreadWatchdogService") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const random = yield* SecureRandom.SecureRandom;
  const schedulerOpt = yield* Effect.serviceOption(Scheduler.Scheduler);
  const threadLocks = yield* KeyedLock.make<ThreadId>();

  const persistWatchdogState = Effect.fn("WaitingThreadWatchdogService.persistWatchdogState")(
    function* (
      threadId: ThreadId,
      watchdog: OrchestrationV2ThreadWatchdog | null,
      previous?: OrchestrationV2ThreadWatchdog | null,
    ) {
      yield* engine.dispatch({
        type: "thread.watchdog.set",
        commandId: watchdogStateCommandId(threadId, watchdog, previous),
        threadId,
        watchdog,
      });
    },
  );

  const notifyParentCoordinator = Effect.fn("WaitingThreadWatchdogService.notifyParentCoordinator")(
    function* (input: {
      readonly childThreadId: ThreadId;
      readonly parentThreadId: ThreadId;
      readonly childTitle: string;
      readonly silentSince: string;
      readonly silentMinutes: number;
      readonly wakeCount: number;
      readonly tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
    }) {
      const parent = yield* projections
        .getThreadRecords(input.parentThreadId, ["subagents"])
        .pipe(Effect.orElseSucceed(() => null));
      if (
        parent === null ||
        parent.thread.archivedAt !== null ||
        parent.thread.deletedAt !== null
      ) {
        return;
      }
      const matchingTask = parent.subagents.find(
        (candidate) =>
          candidate.origin === "app_owned" && candidate.childThreadId === input.childThreadId,
      );
      const alert = buildCoordinatorSilentAlertMessage({
        taskId: matchingTask?.id ?? null,
        childThreadId: input.childThreadId,
        childTitle: input.childTitle,
        silentMinutes: input.silentMinutes,
        wakeCount: input.wakeCount,
        tasks: input.tasks,
      });
      yield* engine.dispatch({
        type: "message.dispatch",
        commandId: watchdogAlertCommandId(
          input.parentThreadId,
          input.childThreadId,
          input.silentSince,
        ),
        threadId: input.parentThreadId,
        messageId: watchdogAlertMessageId(
          input.parentThreadId,
          input.childThreadId,
          input.silentSince,
        ),
        text: alert.text,
        notification: {
          source: { kind: "system" },
          outcome: "updated",
          summary: alert.summary,
          detail: alert.text,
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    },
  );

  const evaluateThreadUnlocked = Effect.fn("WaitingThreadWatchdogService.evaluateThread")(
    function* (threadId: ThreadId) {
      const config = yield* WaitingThreadWatchdogConfigRef;
      const records = yield* projections
        .getThreadRecords(threadId, [
          "runs",
          "providerThreads",
          "runtimeRequests",
          "messages",
          "turnItems",
        ])
        .pipe(Effect.orElseSucceed(() => null));
      if (records === null) return;
      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);
      const decision = evaluateWatchdogDecision({
        thread: records.thread,
        runs: records.runs,
        providerThreads: records.providerThreads,
        runtimeRequests: records.runtimeRequests,
        messages: records.messages,
        turnItems: records.turnItems,
        nowMs,
        config,
      });

      const existingWatchdog = records.thread.watchdog ?? null;
      switch (decision.action) {
        case "noop":
          return;
        case "clear":
          yield* persistWatchdogState(threadId, null, existingWatchdog);
          return;
        case "track":
          yield* persistWatchdogState(threadId, decision.nextState, existingWatchdog);
          return;
        case "wake": {
          const prompt = buildWatchdogCheckMessage({
            manual: false,
            round: decision.round,
            maxAutoWakes: config.maxAutoWakes,
            silentMinutes: decision.silentMinutes,
            tasks: decision.tasks,
          });
          // Dispatch with deterministic commandId before persisting state so a transient failure retries without losing the round.
          yield* engine.dispatch({
            type: "message.dispatch",
            commandId: watchdogCheckCommandId(
              threadId,
              decision.nextState.silentSince,
              decision.round,
            ),
            threadId,
            messageId: watchdogCheckMessageId(
              threadId,
              decision.nextState.silentSince,
              decision.round,
            ),
            text: prompt.text,
            notification: {
              source: { kind: "system" },
              outcome: "updated",
              summary: prompt.summary,
              detail: prompt.text,
            },
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
          });
          if (decision.alertParent && records.thread.lineage.parentThreadId !== null) {
            yield* notifyParentCoordinator({
              childThreadId: threadId,
              parentThreadId: records.thread.lineage.parentThreadId,
              childTitle: records.thread.title,
              silentSince: decision.nextState.silentSince,
              silentMinutes: decision.silentMinutes,
              wakeCount: decision.nextState.wakeCount,
              tasks: decision.tasks,
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("waiting thread watchdog parent notification failed", {
                  threadId,
                  parentThreadId: records.thread.lineage.parentThreadId,
                  cause,
                }),
              ),
            );
          }
          yield* persistWatchdogState(threadId, decision.nextState, existingWatchdog);
          return;
        }
        case "alert": {
          if (records.thread.lineage.parentThreadId !== null) {
            yield* notifyParentCoordinator({
              childThreadId: threadId,
              parentThreadId: records.thread.lineage.parentThreadId,
              childTitle: records.thread.title,
              silentSince: decision.nextState.silentSince,
              silentMinutes: decision.silentMinutes,
              wakeCount: decision.nextState.wakeCount,
              tasks: decision.tasks,
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("waiting thread watchdog parent notification failed", {
                  threadId,
                  parentThreadId: records.thread.lineage.parentThreadId,
                  cause,
                }),
              ),
            );
          }
          yield* persistWatchdogState(threadId, decision.nextState, existingWatchdog);
          return;
        }
      }
    },
  );

  const evaluateThread = (threadId: ThreadId) =>
    threadLocks.withLock(
      threadId,
      evaluateThreadUnlocked(threadId).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("waiting thread watchdog evaluation failed", { threadId, cause }),
        ),
      ),
    );

  // Per-event handler shares the enclosing stream lifecycle; most events exit before any I/O.
  const handle: WaitingThreadWatchdogService["Service"]["handle"] = Effect.fnUntraced(function* (
    event: OrchestrationV2DomainEvent,
  ) {
    if (!eventCanAffectWatchdog(event)) return;
    yield* evaluateThread(event.threadId);
  });

  const runSweep = Effect.fn("WaitingThreadWatchdogService.sweep")(function* () {
    const candidateIds = yield* projections
      .getWatchdogCandidateThreadIds()
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("waiting thread watchdog candidate query failed", { cause }).pipe(
            Effect.as([] as ReadonlyArray<ThreadId>),
          ),
        ),
      );
    yield* Effect.forEach(candidateIds, evaluateThread, { concurrency: 4, discard: true });
  });
  const sweep: WaitingThreadWatchdogService["Service"]["sweep"] = runSweep();

  const wakeCheck: WaitingThreadWatchdogService["Service"]["wakeCheck"] = Effect.fn(
    "WaitingThreadWatchdogService.wakeCheck",
  )(function* (input) {
    yield* Effect.annotateCurrentSpan({ threadId: input.threadId });
    return yield* threadLocks.withLock(
      input.threadId,
      Effect.gen(function* () {
        const records = yield* projections
          .getThreadRecords(input.threadId, ["runs", "providerThreads", "runtimeRequests"])
          .pipe(
            Effect.catchTags({
              ProjectionStoreThreadNotFoundError: () =>
                Effect.fail(
                  new OrchestrationV2WakeCheckThreadError({
                    threadId: input.threadId,
                    reason: "not_found",
                  }),
                ),
            }),
            Effect.mapError((cause) =>
              cause._tag === "OrchestrationV2WakeCheckThreadError"
                ? cause
                : new OrchestrationV2WakeCheckThreadError({
                    threadId: input.threadId,
                    cause,
                  }),
            ),
          );
        if (records.thread.archivedAt !== null || records.thread.deletedAt !== null) {
          return yield* new OrchestrationV2WakeCheckThreadError({
            threadId: input.threadId,
            reason: "archived_or_deleted",
          });
        }
        if (records.thread.settledOverride === "settled" || records.thread.settledAt !== null) {
          return yield* new OrchestrationV2WakeCheckThreadError({
            threadId: input.threadId,
            reason: "settled",
          });
        }
        const eligibility = isThreadEligibleForWatchdog({
          thread: records.thread,
          runs: records.runs,
          providerThreads: records.providerThreads,
          runtimeRequests: records.runtimeRequests,
        });
        if (!eligibility.eligible) {
          return yield* new OrchestrationV2WakeCheckThreadError({
            threadId: input.threadId,
            reason: "not_waiting",
          });
        }
        const { monitoredTasks } = eligibility;
        const tasksFingerprint = monitoredTasksFingerprint(monitoredTasks);
        const now = yield* DateTime.now;
        const nowIso = IsoDateTime.make(DateTime.formatIso(now));
        const uuid = yield* random.uuidV4();
        const messageId = MessageId.make(
          `${WATCHDOG_MANUAL_MESSAGE_PREFIX}${input.threadId}:${uuid}`,
        );
        const prompt = buildWatchdogCheckMessage({
          manual: true,
          tasks: monitoredTasks,
        });
        yield* engine
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`server:watchdog-manual:${input.threadId}:${uuid}`),
            threadId: input.threadId,
            messageId,
            text: prompt.text,
            notification: {
              source: { kind: "system" },
              outcome: "updated",
              summary: prompt.summary,
              detail: prompt.text,
            },
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationV2WakeCheckThreadError({
                  threadId: input.threadId,
                  cause,
                }),
            ),
          );

        const existingWatchdog = records.thread.watchdog ?? null;
        const updated: OrchestrationV2ThreadWatchdog =
          existingWatchdog !== null
            ? {
                ...existingWatchdog,
                lastWakeAt: nowIso,
                tasksFingerprint: existingWatchdog.tasksFingerprint ?? tasksFingerprint,
              }
            : {
                silentSince: IsoDateTime.make(DateTime.formatIso(records.thread.updatedAt)),
                wakeCount: NonNegativeInt.make(0),
                lastWakeAt: nowIso,
                tasksFingerprint,
              };
        yield* persistWatchdogState(input.threadId, updated, existingWatchdog).pipe(Effect.ignore);

        return {
          threadId: input.threadId,
          messageId,
          wokenAt: nowIso,
        } satisfies OrchestrationV2WakeCheckThreadResult;
      }),
    );
  });

  const start: WaitingThreadWatchdogService["Service"]["start"] = Effect.fn(
    "WaitingThreadWatchdogService.start",
  )(function* () {
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) => handle(event)).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("waiting thread watchdog event stream failed", { cause }),
        ),
      ),
    );
    if (Option.isSome(schedulerOpt)) {
      yield* schedulerOpt.value.register("waiting-thread-watchdog", sweep);
    }
  });

  return WaitingThreadWatchdogService.of({ start, sweep, handle, wakeCheck });
});

export const layer = Layer.effect(WaitingThreadWatchdogService, make);
