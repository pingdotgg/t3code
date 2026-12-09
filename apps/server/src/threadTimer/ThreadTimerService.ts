import {
  CommandId,
  MessageId,
  NonNegativeInt,
  ThreadId,
  TurnItemId,
  type OrchestrationV2StoredEvent,
  type ThreadTimerMutateInput,
  type ThreadTimerMutateResult,
  type ThreadTimerSnapshot,
  type ThreadTimerState,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { routineSpan } from "@t3tools/shared/observability";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import type { OrchestratorV2DispatchResult } from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import {
  computeThreadTimerStatus,
  formatExpiryNotification,
  formatPassiveTimerLine,
  formatTimerDuration,
  parseTimerSlashCommand,
  type ThreadTimerRecord,
  type ThreadTimerStatus,
} from "./ThreadTimerLogic.ts";
import * as ThreadTimerStore from "./ThreadTimerStore.ts";

export class ThreadTimerError extends Schema.TaggedError<ThreadTimerError>()("ThreadTimerError", {
  operation: Schema.String,
  threadId: Schema.optional(ThreadId),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Thread timer ${this.operation} failed.`;
  }
}

export interface ThreadTimerStartResult {
  readonly elapsedSeconds: number;
  readonly remainingSeconds: number;
  readonly budgetSeconds: number;
  readonly startEpochMs: number;
  readonly deadlineEpochMs: number;
  readonly label: string | null;
}

export interface ThreadTimerClearResult {
  readonly cleared: boolean;
}

export type ThreadTimerSlashCommandResult =
  | { readonly handled: false }
  | { readonly handled: true; readonly dispatch: OrchestratorV2DispatchResult };

const PERMANENT_EXPIRY_DISPATCH_ERRORS = new Set([
  "ThreadManagementThreadArchivedError",
  "ThreadManagementThreadNotFoundError",
  "OrchestratorThreadNotFoundError",
]);

export class ThreadTimerService extends Context.Service<
  ThreadTimerService,
  {
    readonly start: (input: {
      readonly threadId: ThreadId;
      readonly budgetSeconds: number;
      readonly label?: string | null | undefined;
      readonly nowMs?: number | undefined;
      readonly notifyActiveTurn?: boolean | undefined;
    }) => Effect.Effect<ThreadTimerStartResult, ThreadTimerError>;
    readonly status: (input: {
      readonly threadId: ThreadId;
      readonly nowMs?: number | undefined;
    }) => Effect.Effect<ThreadTimerStatus, ThreadTimerError>;
    readonly clear: (input: {
      readonly threadId: ThreadId;
    }) => Effect.Effect<ThreadTimerClearResult, ThreadTimerError>;
    readonly handleSlashCommand: (input: {
      readonly threadId: ThreadId;
      readonly text: string;
      readonly commandId?: CommandId | undefined;
      readonly nowMs?: number | undefined;
    }) => Effect.Effect<ThreadTimerSlashCommandResult, ThreadTimerError>;
    readonly sweep: (nowMs?: number) => Effect.Effect<void, ThreadTimerError>;
    readonly pause: (input: {
      readonly threadId: ThreadId;
      readonly nowMs?: number | undefined;
    }) => Effect.Effect<ThreadTimerRecord | null, ThreadTimerError>;
    readonly resume: (input: {
      readonly threadId: ThreadId;
      readonly nowMs?: number | undefined;
    }) => Effect.Effect<ThreadTimerRecord | null, ThreadTimerError>;
    readonly extend: (input: {
      readonly threadId: ThreadId;
      readonly deltaSeconds: number;
      readonly nowMs?: number | undefined;
    }) => Effect.Effect<ThreadTimerRecord | null, ThreadTimerError>;
    readonly mutate: (
      input: ThreadTimerMutateInput,
    ) => Effect.Effect<ThreadTimerMutateResult, ThreadTimerError>;
    readonly subscribe: () => Stream.Stream<ThreadTimerSnapshot, ThreadTimerError>;
  }
>()("t3/threadTimer/ThreadTimerService") {}

const make = Effect.gen(function* () {
  const store = yield* ThreadTimerStore.ThreadTimerStore;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const schedulerOpt = yield* Effect.serviceOption(Scheduler.Scheduler);
  const eventSinkOpt = yield* Effect.serviceOption(EventSink.EventSinkV2);
  const idsOpt = yield* Effect.serviceOption(IdAllocator.IdAllocatorV2);
  const projectionsOpt = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const scope = yield* Effect.scope;
  const expiryLock = yield* Semaphore.make(1);
  const armedFibers = new Map<ThreadId, Fiber.Fiber<void, never>>();
  const snapshotPubSub = yield* PubSub.unbounded<ThreadTimerSnapshot>();

  const recordToState = (record: ThreadTimerRecord): ThreadTimerState => ({
    threadId: record.threadId,
    startEpochMs: record.startEpochMs,
    deadlineEpochMs: record.deadlineEpochMs,
    budgetSeconds: NonNegativeInt.make(Math.max(0, Math.round(record.budgetSeconds))),
    label: record.label,
    pausedRemainingSeconds:
      record.pausedRemainingSeconds === null
        ? null
        : NonNegativeInt.make(Math.max(0, Math.round(record.pausedRemainingSeconds))),
    expiredNotifiedAtMs: record.expiredNotifiedAtMs,
    updatedAtMs: record.updatedAtMs,
  });

  const readSnapshot = Effect.fn("ThreadTimerService.readSnapshot")(function* () {
    const records = yield* store
      .listAll()
      .pipe(Effect.mapError((cause) => new ThreadTimerError({ operation: "listAll", cause })));
    return { timers: records.map(recordToState) } satisfies ThreadTimerSnapshot;
  });

  const publishSnapshot = Effect.fn("ThreadTimerService.publishSnapshot")(function* () {
    const snapshot = yield* readSnapshot();
    yield* PubSub.publish(snapshotPubSub, snapshot);
  });

  const cancelArmedFiber = Effect.fnUntraced(function* (threadId: ThreadId) {
    const existing = armedFibers.get(threadId);
    if (existing !== undefined) {
      armedFibers.delete(threadId);
      yield* Fiber.interrupt(existing);
    }
  });

  const fireExpiryUnlocked = Effect.fn("ThreadTimerService.fireExpiryUnlocked")(function* (
    record: ThreadTimerRecord,
    nowMs: number,
  ) {
    const current = yield* store
      .get(record.threadId)
      .pipe(
        Effect.mapError(
          (cause) => new ThreadTimerError({ operation: "get", threadId: record.threadId, cause }),
        ),
      );
    if (
      current === null ||
      current.startEpochMs !== record.startEpochMs ||
      current.expiredNotifiedAtMs !== null ||
      nowMs < current.deadlineEpochMs
    ) {
      return;
    }

    const identity = `thread-timer-expired:${current.threadId}:${current.startEpochMs}`;
    const expiryText = formatExpiryNotification(current, nowMs);

    const dispatchResult = yield* Effect.gen(function* () {
      const target = yield* threads.getThreadRecords(current.threadId, []);
      yield* threads.sendToThread({
        projectId: target.thread.projectId,
        commandId: CommandId.make(identity),
        threadId: current.threadId,
        messageId: MessageId.make(identity),
        text: expiryText,
        attachments: [],
        mode: "auto",
        createdBy: "agent",
        creationSource: "server",
      });
      return "dispatched" as const;
    }).pipe(
      Effect.catch((error) => {
        const tag =
          typeof error === "object" && error !== null && "_tag" in error
            ? String((error as { readonly _tag?: unknown })._tag)
            : "";
        if (PERMANENT_EXPIRY_DISPATCH_ERRORS.has(tag)) {
          return Effect.logDebug("thread-timer.expiry-skipped-terminal-thread", {
            threadId: current.threadId,
            tag,
          }).pipe(Effect.as("permanent_skip" as const));
        }
        return Effect.logWarning("thread-timer.expiry-dispatch-failed", {
          threadId: current.threadId,
          error,
        }).pipe(Effect.as("retry" as const));
      }),
    );

    if (dispatchResult === "retry") {
      return;
    }

    yield* store
      .markExpiredNotified({
        threadId: current.threadId,
        startEpochMs: current.startEpochMs,
        notifiedAtMs: nowMs,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ThreadTimerError({
              operation: "markExpiredNotified",
              threadId: current.threadId,
              cause,
            }),
        ),
      );

    yield* publishSnapshot().pipe(Effect.ignore);

    if (dispatchResult === "dispatched") {
      yield* Effect.logInfo("thread-timer.expired", {
        threadId: current.threadId,
        budgetSeconds: current.budgetSeconds,
        label: current.label,
      });
    }
  });

  const fireExpiry = (record: ThreadTimerRecord, nowMs?: number) =>
    expiryLock.withPermits(1)(
      Effect.gen(function* () {
        const effectiveNowMs = nowMs ?? DateTime.toEpochMillis(yield* DateTime.now);
        yield* fireExpiryUnlocked(record, effectiveNowMs);
      }),
    );

  const armExpiryFiber = Effect.fnUntraced(function* (record: ThreadTimerRecord, nowMs: number) {
    yield* cancelArmedFiber(record.threadId);
    const delayMs = Math.max(0, record.deadlineEpochMs - nowMs);
    const fiber = yield* Effect.sleep(Duration.millis(delayMs)).pipe(
      Effect.andThen(
        fireExpiry(record).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("thread-timer.armed-expiry-failed", {
              threadId: record.threadId,
              cause,
            }),
          ),
        ),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          if (armedFibers.get(record.threadId) === fiber) {
            armedFibers.delete(record.threadId);
          }
        }),
      ),
      Effect.forkIn(scope),
    );
    armedFibers.set(record.threadId, fiber);
  });

  const emitSlashNotice = Effect.fn("ThreadTimerService.emitSlashNotice")(function* (input: {
    readonly threadId: ThreadId;
    readonly title: string;
    readonly message: string;
    readonly level?: "info" | "warning" | "error";
    readonly commandId?: CommandId | undefined;
    readonly nowMs: number;
  }) {
    if (Option.isNone(eventSinkOpt) || Option.isNone(idsOpt)) {
      return { sequence: 0, storedEvents: [] };
    }
    const eventSink = eventSinkOpt.value;
    const ids = idsOpt.value;
    const now = DateTime.makeUnsafe(input.nowMs);

    const latestRunId = Option.isSome(projectionsOpt)
      ? yield* projectionsOpt.value.getThreadRecords(input.threadId, ["runs"]).pipe(
          Effect.map((records) => records.runs.at(-1)?.id ?? null),
          Effect.orElseSucceed(() => null),
        )
      : null;

    const result = yield* Effect.gen(function* () {
      const eventId = yield* ids.allocate.event({ threadId: input.threadId });
      const turnItemId = TurnItemId.make(`timer-notice:${eventId}`);
      const storedEvents: ReadonlyArray<OrchestrationV2StoredEvent> = yield* eventSink.write({
        ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
        events: [
          {
            id: eventId,
            type: "turn-item.updated",
            threadId: input.threadId,
            ...(latestRunId === null ? {} : { runId: latestRunId }),
            occurredAt: now,
            payload: {
              id: turnItemId,
              threadId: input.threadId,
              runId: latestRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: NonNegativeInt.make(0),
              status: "completed",
              title: input.title,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "system_notice",
              message: input.message,
              ...(input.level === undefined ? {} : { level: input.level }),
            },
          },
        ],
      });
      const sequence = storedEvents.at(-1)?.sequence ?? 0;
      return { sequence, storedEvents };
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("thread-timer.slash-notice-failed", {
          threadId: input.threadId,
          cause,
        }).pipe(
          Effect.as({ sequence: 0, storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent> }),
        ),
      ),
    );
    return result;
  });

  const start: ThreadTimerService["Service"]["start"] = Effect.fn("ThreadTimerService.start")(
    function* (input) {
      const budgetSeconds = Math.round(input.budgetSeconds);
      if (!Number.isFinite(budgetSeconds) || budgetSeconds <= 0) {
        return yield* new ThreadTimerError({
          operation: "start",
          threadId: input.threadId,
          cause: new Error("budgetSeconds must be a positive number."),
        });
      }
      const nowMs = input.nowMs ?? DateTime.toEpochMillis(yield* DateTime.now);
      const deadlineEpochMs = nowMs + budgetSeconds * 1000;
      const normalizedLabel = input.label?.trim() ? input.label.trim() : null;
      const record: ThreadTimerRecord = {
        threadId: input.threadId,
        startEpochMs: nowMs,
        deadlineEpochMs,
        budgetSeconds,
        label: normalizedLabel,
        pausedRemainingSeconds: null,
        expiredNotifiedAtMs: null,
        updatedAtMs: nowMs,
      };
      yield* store
        .upsert(record)
        .pipe(
          Effect.mapError(
            (cause) =>
              new ThreadTimerError({ operation: "start", threadId: input.threadId, cause }),
          ),
        );
      yield* armExpiryFiber(record, nowMs);
      yield* publishSnapshot().pipe(Effect.ignore);
      // Client-initiated starts notify the agent immediately: a running turn gets steered,
      // an idle thread starts a turn so the budget never goes unheard until expiry. The
      // slash-command and MCP paths skip this because the model already sees those directly.
      // Best-effort: a failed dispatch never fails the start itself.
      if (input.notifyActiveTurn === true) {
        const steerIdentity = `thread-timer-started:${input.threadId}:${nowMs}`;
        const steerText = `[Time budget started${normalizedLabel ? ` (${normalizedLabel})` : ""}: ${formatTimerDuration(budgetSeconds)} budget]`;
        yield* threads.getThreadRecords(input.threadId, []).pipe(
          Effect.flatMap((target) =>
            threads.sendToThread({
              projectId: target.thread.projectId,
              commandId: CommandId.make(steerIdentity),
              threadId: input.threadId,
              messageId: MessageId.make(steerIdentity),
              text: steerText,
              attachments: [],
              mode: "auto",
              createdBy: "agent",
              creationSource: "server",
            }),
          ),
          Effect.catch((error) =>
            Effect.logDebug("thread-timer.start-notify-skipped", {
              threadId: input.threadId,
              error,
            }),
          ),
        );
      }
      yield* Effect.logInfo("thread-timer.started", {
        threadId: input.threadId,
        budgetSeconds,
        label: normalizedLabel,
      });
      return {
        elapsedSeconds: 0,
        remainingSeconds: budgetSeconds,
        budgetSeconds,
        startEpochMs: nowMs,
        deadlineEpochMs,
        label: normalizedLabel,
      };
    },
  );

  const status: ThreadTimerService["Service"]["status"] = Effect.fn("ThreadTimerService.status")(
    function* (input) {
      const record = yield* store
        .get(input.threadId)
        .pipe(
          Effect.mapError(
            (cause) =>
              new ThreadTimerError({ operation: "status", threadId: input.threadId, cause }),
          ),
        );
      const nowMs = input.nowMs ?? DateTime.toEpochMillis(yield* DateTime.now);
      return computeThreadTimerStatus(record, nowMs);
    },
  );

  const clear: ThreadTimerService["Service"]["clear"] = Effect.fn("ThreadTimerService.clear")(
    function* (input) {
      yield* cancelArmedFiber(input.threadId);
      const cleared = yield* store
        .clear(input.threadId)
        .pipe(
          Effect.mapError(
            (cause) =>
              new ThreadTimerError({ operation: "clear", threadId: input.threadId, cause }),
          ),
        );
      if (cleared) {
        yield* publishSnapshot().pipe(Effect.ignore);
        yield* Effect.logInfo("thread-timer.cleared", { threadId: input.threadId });
      }
      return { cleared };
    },
  );

  const handleSlashCommand: ThreadTimerService["Service"]["handleSlashCommand"] = Effect.fn(
    "ThreadTimerService.handleSlashCommand",
  )(function* (input) {
    const parsed = parseTimerSlashCommand(input.text);
    if (parsed === null) {
      return { handled: false } as const;
    }
    const nowMs = input.nowMs ?? DateTime.toEpochMillis(yield* DateTime.now);
    switch (parsed.kind) {
      case "start": {
        const started = yield* start({
          threadId: input.threadId,
          budgetSeconds: parsed.budgetSeconds,
          label: parsed.label,
          nowMs,
        });
        const labelSuffix = started.label ? ` (${started.label})` : "";
        const dispatch = yield* emitSlashNotice({
          threadId: input.threadId,
          title: "Timer started",
          message: `Time budget${labelSuffix} set to ${formatTimerDuration(started.budgetSeconds)}.`,
          level: "info",
          commandId: input.commandId,
          nowMs,
        });
        return { handled: true, dispatch } as const;
      }
      case "clear": {
        const { cleared } = yield* clear({ threadId: input.threadId });
        const dispatch = yield* emitSlashNotice({
          threadId: input.threadId,
          title: "Timer cleared",
          message: cleared ? "Active time budget cleared." : "No active timer on this thread.",
          level: "info",
          commandId: input.commandId,
          nowMs,
        });
        return { handled: true, dispatch } as const;
      }
      case "status": {
        const record = yield* store
          .get(input.threadId)
          .pipe(
            Effect.mapError(
              (cause) =>
                new ThreadTimerError({ operation: "status", threadId: input.threadId, cause }),
            ),
          );
        const message =
          record === null
            ? "No active timer on this thread. Start one with /timer 10m."
            : formatPassiveTimerLine(record, nowMs);
        const dispatch = yield* emitSlashNotice({
          threadId: input.threadId,
          title: "Timer status",
          message,
          level: "info",
          commandId: input.commandId,
          nowMs,
        });
        return { handled: true, dispatch } as const;
      }
      case "invalid": {
        const dispatch = yield* emitSlashNotice({
          threadId: input.threadId,
          title: "Invalid /timer command",
          message: parsed.message,
          level: "warning",
          commandId: input.commandId,
          nowMs,
        });
        return { handled: true, dispatch } as const;
      }
    }
  });

  const pause: ThreadTimerService["Service"]["pause"] = Effect.fn("ThreadTimerService.pause")(
    function* (input) {
      const nowMs = input.nowMs ?? DateTime.toEpochMillis(yield* DateTime.now);
      const record = yield* store
        .get(input.threadId)
        .pipe(
          Effect.mapError(
            (cause) =>
              new ThreadTimerError({ operation: "pause", threadId: input.threadId, cause }),
          ),
        );
      if (
        record === null ||
        record.pausedRemainingSeconds !== null ||
        nowMs >= record.deadlineEpochMs
      ) {
        return record;
      }
      yield* cancelArmedFiber(input.threadId);
      const remainingSeconds = Math.min(
        record.budgetSeconds,
        Math.max(1, Math.ceil((record.deadlineEpochMs - nowMs) / 1000)),
      );
      const updated: ThreadTimerRecord = {
        ...record,
        pausedRemainingSeconds: remainingSeconds,
        updatedAtMs: nowMs,
      };
      yield* store
        .upsert(updated)
        .pipe(
          Effect.mapError(
            (cause) =>
              new ThreadTimerError({ operation: "pause", threadId: input.threadId, cause }),
          ),
        );
      yield* publishSnapshot().pipe(Effect.ignore);
      yield* Effect.logInfo("thread-timer.paused", {
        threadId: input.threadId,
        remainingSeconds,
      });
      return updated;
    },
  );

  const resume: ThreadTimerService["Service"]["resume"] = Effect.fn("ThreadTimerService.resume")(
    function* (input) {
      const nowMs = input.nowMs ?? DateTime.toEpochMillis(yield* DateTime.now);
      const record = yield* store
        .get(input.threadId)
        .pipe(
          Effect.mapError(
            (cause) =>
              new ThreadTimerError({ operation: "resume", threadId: input.threadId, cause }),
          ),
        );
      if (record === null || record.pausedRemainingSeconds === null) {
        return record;
      }
      const elapsedSeconds = Math.max(0, record.budgetSeconds - record.pausedRemainingSeconds);
      const updated: ThreadTimerRecord = {
        ...record,
        startEpochMs: nowMs - elapsedSeconds * 1000,
        deadlineEpochMs: nowMs + record.pausedRemainingSeconds * 1000,
        pausedRemainingSeconds: null,
        expiredNotifiedAtMs: null,
        updatedAtMs: nowMs,
      };
      yield* store
        .upsert(updated)
        .pipe(
          Effect.mapError(
            (cause) =>
              new ThreadTimerError({ operation: "resume", threadId: input.threadId, cause }),
          ),
        );
      yield* armExpiryFiber(updated, nowMs);
      yield* publishSnapshot().pipe(Effect.ignore);
      yield* Effect.logInfo("thread-timer.resumed", { threadId: input.threadId });
      return updated;
    },
  );

  const extend: ThreadTimerService["Service"]["extend"] = Effect.fn("ThreadTimerService.extend")(
    function* (input) {
      const deltaSeconds = Math.round(input.deltaSeconds);
      if (!Number.isFinite(deltaSeconds) || deltaSeconds <= 0) {
        return yield* new ThreadTimerError({
          operation: "extend",
          threadId: input.threadId,
          cause: new Error("deltaSeconds must be a positive number."),
        });
      }
      const nowMs = input.nowMs ?? DateTime.toEpochMillis(yield* DateTime.now);
      const record = yield* store
        .get(input.threadId)
        .pipe(
          Effect.mapError(
            (cause) =>
              new ThreadTimerError({ operation: "extend", threadId: input.threadId, cause }),
          ),
        );
      if (record === null) {
        return null;
      }
      const budgetSeconds = record.budgetSeconds + deltaSeconds;
      let updated: ThreadTimerRecord;
      if (record.pausedRemainingSeconds !== null) {
        updated = {
          ...record,
          budgetSeconds,
          pausedRemainingSeconds: record.pausedRemainingSeconds + deltaSeconds,
          updatedAtMs: nowMs,
        };
      } else if (nowMs >= record.deadlineEpochMs) {
        updated = {
          ...record,
          budgetSeconds,
          startEpochMs: nowMs - (budgetSeconds - deltaSeconds) * 1000,
          deadlineEpochMs: nowMs + deltaSeconds * 1000,
          expiredNotifiedAtMs: null,
          updatedAtMs: nowMs,
        };
      } else {
        updated = {
          ...record,
          budgetSeconds,
          deadlineEpochMs: record.deadlineEpochMs + deltaSeconds * 1000,
          expiredNotifiedAtMs: null,
          updatedAtMs: nowMs,
        };
      }
      yield* store
        .upsert(updated)
        .pipe(
          Effect.mapError(
            (cause) =>
              new ThreadTimerError({ operation: "extend", threadId: input.threadId, cause }),
          ),
        );
      if (updated.pausedRemainingSeconds === null) {
        yield* armExpiryFiber(updated, nowMs);
      }
      yield* publishSnapshot().pipe(Effect.ignore);
      yield* Effect.logInfo("thread-timer.extended", {
        threadId: input.threadId,
        deltaSeconds,
      });
      return updated;
    },
  );

  const mutate: ThreadTimerService["Service"]["mutate"] = Effect.fn("ThreadTimerService.mutate")(
    function* (input) {
      switch (input.action) {
        case "start": {
          yield* start({
            threadId: input.threadId,
            budgetSeconds: input.budgetSeconds,
            ...(input.label === undefined ? {} : { label: input.label }),
            notifyActiveTurn: true,
          });
          break;
        }
        case "extend": {
          yield* extend({
            threadId: input.threadId,
            deltaSeconds: input.deltaSeconds,
          });
          break;
        }
        case "pause": {
          yield* pause({ threadId: input.threadId });
          break;
        }
        case "resume": {
          yield* resume({ threadId: input.threadId });
          break;
        }
        case "clear": {
          yield* clear({ threadId: input.threadId });
          break;
        }
      }
      const record = yield* store
        .get(input.threadId)
        .pipe(
          Effect.mapError(
            (cause) =>
              new ThreadTimerError({ operation: "mutate", threadId: input.threadId, cause }),
          ),
        );
      return { timer: record === null ? null : recordToState(record) };
    },
  );

  const subscribe: ThreadTimerService["Service"]["subscribe"] = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before reading to buffer concurrent changes.
        const subscription = yield* PubSub.subscribe(snapshotPubSub);
        return Stream.concat(
          Stream.fromEffect(readSnapshot()),
          Stream.fromSubscription(subscription),
        );
      }),
    );

  const sweep: ThreadTimerService["Service"]["sweep"] = Effect.fn("ThreadTimerService.sweep", {
    attributes: routineSpan,
  })(function* (overrideNowMs) {
    const nowMs = overrideNowMs ?? DateTime.toEpochMillis(yield* DateTime.now);
    const pending = yield* store
      .listUnnotified()
      .pipe(Effect.mapError((cause) => new ThreadTimerError({ operation: "sweep", cause })));
    for (const record of pending) {
      if (nowMs >= record.deadlineEpochMs) {
        yield* fireExpiry(record, nowMs).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("thread-timer.sweep-expiry-failed", {
              threadId: record.threadId,
              cause,
            }),
          ),
        );
      } else if (!armedFibers.has(record.threadId)) {
        yield* armExpiryFiber(record, nowMs);
      }
    }
  });

  if (Option.isSome(schedulerOpt)) {
    yield* schedulerOpt.value.register("thread-timer", sweep());
  } else {
    yield* forkParked(sweep().pipe(Effect.ignore));
  }

  return ThreadTimerService.of({
    start,
    status,
    clear,
    handleSlashCommand,
    sweep,
    pause,
    resume,
    extend,
    mutate,
    subscribe,
  });
});

export const layer = Layer.effect(ThreadTimerService, make);
