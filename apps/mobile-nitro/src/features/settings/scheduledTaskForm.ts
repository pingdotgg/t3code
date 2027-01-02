import { clockOptions } from "@t3tools/client-runtime/clock-format";
import { intervalFromLabel } from "@t3tools/client-runtime/scheduled-task-start-time";
import { scheduleTimeZoneLabel } from "@t3tools/client-runtime/scheduled-task-time-zone";
import { weekdayShortLabel } from "@t3tools/client-runtime/weekday-label";
import {
  scheduledTaskEffectiveIntervalMs,
  type ScheduledTask,
} from "@t3tools/contracts/scheduledTask";
import { msg, part, plural, select } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";

/** Monday first, as apps/mobile lists them. */
export const DAYS: ReadonlyArray<number> = [1, 2, 3, 4, 5, 6, 0];

function isWeekdays(weekdays: ReadonlyArray<number>): boolean {
  const days = new Set(weekdays);
  return days.size === 5 && [1, 2, 3, 4, 5].every((day) => days.has(day));
}

export function repeatLabel(
  weekdays: ReadonlyArray<number>,
  resolve: MessageResolver,
  locale: string,
): string {
  const days = new Set(weekdays);
  if (days.size === 7) return resolve(msg("Every day"));
  if (isWeekdays(weekdays)) return resolve(msg("Weekdays"));
  return (
    DAYS.filter((day) => days.has(day))
      .map((day) => weekdayShortLabel(day, locale))
      .join(", ") || resolve(msg("Choose days"))
  );
}

export function toggleWeekday(weekdays: ReadonlyArray<number>, day: number): ReadonlyArray<number> {
  return weekdays.includes(day)
    ? weekdays.filter((entry) => entry !== day)
    : [...weekdays, day].sort((left, right) => left - right);
}

// A stored wall time names no date or zone, so format it in UTC where nothing can shift it.
export function formatTime(value: string): string {
  const [hours, minutes] = value.split(":").map(Number);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return value;
  return new Date(Date.UTC(2000, 0, 1, hours ?? 9, minutes ?? 0)).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
    timeZone: "UTC",
    ...clockOptions(),
  });
}

export function formatRunAtDate(value: Date): string {
  return value.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
}

export function formatRunAtTime(value: Date): string {
  return value.toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
    ...clockOptions(),
  });
}

export function describeSchedule(
  task: Pick<ScheduledTask, "schedule" | "nextRunAt">,
  timeZone: string | undefined,
  resolve: MessageResolver,
  locale: string,
): string {
  if (task.schedule.type === "webhook") return resolve(msg("On webhook"));
  if (task.schedule.type === "once") {
    const runAt = new Date(task.schedule.runAt);
    return resolve(
      msg`Once, ${{ date: formatRunAtDate(runAt) }} at ${{ time: formatRunAtTime(runAt) }}`,
    );
  }
  const zone = scheduleTimeZoneLabel(timeZone, task.nextRunAt);
  if (task.schedule.type === "interval") {
    const { everyMs, startTime } = task.schedule;
    const interval = formatScheduledTaskInterval(everyMs, resolve);
    return startTime === undefined
      ? interval
      : resolve(intervalFromLabel(interval, formatTime(startTime), zone));
  }
  const days = task.schedule.weekdays?.length
    ? repeatLabel(task.schedule.weekdays, resolve, locale)
    : resolve(msg("Every day"));
  const time = formatTime(task.schedule.timeOfDay);
  return zone === undefined
    ? resolve(msg`${{ days }} at ${{ time }}`)
    : resolve(msg`${{ days }} at ${{ time }} ${{ zone }}`);
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const INTERVAL_UNITS = [
  [
    7 * DAY,
    msg("Every week"),
    (count: number) =>
      msg`${plural({ count }, { one: part`${{ count }} week`, other: part`${{ count }} weeks` })}`,
  ],
  [
    DAY,
    msg("Every day"),
    (count: number) =>
      msg`${plural({ count }, { one: part`${{ count }} day`, other: part`${{ count }} days` })}`,
  ],
  [
    HOUR,
    msg("Every hour"),
    (count: number) =>
      msg`${plural({ count }, { one: part`${{ count }} hour`, other: part`${{ count }} hours` })}`,
  ],
  [
    MINUTE,
    msg("Every minute"),
    (count: number) =>
      msg`${plural({ count }, { one: part`${{ count }} minute`, other: part`${{ count }} minutes` })}`,
  ],
  [
    1_000,
    msg("Every second"),
    (count: number) =>
      msg`${plural({ count }, { one: part`${{ count }} second`, other: part`${{ count }} seconds` })}`,
  ],
  [
    1,
    msg("Every millisecond"),
    (count: number) =>
      msg`${plural({ count }, { one: part`${{ count }} millisecond`, other: part`${{ count }} milliseconds` })}`,
  ],
] as const;

export function formatScheduledTaskInterval(storedMs: number, resolve: MessageResolver): string {
  const everyMs = scheduledTaskEffectiveIntervalMs(storedMs);
  let remaining = everyMs;
  const parts: string[] = [];
  for (const [size, every, amount] of INTERVAL_UNITS) {
    const count = Math.floor(remaining / size);
    if (count === 0) continue;
    if (count === 1 && remaining === everyMs && remaining === size) return resolve(every);
    parts.push(resolve(amount(count)));
    remaining %= size;
  }
  return resolve(msg`Every ${{ duration: parts.join(" ") }}`);
}

function localCalendarDay(date: Date): number {
  // Compare calendar days, not 24-hour spans: DST days can have 23 or 25 hours.
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY;
}

const WEEKDAY_KEYS = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
] as const;

export function formatNextScheduledTaskRun(
  nextRunAt: string,
  now: number,
  resolve: MessageResolver,
): string {
  const next = new Date(nextRunAt);
  const current = new Date(now);
  const remaining = next.getTime() - now;
  if (!Number.isFinite(remaining)) return resolve(msg("Next run unavailable"));
  if (remaining <= 0) return resolve(msg("Next run due"));

  const days = localCalendarDay(next) - localCalendarDay(current);
  if (days === 0) {
    if (remaining < MINUTE) return resolve(msg("Next run in less than a minute"));
    const minutes = Math.round(remaining / MINUTE);
    if (minutes < 60) {
      return resolve(
        msg`${plural({ count: minutes }, { one: part`Next run in ${{ count: minutes }} minute`, other: part`Next run in ${{ count: minutes }} minutes` })}`,
      );
    }
    return resolve(
      msg`${plural({ count: Math.round(remaining / HOUR) }, { one: part`Next run in ${{ count: Math.round(remaining / HOUR) }} hour`, other: part`Next run in ${{ count: Math.round(remaining / HOUR) }} hours` })}`,
    );
  }

  const time = next.toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
    ...clockOptions(),
  });
  if (days === 1) return resolve(msg`Next run tomorrow at ${{ time }}`);
  if (days <= 7) {
    return resolve(
      msg`${select({ day: WEEKDAY_KEYS[next.getDay()] ?? "saturday" }, { sunday: part`Next run next Sunday at ${{ time }}`, monday: part`Next run next Monday at ${{ time }}`, tuesday: part`Next run next Tuesday at ${{ time }}`, wednesday: part`Next run next Wednesday at ${{ time }}`, thursday: part`Next run next Thursday at ${{ time }}`, friday: part`Next run next Friday at ${{ time }}`, other: part`Next run next Saturday at ${{ time }}` })}`,
    );
  }
  const date = next.toLocaleDateString([], {
    month: "short",
    day: "numeric",
    ...(next.getFullYear() !== current.getFullYear() ? { year: "numeric" as const } : {}),
  });
  return resolve(msg`Next run ${{ date }} at ${{ time }}`);
}
