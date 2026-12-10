import {
  IsoDateTime,
  type BotBusyError,
  type BotId,
  type BotNotFoundError,
  type BotRun,
  type BotRunTrigger,
  type ScheduleId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Cron from "effect/Cron";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import type { BotDatabase } from "../BotDatabase.ts";

export function parseBotCron(expression: string) {
  return Cron.parse(expression);
}

export function nextBotDueAt(cron: string, from: number): string | null {
  const parsed = parseBotCron(cron);
  if (Result.isFailure(parsed)) return null;
  try {
    return Cron.next(parsed.success, from).toISOString();
  } catch {
    return null;
  }
}

interface ScheduleRow {
  readonly id: ScheduleId;
  readonly bot_id: BotId;
  readonly cron: string;
  readonly next_due_at: string | null;
}

type ScheduleTrigger = Extract<BotRunTrigger, { kind: "schedule" }>;

export const runBotSchedules = Effect.fn("BotRunService.runBotSchedules")(function* (
  sql: BotDatabase["Service"],
  configuration: Stream.Stream<unknown>,
  trigger: (
    botId: BotId,
    by: ScheduleTrigger,
    advance: { readonly cron: string; readonly nextDueAt: string | null },
  ) => Effect.Effect<BotRun, BotBusyError | BotNotFoundError>,
) {
  const wake = yield* Queue.sliding<void>(1);
  yield* Stream.runForEach(configuration, () => Queue.offer(wake, undefined)).pipe(
    Effect.forkScoped,
  );
  return yield* Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const schedules = yield* sql<ScheduleRow>`
      SELECT s.id, s.bot_id, s.cron, s.next_due_at
      FROM bot_schedules s JOIN bots b ON b.id = s.bot_id
      WHERE b.status = 'enabled' AND s.enabled = 1
      ORDER BY s.id
    `.pipe(Effect.orDie);
    let next = Number.POSITIVE_INFINITY;
    const due: Array<{ schedule: ScheduleRow; at: string }> = [];
    for (const schedule of schedules) {
      const at = schedule.next_due_at ?? nextBotDueAt(schedule.cron, now);
      if (at === null) continue;
      if (schedule.next_due_at === null) {
        yield* sql`
          UPDATE bot_schedules SET next_due_at = ${at}
          WHERE id = ${schedule.id} AND cron = ${schedule.cron} AND enabled = 1
            AND next_due_at IS NULL
            AND EXISTS (SELECT 1 FROM bots WHERE id = ${schedule.bot_id} AND status = 'enabled')
        `.pipe(Effect.orDie);
      }
      const millis = Date.parse(at);
      if (millis <= now) due.push({ schedule, at });
      else next = Math.min(next, millis);
    }
    if (due.length > 0) {
      yield* Effect.forEach(
        due,
        ({ schedule, at }) =>
          trigger(
            schedule.bot_id,
            { kind: "schedule", scheduleId: schedule.id, dueAt: IsoDateTime.make(at) },
            { cron: schedule.cron, nextDueAt: nextBotDueAt(schedule.cron, now) },
          ).pipe(Effect.ignore),
        { concurrency: "unbounded", discard: true },
      );
      return;
    }
    const changed = Queue.take(wake);
    yield* Number.isFinite(next)
      ? changed.pipe(
          Effect.timeoutOption(
            Duration.millis(Math.max(0, next - (yield* Clock.currentTimeMillis))),
          ),
        )
      : changed;
  }).pipe(Effect.forever);
});
