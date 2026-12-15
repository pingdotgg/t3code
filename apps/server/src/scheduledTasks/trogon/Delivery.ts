import { ScheduledTaskError, ScheduledTaskId, type ScheduledTask } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { CATCHUP_WINDOW_MS } from "../Schedule.ts";
import type { DeliveryReceipt, OnOccurrence, Tasks } from "../TaskClock.ts";
import { subjectFor, type Binding } from "./Reconcile.ts";
import type { Delivery } from "./Transport.ts";

const receiptError = () =>
  new ScheduledTaskError({ message: "Could not record scheduler delivery." });

function receipt(
  sql: SqlClient.SqlClient,
  binding: Binding,
  task: ScheduledTask,
  sequence: string,
  at: string,
): DeliveryReceipt {
  const id = binding.schedule_id;
  return {
    fireKey: `trogon:${id}:${sequence}`,
    slot: DateTime.makeUnsafe(at),
    begin: sql`UPDATE trogon_task_schedules SET running_sequence = ${sequence}, running_at = ${at}
      WHERE schedule_id = ${id} AND state = 'active' AND retired = 0
        AND last_sequence = ${binding.last_sequence} AND active_from IS ${binding.active_from}
        AND EXISTS (SELECT 1 FROM scheduled_tasks WHERE task_id = ${task.id}
          AND updated_at = ${task.updatedAt} AND enabled = 1 AND last_run_status <> 'running')
      RETURNING task_id`.pipe(
      Effect.mapError(receiptError),
      Effect.flatMap((rows) => (rows.length ? Effect.void : Effect.fail(receiptError()))),
    ),
    settle: sql`UPDATE trogon_task_schedules SET last_sequence = ${sequence}, last_at = ${at},
        running_sequence = NULL, running_at = NULL
      WHERE schedule_id = ${id} AND last_sequence = ${binding.last_sequence}`.pipe(
      Effect.mapError(receiptError),
      Effect.asVoid,
    ),
  };
}

export const interruptedDelivery = (sql: SqlClient.SqlClient) =>
  Effect.fn("Trogon.interruptedDelivery")(function* (task: ScheduledTask) {
    const [binding] = yield* sql<Binding>`SELECT * FROM trogon_task_schedules
      WHERE task_id = ${task.id} AND created_at = ${task.createdAt} AND running_sequence IS NOT NULL`.pipe(
      Effect.mapError(receiptError),
    );
    return binding?.running_sequence && binding.running_at
      ? receipt(sql, binding, task, binding.running_sequence, binding.running_at)
      : undefined;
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
