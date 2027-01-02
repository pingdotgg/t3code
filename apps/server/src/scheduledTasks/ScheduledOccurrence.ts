import type { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { isOutsideIntervalWindow } from "./Schedule.ts";

/** Names one dispatch of a task; the message and command ids of the run are built from it. */
export const directRunFireKey = (
  taskId: ScheduledTaskId,
  startedAt: DateTime.DateTime,
  trigger: string,
) => `${taskId}:${DateTime.toEpochMillis(startedAt)}:${trigger}`;

const decodeSchedule = Schema.decodeUnknownOption(
  Schema.fromJsonString(ScheduledTask.fields.schedule),
);

/**
 * Whether a timed occurrence still queued on a thread may no longer start: its task runs
 * inside a window that closed while the occurrence waited. Run now and webhook deliveries are
 * explicit requests and never expire.
 */
export const isQueuedOccurrenceExpired = Effect.fn("ScheduledOccurrence.isQueuedOccurrenceExpired")(
  function* (
    message: { readonly id: string; readonly scheduledTaskId?: ScheduledTaskId | undefined },
    queuedAt: DateTime.DateTime,
  ) {
    const taskId = message.scheduledTaskId;
    if (
      taskId === undefined ||
      !message.id.startsWith(`scheduled-task-message:${taskId}:`) ||
      !message.id.endsWith(":scheduled")
    ) {
      return false;
    }
    const sql = yield* SqlClient.SqlClient;
    // A failed read starts the run, as it would have before the task had a window.
    const [row] = yield* sql<{ readonly schedule_json: string }>`
    SELECT schedule_json FROM scheduled_tasks WHERE task_id = ${taskId}
  `.pipe(
      NodeSqliteClient.readOnly,
      Effect.orElseSucceed(() => []),
    );
    const schedule = row === undefined ? Option.none() : decodeSchedule(row.schedule_json);
    if (Option.isNone(schedule)) return false;
    const now = yield* DateTime.withCurrentZoneLocal(DateTime.nowInCurrentZone);
    return isOutsideIntervalWindow(schedule.value, queuedAt, now);
  },
);
