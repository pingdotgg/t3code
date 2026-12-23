import { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { ScheduledTaskError, type ScheduledTask } from "@t3tools/contracts/scheduledTask";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { CATCHUP_WINDOW_MS } from "../Schedule.ts";
import type { DeliveryReceipt, OnOccurrence, Tasks } from "../TaskClock.ts";
import * as Occurrence from "./Occurrence.ts";
import { subjectFor, type Binding } from "./Reconcile.ts";
import type { Delivery } from "./Transport.ts";

const receiptError = (cause?: unknown) =>
  new ScheduledTaskError({
    message: "Could not record scheduler delivery.",
    ...(cause === undefined ? {} : { cause }),
  });

const settle = (
  sql: SqlClient.SqlClient,
  id: string,
  sequence: string,
  at: string,
  previous: string,
) =>
  sql`UPDATE trogon_task_schedules SET last_sequence = ${sequence}, last_at = ${at}
    WHERE schedule_id = ${id} AND last_sequence = ${previous}`.pipe(
    Effect.mapError(receiptError),
    Effect.asVoid,
  );

function receipt(
  sql: SqlClient.SqlClient,
  binding: Binding,
  task: ScheduledTask,
  sequence: string,
  at: string,
): DeliveryReceipt {
  const id = binding.schedule_id;
  // Both dispatch and missed-run decisions check the same generation inside their transaction.
  const isCurrent = sql`SELECT 1 FROM trogon_task_schedules
    WHERE schedule_id = ${id} AND state = 'active' AND retired = 0
      AND last_sequence = ${binding.last_sequence} AND active_from IS ${binding.active_from}
      AND EXISTS (SELECT 1 FROM scheduled_tasks WHERE task_id = ${task.id}
        AND created_at = ${task.createdAt} AND updated_at = ${task.updatedAt}
        AND enabled = 1 AND last_run_status <> 'running')`.pipe(
    Effect.mapError(receiptError),
    Effect.map((rows) => rows.length > 0),
  );
  return {
    fireKey: `trogon:${id}:${sequence}`,
    slot: DateTime.makeUnsafe(at),
    isCurrent,
    begin: Effect.fn("Trogon.begin")(function* (startedAt: string) {
      if (!(yield* isCurrent)) return yield* receiptError();
      yield* sql`INSERT INTO trogon_task_attempts (task_id, started_at, schedule_id, sequence, slot)
        VALUES (${task.id}, ${startedAt}, ${id}, ${sequence}, ${at})`.pipe(
        Effect.mapError(receiptError),
      );
    }),
    settle: settle(sql, id, sequence, at, binding.last_sequence),
  };
}

const decodeAttempt = Schema.decodeUnknownOption(
  Schema.Struct({
    schedule_id: Occurrence.ScheduleId,
    sequence: Occurrence.Sequence,
    slot: Occurrence.Instant,
    superseded: Schema.Literals([0, 1]),
  }),
);

export const interruptedDelivery = (sql: SqlClient.SqlClient) =>
  Effect.fn("Trogon.interruptedDelivery")(function* (task: ScheduledTask) {
    const [attempt] =
      yield* sql`SELECT schedule_id, sequence, slot, superseded FROM trogon_task_attempts
      WHERE task_id = ${task.id} AND started_at = ${task.lastRunAt}`.pipe(
        Effect.mapError(receiptError),
      );
    if (!attempt) return undefined;
    const decoded = decodeAttempt(attempt);
    if (Option.isNone(decoded)) return yield* receiptError();
    const { schedule_id: id, sequence, slot, superseded } = decoded.value;
    return {
      fireKey: `trogon:${id}:${sequence}`,
      retrySlot: task.enabled && !superseded ? slot : null,
      settle: settle(sql, id, String(sequence), DateTime.formatIso(slot), String(sequence - 1n)),
    };
  });

export const deliver = Effect.fn("Trogon.deliver")(function* <E, R>(
  sql: SqlClient.SqlClient,
  owner: string,
  tasks: Tasks,
  onOccurrence: OnOccurrence<E, R>,
  delivery: Delivery,
  invalidate: Effect.Effect<void>,
) {
  const { scheduleId, sequence, at } = delivery;
  const read = sql<Binding>`SELECT * FROM trogon_task_schedules WHERE schedule_id = ${scheduleId} AND owner = ${owner}`;
  const [binding] = yield* read;
  if (
    !binding ||
    binding.retired ||
    binding.state === "remove" ||
    delivery.subject !== subjectFor(owner, binding.task_id) ||
    BigInt(sequence) <= BigInt(binding.last_sequence)
  )
    return true;
  const task = yield* tasks.find(ScheduledTaskId.make(binding.task_id));
  if (!task || task.createdAt !== binding.created_at || task.schedule.type === "webhook")
    return true;
  const decision = receipt(sql, binding, task, sequence, at);
  if (!task.enabled || (binding.active_from && at < binding.active_from)) {
    yield* decision.settle;
    yield* invalidate;
    return true;
  }
  if (binding.state !== "active" || task.lastRunStatus === "running") return false;

  // JetStream can deliver the next slot before a failed delivery's delayed retry.
  if (BigInt(sequence) !== BigInt(binding.last_sequence) + 1n) return false;
  const now = yield* Clock.currentTimeMillis;
  const late = now - DateTime.toEpochMillis(decision.slot);
  if (late < 0) return false;
  yield* onOccurrence(
    delivery.expired || late > CATCHUP_WINDOW_MS
      ? {
          _tag: "Missed",
          task,
          now: DateTime.setZone(DateTime.makeUnsafe(now), DateTime.zoneMakeLocal()),
          receipt: decision,
        }
      : { _tag: "Due", task, slot: decision.slot, receipt: decision },
  );
  // A busy task or a stale snapshot can make the service return without committing.
  const [current] = yield* read;
  return !current || current.retired !== 0 || BigInt(current.last_sequence) >= BigInt(sequence);
});
