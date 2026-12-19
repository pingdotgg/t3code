import {
  parseMaxDeliveryAge,
  parseWebhookFilterDrafts,
  webhookDedupeDraft,
  webhookDedupeDraftChanged,
  webhookFilterDrafts,
  webhookFilterDraftsChanged,
  type WebhookDedupeDraft,
  type WebhookFilterDraft,
} from "@t3tools/client-runtime/scheduled-task-webhook";
import { describeFixedTimeSchedule, MONTHS } from "@t3tools/client-runtime/scheduled-task-schedule";
import { scheduleTimeZoneLabel } from "@t3tools/client-runtime/scheduled-task-time-zone";
import {
  isWebhookDedupeTemplate,
  type ScheduledTask,
  type ScheduledTaskUpsertSchedule,
  type ScheduledTaskWebhookSignature,
} from "@t3tools/contracts";
import { msg, part, plural, select } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";

/** apps/mobile's scheduledTaskDraft ScheduleDraft: every mode's fields, so switching modes keeps them. */
export type ScheduleDraft = WebhookDedupeDraft & {
  readonly mode: "fixed_time" | "once" | "interval" | "webhook";
  readonly timeOfDay: string;
  /** ISO time for a one-time run. Empty until the user picks the "Once" mode. */
  readonly runAt: string;
  readonly dayMode: "week" | "month";
  readonly weekdays: ReadonlyArray<number>;
  readonly monthDays: ReadonlyArray<number>;
  /** Off runs in every month; the month choices are kept so switching back restores them. */
  readonly limitMonths: boolean;
  readonly months: ReadonlyArray<number>;
  readonly intervalMinutes: string;
  readonly signature: ScheduledTaskWebhookSignature | null;
  readonly maxDeliveryAgeMinutes: string;
  readonly filters: ReadonlyArray<WebhookFilterDraft>;
  /** The filter rows the form opened with. */
  readonly savedFilters: ReadonlyArray<WebhookFilterDraft>;
};

export const DEFAULT_SCHEDULE: ScheduleDraft = {
  mode: "fixed_time",
  timeOfDay: "09:00",
  runAt: "",
  dayMode: "week",
  weekdays: [1, 2, 3, 4, 5],
  monthDays: [1],
  limitMonths: false,
  months: MONTHS,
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
    case "fixed_time": {
      const months = task.schedule.months?.length ? uniqueSorted(task.schedule.months) : MONTHS;
      return {
        ...DEFAULT_SCHEDULE,
        timeOfDay: task.schedule.timeOfDay,
        dayMode: task.schedule.monthDays?.length ? "month" : "week",
        weekdays: task.schedule.weekdays?.length
          ? uniqueSorted(task.schedule.weekdays)
          : [0, 1, 2, 3, 4, 5, 6],
        monthDays: task.schedule.monthDays?.length ? uniqueSorted(task.schedule.monthDays) : [1],
        limitMonths: months.length < 12,
        months,
      };
    }
    case "once":
      return { ...DEFAULT_SCHEDULE, mode: "once", runAt: task.schedule.runAt };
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
        ...webhookDedupeDraft(task.schedule.dedupe),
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
export function scheduleFromDraft(
  draft: ScheduleDraft,
  sendWebhookSettings = false,
): ScheduledTaskUpsertSchedule | null {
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
      ...(sendWebhookSettings || webhookDedupeDraftChanged(draft)
        ? {
            dedupe: {
              ...(replayKey ? { replayKey } : {}),
              ...(coalesceKey ? { coalesceKey } : {}),
              ...(coalesceWindowSeconds === undefined ? {} : { coalesceWindowSeconds }),
            },
          }
        : {}),
      // Only edited filters are sent; the server keeps the stored ones otherwise.
      ...(sendWebhookSettings || webhookFilterDraftsChanged(draft.savedFilters, draft.filters)
        ? { filters: parsedFilters.filters }
        : {}),
    };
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
  const weekdays = uniqueSorted(draft.weekdays);
  const monthDays = uniqueSorted(draft.monthDays);
  const months = draft.limitMonths ? uniqueSorted(draft.months) : MONTHS;
  const days = draft.dayMode === "month" ? monthDays : weekdays;
  const [minimum, maximum] = draft.dayMode === "month" ? [1, 31] : [0, 6];
  if (
    !/^([01]?\d|2[0-3]):[0-5]\d$/.test(draft.timeOfDay) ||
    days.length === 0 ||
    days.some((day) => !Number.isInteger(day) || day < minimum || day > maximum) ||
    months.length === 0 ||
    months.some((month) => !Number.isInteger(month) || month < 1 || month > 12)
  ) {
    return null;
  }
  return {
    type: "fixed_time",
    timeOfDay: draft.timeOfDay,
    ...(draft.dayMode === "week" && weekdays.length < 7 ? { weekdays } : {}),
    // Sent even when empty: the server keeps stored month days and months a save omits.
    monthDays: draft.dayMode === "month" && monthDays.length < 31 ? monthDays : [],
    months: months.length < 12 ? months : [],
  };
}

export function uniqueSorted(values: ReadonlyArray<number>): number[] {
  return [...new Set(values)].sort((a, b) => a - b);
}

/** Monday first, as apps/mobile lists them. */
export const DAYS: ReadonlyArray<number> = [1, 2, 3, 4, 5, 6, 0];

export function toggleWeekday(weekdays: ReadonlyArray<number>, day: number): ReadonlyArray<number> {
  return weekdays.includes(day)
    ? weekdays.filter((entry) => entry !== day)
    : [...weekdays, day].sort((left, right) => left - right);
}

export function toggleChoice(values: ReadonlyArray<number>, value: number): ReadonlyArray<number> {
  if (!values.includes(value)) return [...values, value];
  // One choice always stays on; clearing the last would leave nothing to run on.
  return values.length > 1 ? values.filter((item) => item !== value) : values;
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
  const zone = scheduleTimeZoneLabel(timeZone, task.nextRunAt);
  const time = formatTime(task.schedule.timeOfDay);
  return describeFixedTimeSchedule(
    task.schedule,
    zone === undefined ? time : `${time} ${zone}`,
    resolve,
    locale,
  );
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
