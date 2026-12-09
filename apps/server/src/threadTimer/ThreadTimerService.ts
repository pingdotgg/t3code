import {
  CommandId,
  MessageId,
  NonNegativeInt,
  ThreadId,
  TurnItemId,
  type OrchestrationV2StoredEvent,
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
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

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
  });
});

export const layer = Layer.effect(ThreadTimerService, make);
