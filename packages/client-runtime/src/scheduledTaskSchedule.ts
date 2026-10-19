import type {
  ScheduledTaskSchedule,
  ScheduledTaskUpsertSchedule,
} from "@t3tools/contracts/scheduledTask";
import { mSource, msg, ordinal as ordinalBranch, part } from "gt-i18n";
import type { M } from "gt-i18n";

import { formatConjunctionList } from "./listFormat.ts";
import { weekdayShortLabel } from "./weekdayLabel.ts";

type FixedTimeSchedule = Extract<ScheduledTaskSchedule, { readonly type: "fixed_time" }>;
type FixedTimeDays = Pick<FixedTimeSchedule, "weekdays" | "monthDays" | "months">;

const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;
export const MONTH_DAYS = Array.from({ length: 31 }, (_, index) => index + 1);
export const MONTHS = Array.from({ length: 12 }, (_, index) => index + 1);
/** Shown when saving days of the month or chosen months to a server without `scheduledTaskMonthDays`. */
export const MONTH_DAYS_UNSUPPORTED = msg(
  "This environment runs an older T3 Code that can't run tasks on days of the month or in chosen months. Update it, or choose days of the week.",
);
const SHORTEST_MONTH_LENGTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function uniqueSorted(values: ReadonlyArray<number>): number[] {
  return [...new Set(values)].sort((a, b) => a - b);
}

/** Sorted unique values, or null when none or all are chosen: both mean no filter. */
function chosen(values: ReadonlyArray<number> | undefined, all: number): number[] | null {
  const unique = uniqueSorted(values ?? []);
  return unique.length === 0 || unique.length >= all ? null : unique;
}

/** The form fields choosing which days a timed task runs on. */
export interface FixedTimeDaysDraft {
  readonly dayMode: "week" | "month";
  readonly weekdays: ReadonlyArray<number>;
  readonly monthDays: ReadonlyArray<number>;
  /** Off runs in every month; the month choices are kept so switching back restores them. */
  readonly limitMonths: boolean;
  readonly months: ReadonlyArray<number>;
}

export const DEFAULT_FIXED_TIME_DAYS: FixedTimeDaysDraft = {
  dayMode: "week",
  weekdays: [1, 2, 3, 4, 5],
  monthDays: [1],
  limitMonths: false,
  months: MONTHS,
};

export function fixedTimeDaysDraft(schedule: FixedTimeDays): FixedTimeDaysDraft {
  const months = chosen(schedule.months, 12);
  return {
    dayMode: schedule.monthDays?.length ? "month" : "week",
    weekdays: chosen(schedule.weekdays, 7) ?? [0, 1, 2, 3, 4, 5, 6],
    monthDays: schedule.monthDays?.length
      ? uniqueSorted(schedule.monthDays)
      : DEFAULT_FIXED_TIME_DAYS.monthDays,
    limitMonths: months !== null,
    months: months ?? MONTHS,
  };
}

function isSelection(values: ReadonlyArray<number>, minimum: number, maximum: number): boolean {
  return (
    values.length > 0 &&
    values.every((value) => Number.isInteger(value) && value >= minimum && value <= maximum)
  );
}

/** The day fields to save, or null when the active days or months are empty or out of range. */
export function fixedTimeDaysFromDraft(draft: FixedTimeDaysDraft): FixedTimeDays | null {
  const byMonth = draft.dayMode === "month";
  const months = draft.limitMonths ? draft.months : MONTHS;
  if (
    !(byMonth ? isSelection(draft.monthDays, 1, 31) : isSelection(draft.weekdays, 0, 6)) ||
    !isSelection(months, 1, 12)
  ) {
    return null;
  }
  const weekdays = byMonth ? null : chosen(draft.weekdays, 7);
  return {
    ...(weekdays ? { weekdays } : {}),
    // Sent even when empty: the server keeps stored month days and months a save omits.
    monthDays: (byMonth ? chosen(draft.monthDays, 31) : null) ?? [],
    months: chosen(months, 12) ?? [],
  };
}

/** Equal for drafts that choose the same days, whatever order they were picked in. */
export function fixedTimeDaysSignature(draft: FixedTimeDaysDraft): ReadonlyArray<unknown> {
  return [
    draft.dayMode,
    uniqueSorted(draft.weekdays),
    uniqueSorted(draft.monthDays),
    draft.limitMonths,
    uniqueSorted(draft.months),
  ];
}

/** Adds or removes a choice. The last one stays on: clearing it would leave nothing to run on. */
export function toggleChoice(values: ReadonlyArray<number>, value: number): ReadonlyArray<number> {
  if (!values.includes(value)) return [...values, value];
  return values.length > 1 ? values.filter((item) => item !== value) : values;
}

/** Whether saving this schedule needs a server with `scheduledTaskMonthDays`. */
export function requiresMonthDays(schedule: ScheduledTaskUpsertSchedule | null): boolean {
  return (
    schedule?.type === "fixed_time" &&
    Boolean(schedule.monthDays?.length || schedule.months?.length)
  );
}

/** A draft already using them keeps the controls, so switching to an older server can be undone. */
export function offersMonthDays(draft: FixedTimeDaysDraft, supported: boolean): boolean {
  return supported || draft.dayMode === "month" || draft.limitMonths;
}

const monthFormatters = new Map<string, Intl.DateTimeFormat>();

/** Abbreviated month name, 1 = January. */
export function monthShortLabel(month: number, locale: string): string {
  let formatter = monthFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, { month: "short", timeZone: "UTC" });
    monthFormatters.set(locale, formatter);
  }
  return formatter.format(Date.UTC(2024, month - 1, 1));
}

function ordinal(day: number, resolve: M = mSource): string {
  return resolve(
    msg({ context: "a day of the month, as in the 5th" })`${ordinalBranch(
      { day },
      {
        one: part`${{ day }}st`,
        two: part`${{ day }}nd`,
        few: part`${{ day }}rd`,
        other: part`${{ day }}th`,
      },
    )}`,
  );
}

/** Runs of three or more consecutive values read as a range, such as "1st–5th". */
function rangeList(
  values: ReadonlyArray<number>,
  label: (value: number) => string,
  locale: string,
  resolve: M,
): string {
  const runs: Array<{ start: number; end: number }> = [];
  for (const value of values) {
    const run = runs.at(-1);
    if (run && run.end === value - 1) run.end = value;
    else runs.push({ start: value, end: value });
  }
  return formatConjunctionList(
    runs.flatMap(({ start, end }) =>
      end - start >= 2
        ? [`${label(start)}–${label(end)}`]
        : Array.from({ length: end - start + 1 }, (_, offset) => label(start + offset)),
    ),
    locale,
    resolve,
  );
}

/**
 * One sentence for a fixed-time schedule, such as "At 09:00 on the 5th of Jan,
 * Apr, Jul, and Oct". `time` lets a client show the time in its own format.
 */
export function describeFixedTimeSchedule(
  schedule: FixedTimeSchedule,
  time: string = schedule.timeOfDay,
  resolve: M = mSource,
  locale = "en",
): string {
  const weekdays = chosen(schedule.weekdays, 7);
  const monthDays = chosen(schedule.monthDays, 31);
  const chosenMonths = chosen(schedule.months, 12);
  const months =
    chosenMonths &&
    rangeList(chosenMonths, (month) => monthShortLabel(month, locale), locale, resolve);
  if (monthDays) {
    const days = rangeList(monthDays, (day) => ordinal(day, resolve), locale, resolve);
    return months
      ? resolve(msg`At ${{ time }} on the ${{ days }} of ${{ months }}`)
      : resolve(msg`At ${{ time }} on the ${{ days }} of every month`);
  }
  const weekdayKey = weekdays?.join(",");
  if (weekdayKey === "1,2,3,4,5") {
    return months
      ? resolve(msg`At ${{ time }} on weekdays in ${{ months }}`)
      : resolve(msg`At ${{ time }} on weekdays`);
  }
  if (weekdayKey === "0,6") {
    return months
      ? resolve(msg`At ${{ time }} on weekends in ${{ months }}`)
      : resolve(msg`At ${{ time }} on weekends`);
  }
  if (weekdays) {
    const days = formatConjunctionList(
      WEEKDAY_ORDER.filter((day) => weekdays.includes(day)).map((day) =>
        weekdayShortLabel(day, locale),
      ),
      locale,
      resolve,
    );
    return months
      ? resolve(msg`At ${{ time }} on ${{ days }} in ${{ months }}`)
      : resolve(msg`At ${{ time }} on ${{ days }}`);
  }
  return months
    ? resolve(msg`At ${{ time }} every day in ${{ months }}`)
    : resolve(msg`At ${{ time }} every day`);
}

/**
 * Days past a month's end run on its last day. Returns a note saying so when a
 * chosen month is shorter than the latest chosen day, or null.
 */
export function describeMonthEndFallback(
  schedule: FixedTimeSchedule,
  resolve: M = mSource,
): string | null {
  const latest = chosen(schedule.monthDays, 31)?.at(-1);
  if (latest === undefined) return null;
  const months = chosen(schedule.months, 12) ?? MONTHS;
  const shortest = Math.min(...months.map((month) => SHORTEST_MONTH_LENGTH[month - 1] ?? 31));
  return latest > shortest
    ? resolve(
        msg`In months without a ${{ day: ordinal(latest, resolve) }}, it runs on the last day.`,
      )
    : null;
}
