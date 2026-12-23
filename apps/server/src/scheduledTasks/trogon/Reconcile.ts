// oxlint-disable-next-line effecttsgo/node-builtin-import -- publish and receive must derive the same subject synchronously.
import * as NodeCrypto from "node:crypto";
import { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import {
  MIN_SCHEDULED_TASK_INTERVAL_MS,
  ScheduledTaskError,
  type ScheduledTask,
} from "@t3tools/contracts/scheduledTask";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { parseTimeOfDay } from "../Schedule.ts";
import { InvalidCommand, type Timing, type Wire } from "./Wire.ts";

export interface Binding {
  readonly task_id: string;
  readonly owner: string;
  readonly schedule_id: string;
  readonly definition: string;
  readonly created_at: string;
  readonly state: "create" | "pause" | "resume" | "remove" | "active" | "paused";
  readonly command_id: string;
  readonly retired: number;
  readonly active_from: string | null;
  readonly last_sequence: string;
  readonly last_at: string | null;
}

const TimingJson = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ type: Schema.Literal("at"), at: Schema.String }),
    Schema.Struct({
      type: Schema.Literal("every"),
      everyMs: Schema.Int,
      startsAt: Schema.optionalKey(Schema.String),
    }),
    Schema.Struct({ type: Schema.Literal("cron"), expr: Schema.String, timezone: Schema.String }),
  ]),
);
const decodeTiming = Schema.decodeUnknownEffect(TimingJson);
const encodeTiming = Schema.encodeEffect(TimingJson);
const isTaskError = Schema.is(ScheduledTaskError);
const isInvalidCommand = Schema.is(InvalidCommand);

// The anchor is fixed when the timer is created. Later next-run values stay on its lattice,
// so only a changed interval replaces the timer.
const withoutAnchor = (timing: Timing) =>
  timing.type === "every" ? { type: timing.type, everyMs: timing.everyMs } : timing;

const hash = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");

export const subjectFor = (owner: string, taskId: string) =>
  `t3code.due.v1.service.${owner}.${hash(taskId)}`;

function timingFor({ schedule, nextRunAt }: ScheduledTask): Timing | null {
  switch (schedule.type) {
    case "webhook":
      return null;
    case "once":
      return { type: "at", at: schedule.runAt };
    case "interval":
      return {
        type: "every",
        everyMs: Math.max(MIN_SCHEDULED_TASK_INTERVAL_MS, schedule.everyMs),
        ...(nextRunAt === null ? {} : { startsAt: nextRunAt }),
      };
    case "fixed_time": {
      const time = parseTimeOfDay(schedule.timeOfDay);
      if (time === null) return null;
      // Trogon uses Sunday=1 while the task contract uses Sunday=0.
      const days = [...new Set(schedule.weekdays)].toSorted().map((day) => day + 1);
      return {
        type: "cron",
        expr: `0 ${time.minute} ${time.hour} * * ${days.join(",") || "*"}`,
        timezone: DateTime.zoneToString(DateTime.zoneMakeLocal()),
      };
    }
  }
}

export function makeReconciler({
  sql,
  wire,
  owner,
  changed,
}: {
  readonly sql: SqlClient.SqlClient;
  readonly wire: Wire;
  readonly owner: string;
  readonly changed: Effect.Effect<void>;
}) {
  const prefix = hash(`service:${owner}`).slice(0, 16);
  const projected = new Map<string, { lastAt: string | null; next: string | null }>();

  // The binding is an outbox. Finish an uncertain command with the original bytes and id
  // even after an edit or deletion, then reconcile the new intent against the result.
  const send = Effect.fn("TrogonClock.send")(function* (binding: Binding) {
    const { schedule_id: scheduleId, command_id: commandId, state } = binding;
    if (state === "active" || state === "paused") return binding;
    projected.delete(scheduleId);
    const command = { scheduleId, commandId };
    const timing = yield* decodeTiming(binding.definition);
    const accepted = yield* Effect.tryPromise({
      try: () =>
        state === "create"
          ? wire.create({ ...command, timing, subject: subjectFor(owner, binding.task_id) })
          : wire[state](command),
      catch: (cause) =>
        new ScheduledTaskError({
          message: isInvalidCommand(cause)
            ? "Scheduler rejected a timer."
            : "Could not synchronize a timer.",
          taskId: ScheduledTaskId.make(binding.task_id),
          cause,
        }),
    }).pipe(
      Effect.as(true),
      // An invalid create never armed a timer. A lost reply still requires replay.
      Effect.catchIf(
        (error) => state === "create" && binding.retired !== 0 && isInvalidCommand(error.cause),
        () => Effect.succeed(false),
      ),
    );
    if (state === "remove" || !accepted) {
      yield* sql`DELETE FROM trogon_task_schedules WHERE schedule_id = ${scheduleId}
        AND command_id = ${commandId}`;
      return undefined;
    }
    const [settled] = yield* sql<Binding>`UPDATE trogon_task_schedules
      SET state = ${state === "pause" ? "paused" : "active"}
      WHERE schedule_id = ${scheduleId} AND command_id = ${commandId} RETURNING *`;
    return settled;
  });

  const change = Effect.fn("TrogonClock.change")(function* (
    binding: Binding,
    action: "remove" | "pause" | "resume",
  ) {
    const [pending] = yield* sql<Binding>`UPDATE trogon_task_schedules
      SET state = ${action}, command_id = ${NodeCrypto.randomUUID()}
      WHERE schedule_id = ${binding.schedule_id} AND command_id = ${binding.command_id} RETURNING *`;
    return pending && (yield* send(pending));
  });

  const refresh = Effect.fn("TrogonClock.refresh")(function* (
    task: ScheduledTask,
    binding: Binding,
  ) {
    if (task.lastRunStatus === "running") return;
    const cached = projected.get(binding.schedule_id);
    if (cached && cached.lastAt === binding.last_at && cached.next === task.nextRunAt) return;
    const summary = yield* Effect.tryPromise({
      try: () => wire.get(binding.schedule_id),
      catch: (cause) => new ScheduledTaskError({ message: "Could not read a timer.", cause }),
    });
    if (
      !summary ||
      summary.paused ||
      (!summary.completed && summary.nextRunAt === null) ||
      (binding.last_at !== null &&
        (summary.lastRunAt === null || Date.parse(summary.lastRunAt) < Date.parse(binding.last_at)))
    ) {
      return yield* new ScheduledTaskError({ message: "Timer projection has not caught up." });
    }
    // Recording the occurrence precedes delivery. Do not advance the local task past it
    // before the service has persisted its decision.
    if (
      summary.lastRunAt !== null &&
      (binding.last_at === null || Date.parse(summary.lastRunAt) > Date.parse(binding.last_at))
    )
      return;
    if (summary.nextRunAt !== task.nextRunAt) {
      const updated = yield* sql`UPDATE scheduled_tasks SET next_run_at = ${summary.nextRunAt}
        WHERE task_id = ${task.id} AND created_at = ${task.createdAt} AND updated_at = ${task.updatedAt}
          AND enabled = 1 AND last_run_status <> 'running' AND next_run_at IS ${task.nextRunAt}
          AND EXISTS (SELECT 1 FROM trogon_task_schedules WHERE schedule_id = ${binding.schedule_id}
            AND retired = 0 AND last_sequence = ${binding.last_sequence})
        RETURNING task_id`;
      if (updated.length === 0) return;
      yield* changed;
    }
    projected.set(binding.schedule_id, { lastAt: binding.last_at, next: summary.nextRunAt });
  });

  const sameTiming = Effect.fn("TrogonClock.sameTiming")(function* (
    definition: string,
    timing: Timing | null | undefined,
  ) {
    if (!timing) return false;
    const stored = yield* decodeTiming(definition);
    return (
      (yield* encodeTiming(withoutAnchor(stored))) === (yield* encodeTiming(withoutAnchor(timing)))
    );
  });

  const reconcile = Effect.fn("TrogonClock.reconcile")(function* (
    task: ScheduledTask | undefined,
    previous: Binding | undefined,
  ) {
    let binding = previous && (yield* send(previous));
    const timing = task && timingFor(task);
    const definition = timing ? yield* encodeTiming(timing) : null;
    const finished = task?.enabled && timing?.type === "at" && task.nextRunAt === null;
    if (
      binding &&
      (binding.retired ||
        binding.created_at !== task?.createdAt ||
        !(yield* sameTiming(binding.definition, timing)) ||
        (finished && task.lastRunStatus !== "running"))
    ) {
      yield* change(binding, "remove");
      binding = undefined;
    }
    if (!task || !timing || finished) return;
    if (!task.enabled) {
      if (binding?.state === "active") yield* change(binding, "pause");
      return;
    }
    if (!binding) {
      const scheduleId = prefix + NodeCrypto.randomBytes(8).toString("hex");
      const [pending] = yield* sql<Binding>`INSERT INTO trogon_task_schedules
        (task_id, owner, schedule_id, definition, created_at, state, command_id)
        SELECT ${task.id}, ${owner}, ${scheduleId}, ${definition}, ${task.createdAt}, 'create', ${NodeCrypto.randomUUID()}
        FROM scheduled_tasks WHERE task_id = ${task.id} AND enabled = 1 AND created_at = ${task.createdAt}
          AND updated_at = ${task.updatedAt} AND next_run_at IS ${task.nextRunAt}
        RETURNING *`;
      if (!pending) return;
      binding = yield* send(pending);
    } else if (binding.state === "paused") {
      binding = yield* change(binding, "resume");
    }
    if (binding && !binding.retired) yield* refresh(task, binding);
  });

  const sync = Effect.fn("TrogonClock.sync")(
    function* (tasks: ReadonlyArray<ScheduledTask>) {
      const bindings = yield* sql<Binding>`SELECT * FROM trogon_task_schedules`;
      if (bindings.some((binding) => binding.owner !== owner)) {
        return yield* new ScheduledTaskError({
          message: "Timers belong to another scheduler owner.",
        });
      }
      const previous = new Map(bindings.map((binding) => [binding.task_id, binding]));
      const current = new Map<string, ScheduledTask>(tasks.map((task) => [task.id, task]));
      const ids = new Set([...previous.keys(), ...current.keys()]);
      const [, [failure]] = yield* Effect.partition(
        ids,
        (id) => reconcile(current.get(id), previous.get(id)),
        { concurrency: 4 },
      );
      if (failure) return yield* failure;
    },
    Effect.mapError((cause) =>
      isTaskError(cause)
        ? cause
        : new ScheduledTaskError({ message: "Could not persist scheduler bindings.", cause }),
    ),
  );

  return { sync };
}
