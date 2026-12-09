import type { IssueHistory, IssueHistoryField } from "@t3tools/contracts";

/**
 * Shared replay over a work item's history: what a field held at a moment, and calendar-day
 * arithmetic for sprints. Days are local calendar days; a sprint date is read as its
 * `YYYY-MM-DD`, since Azure DevOps writes sprint dates as midnight UTC of the intended day.
 */

export const DAY_MS = 86_400_000;

/** Local midnight of a sprint date's calendar day, or null when it is unreadable. */
export function calendarDay(date: string | undefined): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(date ?? "");
  if (match === null) return null;
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getTime();
}

/** Local midnight of the day a moment falls on. */
export function startOfDay(at: number): number {
  const date = new Date(at);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** The next local midnight after a day start, which is not always 24 hours later. */
export function nextDay(dayStart: number): number {
  const date = new Date(dayStart);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
}

/** The last millisecond of the day a day start opens. */
export function endOfDay(dayStart: number): number {
  return nextDay(dayStart) - 1;
}

/** Each day start from `first` through `last`, both local midnights. */
export function daysBetween(first: number, last: number): ReadonlyArray<number> {
  const days: number[] = [];
  for (let day = first; day <= last && days.length < 400; day = nextDay(day)) days.push(day);
  return days;
}

/** Monday to Friday; team days off are not read. */
export function isWorkingDay(dayStart: number): boolean {
  const weekday = new Date(dayStart).getDay();
  return weekday !== 0 && weekday !== 6;
}

/** Working days from `first` through `last`, both counted. */
export function workingDaysBetween(first: number, last: number): number {
  return daysBetween(first, last).filter(isWorkingDay).length;
}

const timeOf = (at: string) => {
  const parsed = Date.parse(at);
  return Number.isNaN(parsed) ? null : parsed;
};

/**
 * What a field held at `at`: the last change at or before it, else the value the first later
 * change replaced, else the item's current value. `undefined` history means none was read.
 */
export function valueAt(
  history: IssueHistory | undefined,
  field: IssueHistoryField,
  at: number,
  current: string | null,
): string | null {
  if (history === undefined) return current;
  let before: { readonly value: string | null } | null = null;
  let after: { readonly value: string | null } | null = null;
  for (const transition of history.transitions) {
    if (transition.field !== field) continue;
    const time = timeOf(transition.at);
    if (time === null) continue;
    if (time <= at) before = { value: transition.to };
    else if (after === null) after = { value: transition.from };
  }
  if (before !== null) return before.value;
  return after === null ? current : after.value;
}

/** When a field last took the value it holds at `at`; null when it never changed in the history. */
export function enteredAt(
  history: IssueHistory | undefined,
  field: IssueHistoryField,
  at: number,
): number | null {
  let entered: number | null = null;
  for (const transition of history?.transitions ?? []) {
    if (transition.field !== field) continue;
    const time = timeOf(transition.at);
    if (time !== null && time <= at) entered = time;
  }
  return entered;
}

/** Story points where the item has them, else effort; null when it has neither. */
export function sizeOf(history: IssueHistory | undefined): number | null {
  return history?.storyPoints ?? history?.effort ?? null;
}

export const samePath = (left: string | null | undefined, right: string | null | undefined) =>
  left != null && right != null && left.trim().toLowerCase() === right.trim().toLowerCase();
