// oxlint-disable effecttsgo/global-date -- Period windows use native calendar arithmetic alongside the viewer-zone windows in usageFormat.
import { UsageDay, type UsageSummaryInput } from "@t3tools/contracts";
import { makeWindow } from "./usageFormat.ts";

const DAY = 86_400_000;
function validUsageDay(text: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const time = Date.parse(text + "T00:00:00Z");
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === text;
}
function moveUsageDay(day: string, delta: number) {
  const time = Date.parse(day + "T00:00:00Z") + delta * DAY;
  if (!Number.isFinite(time) || time < Date.parse("0001-01-01") || time > Date.parse("9999-12-31"))
    return "";
  return new Date(time).toISOString().slice(0, 10);
}
export function usagePeriod(preset: "7" | "30" | "90" | "year", now = new Date()) {
  if (preset !== "year") return makeWindow(Number(preset), now);
  const window = makeWindow(1, now);
  const after = new Date(moveUsageDay(window.untilDay, 1) + "T00:00:00Z");
  after.setUTCFullYear(after.getUTCFullYear() - 1);
  return { ...window, sinceDay: UsageDay.make(after.toISOString().slice(0, 10)) };
}

export type UsagePeriodSelection = number | "year" | "all" | "custom";

// The archive's first capture also reads from here.
const USAGE_EPOCH_DAY = UsageDay.make("1970-01-01");

export function usagePresetWindow(
  preset: Exclude<UsagePeriodSelection, "custom">,
  now = new Date(),
) {
  if (preset === "all") return { ...makeWindow(1, now), sinceDay: USAGE_EPOCH_DAY };
  return preset === "year"
    ? usagePeriod(preset, now)
    : makeWindow(preset, now, preset === 1 ? "hour" : "day");
}

/** Shows a window read from the epoch from the earliest of `firstDays` instead. */
export function usageShownWindow<W extends UsageSummaryInput>(
  window: W,
  ...firstDays: readonly (string | undefined)[]
): W {
  if (window.sinceDay !== USAGE_EPOCH_DAY) return window;
  const first = firstDays
    .filter((day): day is string => day !== undefined && day > USAGE_EPOCH_DAY)
    .sort()[0];
  return {
    ...window,
    sinceDay:
      first !== undefined && first < window.untilDay ? UsageDay.make(first) : window.untilDay,
  };
}

export function usageDateRange(
  from: string | undefined,
  until: string | undefined,
  now = new Date(),
) {
  const today = makeWindow(1, now);
  if (
    !from ||
    !until ||
    !validUsageDay(from) ||
    !validUsageDay(until) ||
    from > until ||
    until > today.untilDay
  ) {
    return null;
  }
  return { ...today, sinceDay: UsageDay.make(from), untilDay: UsageDay.make(until) };
}

export function usageCalendarDay(date: Date) {
  return [
    String(date.getFullYear()).padStart(4, "0"),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}
