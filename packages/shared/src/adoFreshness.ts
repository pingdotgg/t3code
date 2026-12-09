// @effect-diagnostics globalDate:off -- Working hours are the local weekday and hour of a wall-clock instant.
/**
 * How long a tracker read (Azure DevOps above all, where each `az` call costs seconds) stays
 * good enough to show without asking again. One policy for every view and for the server's own
 * caches: cached answers always show at once, and only an answer older than its window is read
 * again on open, focus or the working-hours poll. A manual refresh always reads.
 */

/** Days the team works, as `Date.getDay()` numbers them (Sunday is 0). */
export const ADO_WORKING_DAYS: ReadonlySet<number> = new Set([1, 2, 3, 4, 5]);
/** The first local hour of the working day, inclusive. */
export const ADO_WORKING_HOURS_START = 9;
/** The local hour the working day ends at, exclusive: 19:00 is already after hours. */
export const ADO_WORKING_HOURS_END = 19;

/** Work items, lists and sub-tasks during working hours, when the board moves. */
export const ADO_LIVE_WINDOW_WORKING_MS = 60_000;
/** Work items, lists and sub-tasks outside working hours. */
export const ADO_LIVE_WINDOW_OFF_HOURS_MS = 60 * 60_000;
/** Teams, sprints, board columns and process states: edited rarely, at any hour. */
export const ADO_SLOW_WINDOW_MS = 6 * 60 * 60_000;
/** A visible, focused view re-reads at most this often, during working hours only. */
export const ADO_POLL_INTERVAL_MS = 5 * 60_000;

/** `live` for what people change all day; `slow` for configuration that rarely moves. */
export type AdoFreshnessKind = "live" | "slow";

/** `manual` is the refresh button: it bypasses every window. */
export type AdoReadTrigger = "auto" | "manual";

export function isAdoWorkingHours(now: number | Date): boolean {
  const date = typeof now === "number" ? new Date(now) : now;
  const hour = date.getHours();
  return (
    ADO_WORKING_DAYS.has(date.getDay()) &&
    hour >= ADO_WORKING_HOURS_START &&
    hour < ADO_WORKING_HOURS_END
  );
}

/** How long an answer read at `now` stays fresh. */
export function adoFreshnessWindowMs(kind: AdoFreshnessKind, now: number | Date): number {
  if (kind === "slow") return ADO_SLOW_WINDOW_MS;
  return isAdoWorkingHours(now) ? ADO_LIVE_WINDOW_WORKING_MS : ADO_LIVE_WINDOW_OFF_HOURS_MS;
}

/** Whether an answer read at `fetchedAt` should be read again; nothing read yet always is. */
export function isStale(
  fetchedAt: number | null | undefined,
  now: number,
  kind: AdoFreshnessKind,
  trigger: AdoReadTrigger = "auto",
): boolean {
  if (trigger === "manual" || fetchedAt === null || fetchedAt === undefined) return true;
  return now - fetchedAt >= adoFreshnessWindowMs(kind, now);
}

/** Whether the background poll may run: working hours, and a view someone is looking at. */
export function shouldAdoPoll(
  now: number | Date,
  view: { readonly focused: boolean; readonly visible: boolean },
): boolean {
  return view.focused && view.visible && isAdoWorkingHours(now);
}
