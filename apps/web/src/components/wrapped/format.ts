import type { WrappedUnit } from "@t3tools/contracts";
import { useLocale } from "gt-react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { resolveHour12 } from "../../timestampFormat";

/** Numbers and dates in the viewer's language. Days are calendar days, so they format in UTC. */
export function useWrappedFormat() {
  const locale = useLocale();
  const hour12 = usePrimarySettings((settings) => resolveHour12(settings.timestampFormat));
  const number = (value: number, options?: Intl.NumberFormatOptions) =>
    new Intl.NumberFormat(locale, options).format(value);
  const date = (day: string, options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" }).format(new Date(day));
  const duration = (minutes: number, unitDisplay: "long" | "short") => {
    const inHours = minutes >= 90;
    return number(inHours ? minutes / 60 : minutes, {
      style: "unit",
      unit: inHours ? "hour" : "minute",
      unitDisplay,
      maximumFractionDigits: inHours || minutes < 10 ? 1 : 0,
    });
  };
  return {
    locale,
    count: (value: number) => number(value, { maximumFractionDigits: 0 }),
    minutes: (value: number) => number(value, { maximumFractionDigits: value < 10 ? 1 : 0 }),
    percent: (share: number) => number(share, { style: "percent", maximumFractionDigits: 0 }),
    topPercent: (percent: number) =>
      number(Math.max(0.1, percent) / 100, {
        style: "percent",
        maximumFractionDigits: percent < 0.95 ? 1 : 0,
      }),
    duration,
    day: (day: string) => date(day, { month: "long", day: "numeric" }),
    weekdayAndDay: (day: string) => date(day, { weekday: "long", month: "long", day: "numeric" }),
    /** A bar's period: "October" for a month, "November 30" for a week or a day. */
    period: (start: string, unit: WrappedUnit, month: "long" | "short" = "long") =>
      date(start, unit === "month" ? { month } : { month, day: "numeric" }),
    /** "4 PM", "4 Uhr" or "16:00", with a space that keeps it on one line. */
    clock: (hour: number) => {
      const text = new Intl.DateTimeFormat(locale, {
        hour: "numeric",
        hour12,
        timeZone: "UTC",
      }).format(Date.UTC(2026, 0, 1, hour));
      // Many languages have only the bare number, which does not read as a time.
      return /^\d+$/.test(text)
        ? `${text}:00`
        : text.replace(/^0(?=\d)/, "").replace(/\s/g, "\u00a0");
    },
  };
}

export type WrappedFormat = ReturnType<typeof useWrappedFormat>;
