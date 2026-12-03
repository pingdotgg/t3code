// @effect-diagnostics globalDate:off - Pure calendar helpers for view text, outside an Effect runtime.
import { kinWhenParts } from "@t3tools/contracts";

import { kinCount } from "./kinCount.ts";

export const KIN_DAY_MS = 86_400_000;

/** A calendar day as UTC midnight, so day arithmetic never meets a clock change. */
export const kinCivilDate = (year: number, month: number, day: number) =>
  new Date(Date.UTC(year, month - 1, day));

/** The calendar day `date` falls on in `zone`, else on this device. */
export function kinCivilDay(date: Date, zone: string | null = null): Date {
  const local = kinCivilDate(date.getFullYear(), date.getMonth() + 1, date.getDate());
  if (zone === null) return local;
  try {
    const part = kinWhenParts(date, zone);
    return kinCivilDate(part.year, part.month, part.day);
  } catch {
    return local;
  }
}

/** Whole days from one calendar day to another, each as the ms of its UTC midnight. */
export const kinCivilDaysBetween = (from: number, to: number) =>
  Math.round((to - from) / KIN_DAY_MS);

/** Calendar days from `from` to `to` in `zone`, else on this device: 11 pm to 8 am is one day. */
export const kinDaysBetween = (from: Date, to: Date, zone: string | null = null) =>
  kinCivilDaysBetween(kinCivilDay(from, zone).getTime(), kinCivilDay(to, zone).getTime());

/** "today", "yesterday", "3 days ago". */
export const kinDaysAgo = (days: number) =>
  days <= 0 ? "today" : days === 1 ? "yesterday" : `${kinCount(days, "day")} ago`;
