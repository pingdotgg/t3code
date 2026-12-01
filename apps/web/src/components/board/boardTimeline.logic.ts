import type { BoardCard } from "@t3tools/contracts";

import { dayKey } from "./board.logic";

/** Calendar days as YYYY-MM-DD, counted in UTC so no time zone shifts a day. */
const toUtc = (day: string) => Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10));
const DAY_MS = 86_400_000;

export function addDays(day: string, days: number): string {
  return new Date(toUtc(day) + days * DAY_MS).toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((toUtc(to) - toUtc(from)) / DAY_MS);
}

/** The Monday on or before the day. */
export function weekStart(day: string): string {
  const weekday = new Date(toUtc(day)).getUTCDay();
  return addDays(day, -((weekday + 6) % 7));
}

export type TimelineScale = "week" | "month";

export const TIMELINE_SCALES: Record<
  TimelineScale,
  { readonly days: number; readonly dayWidth: number; readonly lead: number }
> = {
  // Six weeks of days wide enough to grab, starting the week before this one.
  week: { days: 42, dayWidth: 28, lead: 7 },
  // About half a year, starting a month back.
  month: { days: 182, dayWidth: 6, lead: 28 },
};

/** The days the timeline shows: from a Monday before today, moved by whole windows. */
export function timelineWindow(
  scale: TimelineScale,
  today: string,
  offset: number,
): { readonly start: string; readonly days: number } {
  const { days, lead } = TIMELINE_SCALES[scale];
  return { start: addDays(weekStart(addDays(today, -lead)), offset * days), days };
}

/** The planned span: start date to due date. One without the other is a single day. */
export function planSpan(
  card: Pick<BoardCard, "startDate" | "dueDate">,
): { readonly start: string; readonly end: string } | null {
  const { startDate, dueDate } = card;
  if (startDate === null && dueDate === null) return null;
  const start = startDate ?? dueDate ?? "";
  const end = dueDate ?? startDate ?? "";
  return start <= end ? { start, end } : { start: end, end: start };
}

/** What really happened: from when work began to when it was done, or to today. */
export function actualSpan(
  card: Pick<BoardCard, "startedAt" | "completedAt" | "column">,
  today: string,
): { readonly start: string; readonly end: string } | null {
  if (card.startedAt === null) return null;
  const start = dayKey(new Date(card.startedAt));
  const end =
    card.column === "done" && card.completedAt !== null
      ? dayKey(new Date(card.completedAt))
      : today;
  return start <= end ? { start, end } : { start: end, end: start };
}

/**
 * A span placed on the window, clipped to it: the first day's column and how many columns it
 * covers. Null when it falls outside.
 */
export function placeSpan(
  span: { readonly start: string; readonly end: string },
  window: { readonly start: string; readonly days: number },
): {
  readonly from: number;
  readonly length: number;
  readonly clippedStart: boolean;
  readonly clippedEnd: boolean;
} | null {
  const from = daysBetween(window.start, span.start);
  const to = daysBetween(window.start, span.end);
  if (to < 0 || from >= window.days) return null;
  const clippedFrom = Math.max(0, from);
  const clippedTo = Math.min(window.days - 1, to);
  return {
    from: clippedFrom,
    length: clippedTo - clippedFrom + 1,
    clippedStart: from < 0,
    clippedEnd: to > window.days - 1,
  };
}

/** The dates a drag leaves: moving shifts both ends, an edge moves only itself. */
export function draggedSpan(
  span: { readonly start: string; readonly end: string },
  mode: "move" | "start" | "end",
  days: number,
): { readonly start: string; readonly end: string } {
  if (mode === "move") return { start: addDays(span.start, days), end: addDays(span.end, days) };
  if (mode === "start") {
    const start = addDays(span.start, days);
    return start <= span.end ? { start, end: span.end } : { start: span.end, end: span.end };
  }
  const end = addDays(span.end, days);
  return end >= span.start ? { start: span.start, end } : { start: span.start, end: span.start };
}

/**
 * The dates a drag writes. Moving keeps the dates the card has, so one with only a due date keeps
 * only a due date; pulling an edge sets both, since that draws a span.
 */
export function draggedDates(
  card: Pick<BoardCard, "startDate" | "dueDate">,
  mode: "move" | "start" | "end",
  days: number,
): { readonly startDate?: string; readonly dueDate?: string } | null {
  const span = planSpan(card);
  if (span === null) return null;
  const next = draggedSpan(span, mode, days);
  if (mode !== "move") return { startDate: next.start, dueDate: next.end };
  return {
    ...(card.startDate === null ? {} : { startDate: next.start }),
    ...(card.dueDate === null ? {} : { dueDate: next.end }),
  };
}

/** Whether a task's plan starts before its requirement's start or ends after its due date. */
export function outsidePlan(
  task: Pick<BoardCard, "startDate" | "dueDate">,
  requirement: Pick<BoardCard, "startDate" | "dueDate">,
): boolean {
  const span = planSpan(task);
  if (span === null) return false;
  return (
    (requirement.startDate !== null && span.start < requirement.startDate) ||
    (requirement.dueDate !== null && span.end > requirement.dueDate)
  );
}
