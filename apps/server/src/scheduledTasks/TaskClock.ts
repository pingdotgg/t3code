import {
  ScheduledTaskError,
  ScheduledTaskSchedule,
  type ScheduledTask,
  type ScheduledTaskClockStatus,
} from "@t3tools/contracts/scheduledTask";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { routineSpan } from "@t3tools/shared/observability";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as Schedule from "./Schedule.ts";

export interface DeliveryReceipt {
  readonly fireKey: string;
  readonly slot: DateTime.DateTime;
  // These writes share the service's transactions with the corresponding run state.
  readonly isCurrent: Effect.Effect<boolean, ScheduledTaskError>;
  readonly begin: (startedAt: string) => Effect.Effect<void, ScheduledTaskError>;
  readonly settle: Effect.Effect<void, ScheduledTaskError>;
}

export interface InterruptedDelivery {
  readonly fireKey: string;
  readonly retrySlot: DateTime.DateTime | null;
  readonly settle: Effect.Effect<void, ScheduledTaskError>;
}

export interface Tasks {
  readonly list: Effect.Effect<ReadonlyArray<ScheduledTask>, ScheduledTaskError>;
  readonly find: (
    id: ScheduledTask["id"],
  ) => Effect.Effect<ScheduledTask | null, ScheduledTaskError>;
  readonly changed: Effect.Effect<void>;
}

type Occurrence = { readonly receipt?: DeliveryReceipt } & (
  | { readonly _tag: "Due"; readonly task: ScheduledTask; readonly slot: DateTime.DateTime }
  | { readonly _tag: "Missed"; readonly task: ScheduledTask; readonly now: DateTime.Zoned }
);

export type OnOccurrence<E, R> = (occurrence: Occurrence) => Effect.Effect<void, E, R>;

export class TaskClock extends Context.Service<
  TaskClock,
  {
    // The service persists these decisions alongside its guarded task and outcome writes.
    readonly nextRunAt: typeof Schedule.nextRunAt;
    readonly nextRunAfterRun: typeof Schedule.nextRunAfterRun;
    readonly interruptedRunTiming: typeof Schedule.interruptedRunTiming;
    readonly invalidate: Effect.Effect<void>;
    /** The current status first, then each change. Never ends. */
    readonly status: Stream.Stream<ScheduledTaskClockStatus>;
    readonly interruptedDelivery?: (
      task: ScheduledTask,
    ) => Effect.Effect<InterruptedDelivery | undefined, ScheduledTaskError>;
    readonly register: <E, R>(
      onOccurrence: OnOccurrence<E, R>,
      tasks: Tasks,
    ) => Effect.Effect<void, never, Scope.Scope | R>;
  }
>()("t3/scheduledTasks/TaskClock") {}

const decodeScheduleJson = Schema.decodeUnknownEffect(Schema.fromJsonString(ScheduledTaskSchedule));

type ListDueTasks = (
  now: DateTime.DateTime,
) => Effect.Effect<ReadonlyArray<ScheduledTask>, SqlError.SqlError, SqlClient.SqlClient>;

const makeLocal = Effect.fn("TaskClock.makeLocal")(function* (listDueTasks: ListDueTasks) {
  const scheduler = yield* Scheduler.Scheduler;
  const sql = yield* SqlClient.SqlClient;
  const hint = DueHint.make();
  // Unset until the first poll, which also covers a zone change while the server was off.
  const slotsZone = yield* Ref.make<string | null>(null);

  // Saved slots are instants, so a zone change leaves them at the old zone's time of day.
  const rezoneSlots = Effect.fn("TaskClock.rezoneSlots")(function* (
    tasks: Tasks,
    now: DateTime.Zoned,
  ) {
    // Decoded row by row, so one corrupt task cannot stop the others.
    const rows = yield* sql<{
      readonly task_id: string;
      readonly schedule_json: string;
      readonly next_run_at: string;
    }>`
      SELECT task_id, schedule_json, next_run_at FROM scheduled_tasks
      WHERE enabled = 1 AND next_run_at IS NOT NULL AND last_run_status <> 'running'
    `.pipe(NodeSqliteClient.readOnly);
    for (const row of rows) {
      const schedule = yield* Effect.option(decodeScheduleJson(row.schedule_json));
      const saved = DateTime.make(row.next_run_at);
      if (Option.isNone(schedule) || Option.isNone(saved)) continue;
      const slot = Schedule.rezonedFixedTimeSlot(schedule.value, saved.value, now);
      if (slot === null) continue;
      const updated = yield* sql`
        UPDATE scheduled_tasks
        SET next_run_at = ${DateTime.formatIso(slot)}, updated_at = ${DateTime.formatIso(now)}
        WHERE task_id = ${row.task_id} AND next_run_at = ${row.next_run_at}
          AND schedule_json = ${row.schedule_json} AND last_run_status <> 'running'
        RETURNING task_id
      `;
      if (updated.length === 0) continue;
      yield* hint.invalidate;
      yield* tasks.changed;
    }
  });

  const runDueTasks = Effect.fn("TaskClock.runDueTasks", { attributes: routineSpan })(
    function* <E, R>(scope: Scope.Scope, onOccurrence: OnOccurrence<E, R>, tasks: Tasks) {
      const nowMs = yield* Clock.currentTimeMillis;
      const now = DateTime.setZone(DateTime.makeUnsafe(nowMs), DateTime.zoneMakeLocal());
      const zone = DateTime.zoneToString(now.zone);
      if ((yield* Ref.get(slotsZone)) !== zone) {
        yield* rezoneSlots(tasks, now);
        yield* Ref.set(slotsZone, zone);
      }
      if (yield* hint.isIdle(nowMs)) return;
      const readVersion = yield* hint.version;
      const [next] = yield* sql<{ next_run_at: string | null }>`
        SELECT MIN(next_run_at) AS next_run_at FROM scheduled_tasks
        WHERE enabled = 1 AND next_run_at IS NOT NULL AND last_run_status <> 'running'
      `.pipe(NodeSqliteClient.readOnly);
      // Compare as text like listDueTasks: expanded years sort first but parse far ahead.
      const nextRunAt = next?.next_run_at ?? null;
      if (nextRunAt === null || nextRunAt > DateTime.formatIso(now)) {
        const nextDueAt =
          nextRunAt === null
            ? Option.some(Infinity)
            : DateTime.make(nextRunAt).pipe(Option.map(DateTime.toEpochMillis));
        if (Option.isSome(nextDueAt) && nextDueAt.value > nowMs) {
          yield* hint.record(readVersion, nextDueAt.value, nowMs);
        }
        return;
      }

      const due = yield* listDueTasks(now).pipe(Effect.provideService(SqlClient.SqlClient, sql));
      for (const task of due) {
        if (task.nextRunAt === null) continue;
        const dueAt = DateTime.makeUnsafe(task.nextRunAt);
        yield* Effect.suspend(() => {
          // A missed slot does not skip a later one the server is back in time for.
          const slot = Schedule.isMissedFixedTimeRun(task.schedule, dueAt, now)
            ? Schedule.currentFixedTimeSlot(task.schedule, now)
            : dueAt;
          return onOccurrence(
            slot === null ? { _tag: "Missed", task, now } : { _tag: "Due", task, slot },
          );
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Scheduled task run failed", { taskId: task.id, cause }),
          ),
          // A hung dispatch must not hold the scheduler permit. The service serializes each task.
          Effect.forkIn(scope, { startImmediately: true }),
        );
      }
    },
    Effect.mapError(
      (cause) => new ScheduledTaskError({ message: "Could not list schedule tasks.", cause }),
    ),
  );

  return TaskClock.of({
    nextRunAt: Schedule.nextRunAt,
    nextRunAfterRun: Schedule.nextRunAfterRun,
    interruptedRunTiming: Schedule.interruptedRunTiming,
    invalidate: hint.invalidate,
    status: Stream.make<[ScheduledTaskClockStatus]>({ kind: "local" }).pipe(
      Stream.concat(Stream.never),
    ),
    register: Effect.fn("TaskClock.register")(function* <E, R>(
      onOccurrence: OnOccurrence<E, R>,
      tasks: Tasks,
    ) {
      const scope = yield* Effect.scope;
      yield* scheduler.register("scheduled-tasks", runDueTasks(scope, onOccurrence, tasks));
    }),
  });
});

export const layerLocal = (listDueTasks: ListDueTasks) =>
  Layer.effect(TaskClock, makeLocal(listDueTasks));
