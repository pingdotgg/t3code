import {
  parseMaxDeliveryAge,
  parseWebhookFilterDrafts,
  webhookFilterDrafts,
  webhookFilterDraftsChanged,
  type WebhookFilterDraft,
} from "@t3tools/client-runtime/scheduled-task-webhook";
import { scheduleTimeZoneLabel } from "@t3tools/client-runtime/scheduled-task-time-zone";
import {
  isWebhookDedupeTemplate,
  normalizeScheduledTaskCron,
  validateScheduledTaskCron,
  type ScheduledTask,
  type ScheduledTaskUpsertSchedule,
  type ScheduledTaskWebhookSignature,
} from "@t3tools/contracts";
import { msg, part, plural, select } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";

/** apps/mobile's scheduledTaskDraft ScheduleDraft: every mode's fields, so switching modes keeps them. */
export type ScheduleDraft = {
  readonly mode: "fixed_time" | "cron" | "once" | "interval" | "webhook";
  readonly timeOfDay: string;
  readonly cronExpression: string;
  /** ISO time for a one-time run. Empty until the user picks the "Once" mode. */
  readonly runAt: string;
  readonly weekdays: ReadonlyArray<number>;
  readonly intervalMinutes: string;
  readonly signature: ScheduledTaskWebhookSignature | null;
  readonly maxDeliveryAgeMinutes: string;
  readonly replayKey: string;
  readonly coalesceKey: string;
  readonly coalesceWindowSeconds: string;
  readonly filters: ReadonlyArray<WebhookFilterDraft>;
  /** The filter rows the form opened with. */
  readonly savedFilters: ReadonlyArray<WebhookFilterDraft>;
};

export const DEFAULT_CRON_EXPRESSION = "0 9-17 * * 1-5";

export const DEFAULT_SCHEDULE: ScheduleDraft = {
  mode: "fixed_time",
  timeOfDay: "09:00",
  cronExpression: DEFAULT_CRON_EXPRESSION,
  runAt: "",
  weekdays: [1, 2, 3, 4, 5],
  intervalMinutes: "15",
  signature: null,
  maxDeliveryAgeMinutes: "",
  replayKey: "",
  coalesceKey: "",
  coalesceWindowSeconds: "",
  filters: [],
  savedFilters: [],
};

export function scheduleDraftForTask(task: Pick<ScheduledTask, "schedule">): ScheduleDraft {
  switch (task.schedule.type) {
    case "fixed_time":
      return {
        ...DEFAULT_SCHEDULE,
        timeOfDay: task.schedule.timeOfDay,
        weekdays: task.schedule.weekdays?.length
          ? [...new Set(task.schedule.weekdays)].sort((a, b) => a - b)
          : [0, 1, 2, 3, 4, 5, 6],
      };
    case "once":
      return { ...DEFAULT_SCHEDULE, mode: "once", runAt: task.schedule.runAt };
    case "cron":
      return { ...DEFAULT_SCHEDULE, mode: "cron", cronExpression: task.schedule.expression };
    case "interval":
      return {
        ...DEFAULT_SCHEDULE,
        mode: "interval",
        intervalMinutes: String(Math.max(1, task.schedule.everyMs / 60_000)),
      };
    case "webhook":
      return {
        ...DEFAULT_SCHEDULE,
        mode: "webhook",
        signature: task.schedule.signature,
        replayKey: task.schedule.dedupe?.replayKey ?? "",
        coalesceKey: task.schedule.dedupe?.coalesceKey ?? "",
        coalesceWindowSeconds:
          task.schedule.dedupe?.coalesceWindowSeconds === undefined
            ? ""
            : String(task.schedule.dedupe.coalesceWindowSeconds),
        maxDeliveryAgeMinutes:
          task.schedule.maxDeliveryAgeMinutes == null
            ? ""
            : String(task.schedule.maxDeliveryAgeMinutes),
        filters: webhookFilterDrafts(task.schedule.filters),
        savedFilters: webhookFilterDrafts(task.schedule.filters),
      };
  }
}

export function parseIntervalMinutes(value: string): number {
  return Number(value.trim().replace(",", "."));
}

/** The schedule to save, or null when the draft is not a valid schedule. */
export function scheduleFromDraft(draft: ScheduleDraft): ScheduledTaskUpsertSchedule | null {
  if (draft.mode === "webhook") {
    const maxDeliveryAgeMinutes = parseMaxDeliveryAge(draft.maxDeliveryAgeMinutes);
    if (maxDeliveryAgeMinutes === undefined) return null;
    const replayKey = draft.replayKey.trim();
    const coalesceKey = draft.coalesceKey.trim();
    if ([replayKey, coalesceKey].some((key) => key && !isWebhookDedupeTemplate(key))) return null;
    const coalesceWindowSeconds = draft.coalesceWindowSeconds?.trim()
      ? Number(draft.coalesceWindowSeconds)
      : undefined;
    if (
      coalesceWindowSeconds !== undefined &&
      (!Number.isInteger(coalesceWindowSeconds) ||
        coalesceWindowSeconds < 10 ||
        coalesceWindowSeconds > 3600)
    )
      return null;
    const parsedFilters = parseWebhookFilterDrafts(draft.filters);
    if (!("filters" in parsedFilters)) return null;
    // No secret is sent, so the server keeps the stored one.
    return {
      type: "webhook",
      signature:
        draft.signature === null
          ? null
          : {
              header: draft.signature.header,
              encoding: draft.signature.encoding,
              prefix: draft.signature.prefix,
            },
      maxDeliveryAgeMinutes,
      ...(replayKey || coalesceKey || coalesceWindowSeconds !== undefined
        ? {
            dedupe: {
              ...(replayKey ? { replayKey } : {}),
              ...(coalesceKey ? { coalesceKey } : {}),
              ...(coalesceWindowSeconds === undefined ? {} : { coalesceWindowSeconds }),
            },
          }
        : { dedupe: {} }),
      // Only edited filters are sent; the server keeps the stored ones otherwise.
      ...(webhookFilterDraftsChanged(draft.savedFilters, draft.filters)
        ? { filters: parsedFilters.filters }
        : {}),
    };
  }
  if (draft.mode === "cron") {
    const expression = normalizeScheduledTaskCron(draft.cronExpression);
    return validateScheduledTaskCron(expression) === undefined
      ? { type: "cron", expression }
      : null;
  }
  if (draft.mode === "once") {
    const runAt = new Date(draft.runAt);
    return Number.isNaN(runAt.getTime()) ? null : { type: "once", runAt: runAt.toISOString() };
  }
  if (draft.mode === "interval") {
    const minutes = parseIntervalMinutes(draft.intervalMinutes);
    const everyMs = Math.round(minutes * 60_000);
    return minutes >= 1 && Number.isSafeInteger(everyMs) ? { type: "interval", everyMs } : null;
  }
  const weekdays = [...new Set(draft.weekdays)].sort((a, b) => a - b);
  if (
    !/^([01]?\d|2[0-3]):[0-5]\d$/.test(draft.timeOfDay) ||
    weekdays.length === 0 ||
    weekdays.some((day) => !Number.isInteger(day) || day < 0 || day > 6)
  ) {
    return null;
  }
  return {
    type: "fixed_time",
    timeOfDay: draft.timeOfDay,
    ...(weekdays.length === 7 ? {} : { weekdays }),
  };
}

/** Monday first, as apps/mobile lists them. */
export const DAYS: ReadonlyArray<number> = [1, 2, 3, 4, 5, 6, 0];

// 2024-01-07 was a Sunday, so day index 0 to 6 maps onto Sunday to Saturday.
export function weekdayLabel(index: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" }).format(
    Date.UTC(2024, 0, 7 + index),
  );
}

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
      .map((day) => weekdayLabel(day, locale))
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
  });
}

export function formatRunAtDate(value: Date): string {
  return value.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
}

export function formatRunAtTime(value: Date): string {
  return value.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

/** The next whole hour, where a one-time run starts when the user picks "Once". */
export function nextWholeHour(now: number): string {
  return new Date(Math.ceil(now / 3_600_000) * 3_600_000).toISOString();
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
  if (task.schedule.type === "interval")
    return formatScheduledTaskInterval(task.schedule.everyMs, resolve);
  if (task.schedule.type === "cron") {
    const zone = scheduleTimeZoneLabel(timeZone, task.nextRunAt);
    return zone === undefined
      ? resolve(msg`Cron (${{ expression: task.schedule.expression }})`)
      : resolve(msg`Cron (${{ expression: task.schedule.expression }}) ${{ zone }}`);
  }
  const days = task.schedule.weekdays?.length
    ? repeatLabel(task.schedule.weekdays, resolve, locale)
    : resolve(msg("Every day"));
  const zone = scheduleTimeZoneLabel(timeZone, task.nextRunAt);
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

export function formatScheduledTaskInterval(everyMs: number, resolve: MessageResolver): string {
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

  const time = next.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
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
