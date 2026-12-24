// oxlint-disable effecttsgo/global-date -- Labels show wall-clock times through Intl.
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { msg } from "gt-i18n";

export const TIMESTAMP_FORMAT_LABELS: Readonly<Record<TimestampFormat, string>> = {
  locale: msg("System default"),
  "12-hour": msg("12-hour"),
  "24-hour": msg("24-hour"),
};

let clockFormat: TimestampFormat = "locale";

/** Applies the client's Time format setting to every label `clockOptions` formats. */
export function setClockFormat(format: TimestampFormat): void {
  clockFormat = format;
}

export function getClockFormat(): TimestampFormat {
  return clockFormat;
}

/** The hour cycle to add to a time's Intl options; empty when the device's own clock decides. */
export function clockOptions(
  format: TimestampFormat = clockFormat,
): Pick<Intl.DateTimeFormatOptions, "hourCycle"> {
  return format === "locale" ? {} : { hourCycle: format === "24-hour" ? "h23" : "h12" };
}

// toLocaleString builds a new ICU formatter per call, which is slow on Hermes.
const dateTimeFormatters = new Map<string, Intl.DateTimeFormat>();

function formatWithClock(iso: string, year: "numeric" | undefined): string {
  const key = `${clockFormat}:${year ?? ""}`;
  let formatter = dateTimeFormatters.get(key);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat(undefined, {
      ...(year === undefined ? {} : { year }),
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      ...clockOptions(),
    });
    dateTimeFormatters.set(key, formatter);
  }
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? "" : formatter.format(at);
}

/** "Dec 24, 2026, 3:00 PM" */
export const formatDateAndTime = (iso: string): string => formatWithClock(iso, "numeric");

/** "Dec 24, 3:00 PM" */
export const formatShortDateAndTime = (iso: string): string => formatWithClock(iso, undefined);
