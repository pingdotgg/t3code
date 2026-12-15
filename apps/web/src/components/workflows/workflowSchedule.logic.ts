import type { WorkflowSummary } from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { scheduleTimeZoneLabel } from "@t3tools/client-runtime/scheduled-task-time-zone";
import { workflowChip } from "@t3tools/client-runtime/workflows";
import { mSource, msg, part, plural } from "gt-react";

import { type MessageResolver } from "../../i18n/messages";
import { formatTimeOfDay } from "../../timestampFormat";
import type { WorkflowEditableSchedule } from "./workflowScheduleRewrite.logic";

export type WorkflowScheduleFrequency = "daily" | "weekdays" | "weekly" | "interval" | "manual";
export type WorkflowIntervalUnit = "minutes" | "hours";

export interface WorkflowScheduleDraft {
  readonly frequency: WorkflowScheduleFrequency;
  readonly timeOfDay: string;
  readonly weekdays: ReadonlyArray<number>;
  readonly intervalValue: string;
  readonly intervalUnit: WorkflowIntervalUnit;
}

export const QUICK_TIMES = ["08:30", "09:00", "12:00", "18:30", "22:00"] as const;
/** Quick interval presets in minutes (15m, 30m, 1h, 2h, 6h, 12h). */
export const QUICK_INTERVALS = [15, 30, 60, 120, 360, 720] as const;
/** Monday through Sunday using server weekday indexes (0 = Sunday .. 6 = Saturday). */
export const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;

const WORKFLOW_TILE_TONES = [
  "bg-sky-500/15 text-sky-700 dark:text-sky-300",
  "bg-violet-500/15 text-violet-700 dark:text-violet-300",
  "bg-amber-500/15 text-amber-700 dark:text-amber-300",
  "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  "bg-rose-500/15 text-rose-700 dark:text-rose-300",
] as const;

export function workflowTileToneClass(name: string): string {
  const { tone } = workflowChip(name);
  return WORKFLOW_TILE_TONES[tone % WORKFLOW_TILE_TONES.length] ?? WORKFLOW_TILE_TONES[0];
}

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const MAX_INTERVAL_MINUTES = 365 * 24 * 60;
const TIME_OF_DAY_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;

const DEFAULT_WEEKDAYS: ReadonlyArray<number> = [1, 2, 3, 4, 5];

function normalizeWeekdays(weekdays: ReadonlyArray<number> | undefined): ReadonlyArray<number> {
  if (weekdays === undefined) return [];
  return [...new Set(weekdays)]
    .filter((day) => Number.isInteger(day) && day >= 0 && day <= 6)
    .toSorted((left, right) => left - right);
}

function normalizeTimeOfDay(value: string): string | null {
  const match = TIME_OF_DAY_RE.exec(value.trim());
  if (match === null) return null;
  return `${match[1]!.padStart(2, "0")}:${match[2]!}`;
}

function isWeekdaysPreset(days: ReadonlyArray<number>): boolean {
  return (
    days.length === 5 &&
    days[0] === 1 &&
    days[1] === 2 &&
    days[2] === 3 &&
    days[3] === 4 &&
    days[4] === 5
  );
}

export function scheduleToDraft(
  schedule: WorkflowEditableSchedule | undefined,
): WorkflowScheduleDraft {
  if (schedule === undefined) {
    return {
      frequency: "manual",
      timeOfDay: "09:00",
      weekdays: DEFAULT_WEEKDAYS,
      intervalValue: "30",
      intervalUnit: "minutes",
    };
  }
  if (schedule.type === "interval") {
    const totalMinutes = Math.max(1, Math.round(schedule.everyMs / MINUTE_MS));
    if (totalMinutes >= 60 && totalMinutes % 60 === 0) {
      return {
        frequency: "interval",
        timeOfDay: "09:00",
        weekdays: DEFAULT_WEEKDAYS,
        intervalValue: String(totalMinutes / 60),
        intervalUnit: "hours",
      };
    }
    return {
      frequency: "interval",
      timeOfDay: "09:00",
      weekdays: DEFAULT_WEEKDAYS,
      intervalValue: String(totalMinutes),
      intervalUnit: "minutes",
    };
  }
  const normalizedTime = normalizeTimeOfDay(schedule.timeOfDay) ?? "09:00";
  const days = normalizeWeekdays(schedule.weekdays);
  if (days.length === 0 || days.length === 7) {
    return {
      frequency: "daily",
      timeOfDay: normalizedTime,
      weekdays: DEFAULT_WEEKDAYS,
      intervalValue: "30",
      intervalUnit: "minutes",
    };
  }
  if (isWeekdaysPreset(days)) {
    return {
      frequency: "weekdays",
      timeOfDay: normalizedTime,
      weekdays: days,
      intervalValue: "30",
      intervalUnit: "minutes",
    };
  }
  return {
    frequency: "weekly",
    timeOfDay: normalizedTime,
    weekdays: days,
    intervalValue: "30",
    intervalUnit: "minutes",
  };
}

export function draftToSchedule(
  draft: WorkflowScheduleDraft,
):
  | { readonly valid: true; readonly schedule: WorkflowEditableSchedule | null }
  | { readonly valid: false } {
  if (draft.frequency === "manual") {
    return { valid: true, schedule: null };
  }
  if (draft.frequency === "interval") {
    const trimmed = draft.intervalValue.trim();
    if (trimmed === "") return { valid: false };
    const numeric = Number(trimmed);
    if (!Number.isFinite(numeric) || numeric <= 0) return { valid: false };
    const rawMinutes = draft.intervalUnit === "hours" ? numeric * 60 : numeric;
    const totalMinutes = Math.round(rawMinutes);
    if (
      !Number.isFinite(totalMinutes) ||
      Math.abs(rawMinutes - totalMinutes) > 1e-6 ||
      totalMinutes < 1 ||
      totalMinutes > MAX_INTERVAL_MINUTES
    ) {
      return { valid: false };
    }
    return { valid: true, schedule: { type: "interval", everyMs: totalMinutes * MINUTE_MS } };
  }

  const time = normalizeTimeOfDay(draft.timeOfDay);
  if (time === null) return { valid: false };
  if (draft.frequency === "daily") {
    return { valid: true, schedule: { type: "fixed_time", timeOfDay: time } };
  }
  if (draft.frequency === "weekdays") {
    return {
      valid: true,
      schedule: { type: "fixed_time", timeOfDay: time, weekdays: DEFAULT_WEEKDAYS },
    };
  }
  const days = normalizeWeekdays(draft.weekdays);
  if (days.length === 0) return { valid: false };
  if (days.length === 7) {
    return { valid: true, schedule: { type: "fixed_time", timeOfDay: time } };
  }
  return { valid: true, schedule: { type: "fixed_time", timeOfDay: time, weekdays: days } };
}

export function schedulesEqual(
  left: WorkflowEditableSchedule | null | undefined,
  right: WorkflowEditableSchedule | null | undefined,
): boolean {
  if (left == null || right == null) return left == null && right == null;
  if (left.type === "interval" || right.type === "interval") {
    return (
      left.type === "interval" &&
      right.type === "interval" &&
      Math.max(MINUTE_MS, left.everyMs) === Math.max(MINUTE_MS, right.everyMs)
    );
  }
  const leftTime = normalizeTimeOfDay(left.timeOfDay);
  const rightTime = normalizeTimeOfDay(right.timeOfDay);
  const leftDays = normalizeWeekdays(left.weekdays);
  const rightDays = normalizeWeekdays(right.weekdays);
  const leftAll = leftDays.length === 0 || leftDays.length === 7;
  const rightAll = rightDays.length === 0 || rightDays.length === 7;
  return (
    leftTime !== null &&
    leftTime === rightTime &&
    ((leftAll && rightAll) ||
      (!leftAll &&
        !rightAll &&
        leftDays.length === rightDays.length &&
        leftDays.every((day, idx) => day === rightDays[idx])))
  );
}

export function formatWeekdayButtonLabel(
  day: number,
  locale: string,
): { readonly short: string; readonly full: string } {
  const anchor = Date.UTC(2024, 0, 7 + day);
  return {
    short: new Intl.DateTimeFormat(locale, { weekday: "narrow", timeZone: "UTC" }).format(anchor),
    full: new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" }).format(anchor),
  };
}

function joinWeekdayList(labels: ReadonlyArray<string>, locale: string): string {
  if (labels.length <= 1) return labels[0] ?? "";
  try {
    return new Intl.ListFormat(locale, { style: "narrow", type: "conjunction" }).format(labels);
  } catch {
    return labels.join(", ");
  }
}

export function formatWorkflowSchedule(
  schedule: WorkflowEditableSchedule,
  options: {
    readonly timestampFormat: TimestampFormat;
    readonly locale: string;
    readonly resolve?: MessageResolver;
  },
): string {
  const resolve = options.resolve ?? mSource;
  if (schedule.type === "interval") {
    const totalMinutes = Math.max(1, Math.round(schedule.everyMs / MINUTE_MS));
    if (totalMinutes >= 60 && totalMinutes % 60 === 0) {
      const count = totalMinutes / 60;
      return resolve(
        msg`${plural(
          { count },
          {
            "=1": "Every hour",
            other: part`Every ${{ count }} hours`,
          },
        )}`,
      );
    }
    return resolve(
      msg`${plural(
        { count: totalMinutes },
        {
          "=1": "Every minute",
          other: part`Every ${{ count: totalMinutes }} minutes`,
        },
      )}`,
    );
  }

  const time = formatTimeOfDay(schedule.timeOfDay, options.timestampFormat);
  const days = normalizeWeekdays(schedule.weekdays);
  if (days.length === 0 || days.length === 7) {
    return resolve(msg`Daily ${{ time }}`);
  }
  if (isWeekdaysPreset(days)) {
    return resolve(msg`Weekdays ${{ time }}`);
  }
  const ordered = WEEKDAY_ORDER.filter((day) => days.includes(day));
  const labels = ordered.map((day) =>
    new Intl.DateTimeFormat(options.locale, { weekday: "short", timeZone: "UTC" }).format(
      Date.UTC(2024, 0, 7 + day),
    ),
  );
  const dayText = joinWeekdayList(labels, options.locale);
  return resolve(msg`${{ days: dayText }} ${{ time }}`);
}

function formatWorkflowNonScheduleTrigger(
  trigger: string,
  resolve: MessageResolver = mSource,
): string {
  if (trigger.startsWith("webhook ")) {
    return resolve(msg`Webhook: ${{ name: trigger.slice("webhook ".length) }}`);
  }
  if (trigger.startsWith("new issues in ")) {
    return resolve(msg`New issues in ${{ project: trigger.slice("new issues in ".length) }}`);
  }
  if (trigger.startsWith("new pull requests in ")) {
    return resolve(msg`New PRs in ${{ project: trigger.slice("new pull requests in ".length) }}`);
  }
  return trigger;
}

export function formatWorkflowScheduleSummary(
  workflow: WorkflowSummary,
  options: {
    readonly timestampFormat: TimestampFormat;
    readonly locale: string;
    readonly resolve?: MessageResolver;
  },
): {
  readonly kind: "scheduled" | "manual" | "event" | "multiple";
  readonly label: string;
} {
  const resolve = options.resolve ?? mSource;
  const schedules = workflow.schedules ?? [];
  if (schedules.length === 1 && workflow.triggers.length <= 1) {
    return {
      kind: "scheduled",
      label: formatWorkflowSchedule(schedules[0]!.schedule, options),
    };
  }
  if (schedules.length > 0) {
    const first = formatWorkflowSchedule(schedules[0]!.schedule, options);
    const extra = workflow.triggers.length - 1;
    return {
      kind: extra > 0 ? "multiple" : "scheduled",
      label: extra > 0 ? resolve(msg`${{ schedule: first }} (+${{ count: extra }})`) : first,
    };
  }
  if (workflow.triggers.length === 0) {
    return {
      kind: "manual",
      label: resolve(msg`Manual trigger`),
    };
  }
  const firstTrigger = formatWorkflowNonScheduleTrigger(workflow.triggers[0]!, resolve);
  const extra = workflow.triggers.length - 1;
  return {
    kind: extra > 0 ? "multiple" : "event",
    label:
      extra > 0 ? resolve(msg`${{ trigger: firstTrigger }} (+${{ count: extra }})`) : firstTrigger,
  };
}

export function formatIntervalPresetLabel(
  minutes: number,
  resolve: MessageResolver = mSource,
): string {
  if (minutes >= 60 && minutes % 60 === 0) {
    const hours = minutes / 60;
    return resolve(msg`${{ hours }}h`);
  }
  return resolve(msg`${{ minutes }}m`);
}

function safeTimeZone(timeZone: string | undefined): string | undefined {
  if (timeZone === undefined || timeZone.trim() === "") return undefined;
  try {
    Intl.DateTimeFormat("en-US", { timeZone });
    return timeZone;
  } catch {
    return undefined;
  }
}

const WEEKDAY_INDEX_BY_SHORT: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const partsFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getZonedPartsFormatter(timeZone: string | undefined): Intl.DateTimeFormat {
  const key = timeZone ?? "";
  let formatter = partsFormatterCache.get(key);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat("en-US", {
      ...(timeZone === undefined ? {} : { timeZone }),
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      weekday: "short",
      hourCycle: "h23",
    });
    partsFormatterCache.set(key, formatter);
  }
  return formatter;
}

interface ZonedParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly weekDay: number;
}

function getZonedParts(epochMs: number, timeZone: string | undefined): ZonedParts {
  const parts = getZonedPartsFormatter(timeZone).formatToParts(epochMs);
  const num = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((part) => part.type === type)?.value ?? 0);
  const weekdayText = parts.find((part) => part.type === "weekday")?.value ?? "Sun";
  return {
    year: num("year"),
    month: num("month"),
    day: num("day"),
    hour: num("hour"),
    minute: num("minute"),
    second: num("second"),
    weekDay: WEEKDAY_INDEX_BY_SHORT[weekdayText] ?? 0,
  };
}

function zonedDateTimeToEpochMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string | undefined,
): number {
  const wallUtcMs = Date.UTC(year, month - 1, day, hour, minute, 0);
  const p1 = getZonedParts(wallUtcMs, timeZone);
  const offset1 =
    Date.UTC(p1.year, p1.month - 1, p1.day, p1.hour, p1.minute, p1.second) - wallUtcMs;
  const t2 = wallUtcMs - offset1;
  const p2 = getZonedParts(t2, timeZone);
  const offset2 = Date.UTC(p2.year, p2.month - 1, p2.day, p2.hour, p2.minute, p2.second) - t2;
  return wallUtcMs - offset2;
}

export function computeUpcomingRuns(
  schedule: WorkflowEditableSchedule,
  options: {
    readonly nowMs: number;
    readonly timeZone?: string;
    readonly serverNextAt?: string;
    readonly count?: number;
  },
): ReadonlyArray<number> {
  const count = options.count ?? 2;
  if (count <= 0) return [];
  if (schedule.type === "interval") {
    const everyMs = Math.max(MINUTE_MS, schedule.everyMs);
    const serverMs = options.serverNextAt ? Date.parse(options.serverNextAt) : Number.NaN;
    const first =
      Number.isFinite(serverMs) && serverMs > options.nowMs ? serverMs : options.nowMs + everyMs;
    return Array.from({ length: count }, (_, idx) => first + idx * everyMs);
  }

  const parsedTime = TIME_OF_DAY_RE.exec(schedule.timeOfDay.trim());
  if (parsedTime === null) return [];
  const targetHour = Number(parsedTime[1]);
  const targetMinute = Number(parsedTime[2]);
  const days = normalizeWeekdays(schedule.weekdays);
  const allowed = days.length === 0 ? [0, 1, 2, 3, 4, 5, 6] : days;
  const zone = safeTimeZone(options.timeZone);
  const nowParts = getZonedParts(options.nowMs, zone);

  const results: Array<number> = [];
  for (let offset = 0; offset <= 14 && results.length < count; offset += 1) {
    const cal = new Date(Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day + offset));
    if (!allowed.includes(cal.getUTCDay())) continue;
    const candidateMs = zonedDateTimeToEpochMs(
      cal.getUTCFullYear(),
      cal.getUTCMonth() + 1,
      cal.getUTCDate(),
      targetHour,
      targetMinute,
      zone,
    );
    if (candidateMs <= options.nowMs) continue;
    results.push(candidateMs);
  }
  return results;
}

export function formatUpcomingDelta(diffMs: number, resolve: MessageResolver = mSource): string {
  const minutes = Math.max(1, Math.ceil(diffMs / MINUTE_MS));
  if (minutes < 2) return resolve(msg`in under a minute`);
  if (minutes < 60) return resolve(msg`in ${{ minutes }}m`);
  const totalHours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  if (totalHours < 24) {
    return remMinutes > 0
      ? resolve(msg`in ${{ hours: totalHours }}h ${{ minutes: remMinutes }}m`)
      : resolve(msg`in ${{ hours: totalHours }}h`);
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0
    ? resolve(msg`in ${{ days }}d ${{ hours: remHours }}h`)
    : resolve(msg`in ${{ days }}d`);
}

function formatInstantTime(
  epochMs: number,
  timestampFormat: TimestampFormat,
  timeZone: string | undefined,
  formattingLocale: string | undefined,
): string {
  return new Intl.DateTimeFormat(formattingLocale, {
    hour: "numeric",
    minute: "2-digit",
    ...(timestampFormat === "locale" ? {} : { hour12: timestampFormat === "12-hour" }),
    ...(timeZone === undefined ? {} : { timeZone }),
  }).format(epochMs);
}

export function formatUpcomingRun(
  epochMs: number,
  options: {
    readonly nowMs: number;
    readonly timeZone?: string;
    readonly timestampFormat: TimestampFormat;
    readonly locale: string;
    readonly formattingLocale?: string;
    readonly resolve?: MessageResolver;
  },
): { readonly when: string; readonly relative: string } {
  const resolve = options.resolve ?? mSource;
  const zone = safeTimeZone(options.timeZone);
  const time = formatInstantTime(epochMs, options.timestampFormat, zone, options.formattingLocale);
  const nowParts = getZonedParts(options.nowMs, zone);
  const targetParts = getZonedParts(epochMs, zone);
  const todayIndex = Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day) / DAY_MS;
  const targetIndex = Date.UTC(targetParts.year, targetParts.month - 1, targetParts.day) / DAY_MS;
  const dayDiff = targetIndex - todayIndex;

  let when: string;
  if (dayDiff === 0) {
    when = resolve(msg`Today ${{ time }}`);
  } else if (dayDiff === 1) {
    when = resolve(msg`Tomorrow ${{ time }}`);
  } else if (dayDiff > 1 && dayDiff <= 6) {
    const day = new Intl.DateTimeFormat(options.locale, {
      weekday: "short",
      ...(zone === undefined ? {} : { timeZone: zone }),
    }).format(epochMs);
    when = resolve(msg`${{ day }} ${{ time }}`);
  } else {
    const date = new Intl.DateTimeFormat(options.locale, {
      month: "short",
      day: "numeric",
      ...(zone === undefined ? {} : { timeZone: zone }),
    }).format(epochMs);
    when = resolve(msg`${{ date }} ${{ time }}`);
  }

  return {
    when,
    relative: formatUpcomingDelta(epochMs - options.nowMs, resolve),
  };
}

export function formatTimeZoneShort(
  timeZone: string | undefined,
  locale: string,
): string | undefined {
  const zone = safeTimeZone(timeZone);
  if (zone === undefined) return undefined;
  try {
    const part = new Intl.DateTimeFormat(locale, {
      timeZone: zone,
      timeZoneName: "shortGeneric",
    })
      .formatToParts(Date.now())
      .find((entry) => entry.type === "timeZoneName");
    const label = part?.value.trim();
    if (label !== undefined && label.length > 0 && label !== zone) return label;
  } catch {
    // Fall through to default short label when Intl shortGeneric is unavailable.
  }
  return scheduleTimeZoneLabel(zone);
}

export function formatTimeZoneBadge(timeZone: string | undefined, locale?: string): string | null {
  if (timeZone === undefined || timeZone.trim() === "") return null;
  const short =
    locale === undefined ? scheduleTimeZoneLabel(timeZone) : formatTimeZoneShort(timeZone, locale);
  if (short === undefined || short === timeZone) return timeZone;
  return `${timeZone} · ${short}`;
}

export function formatHistoryRunStart(
  isoDate: string,
  options: {
    readonly nowMs: number;
    readonly timestampFormat: TimestampFormat;
    readonly locale: string;
    readonly formattingLocale?: string;
    readonly resolve?: MessageResolver;
  },
): string {
  const epochMs = Date.parse(isoDate);
  if (!Number.isFinite(epochMs)) return "";
  const resolve = options.resolve ?? mSource;
  const time = formatInstantTime(
    epochMs,
    options.timestampFormat,
    undefined,
    options.formattingLocale,
  );
  const nowParts = getZonedParts(options.nowMs, undefined);
  const targetParts = getZonedParts(epochMs, undefined);
  const todayIndex = Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day) / DAY_MS;
  const targetIndex = Date.UTC(targetParts.year, targetParts.month - 1, targetParts.day) / DAY_MS;
  const dayDiff = todayIndex - targetIndex;
  if (dayDiff === 0) return resolve(msg`Today ${{ time }}`);
  if (dayDiff === 1) return resolve(msg`Yesterday ${{ time }}`);
  const date = new Intl.DateTimeFormat(options.locale, {
    month: "short",
    day: "numeric",
    ...(targetParts.year === nowParts.year ? {} : { year: "numeric" }),
  }).format(epochMs);
  return resolve(msg`${{ date }} ${{ time }}`);
}
