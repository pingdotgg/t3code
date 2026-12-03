import { type ForkBotQueueEntry, forkBotItemDueMs } from "@t3tools/contracts";

const DUE_SOON_MS = 48 * 60 * 60 * 1_000;
const BARE_DATE = /^\d{4}-\d{2}-\d{2}$/;

const dueMs = (entry: ForkBotQueueEntry) =>
  entry.item.due === undefined ? Number.POSITIVE_INFINITY : forkBotItemDueMs(entry.item.due);

/** Decisions first, then acts; each by due date, undated last. */
export function sortForkBotQueue(
  entries: ReadonlyArray<ForkBotQueueEntry>,
): ReadonlyArray<ForkBotQueueEntry> {
  return entries.toSorted(
    (left, right) =>
      Number(left.item.kind === "do") - Number(right.item.kind === "do") ||
      dueMs(left) - dueMs(right),
  );
}

export type ForkBotQueueDueState = "overdue" | "soon" | "later";

export function forkBotQueueDueState(due: string, nowMs: number): ForkBotQueueDueState {
  const ms = forkBotItemDueMs(due);
  if (ms < nowMs) return "overdue";
  return ms - nowMs <= DUE_SOON_MS ? "soon" : "later";
}

/** A bare date is the day the bot named, wherever the reader is; a date-time is shown local. */
export function formatForkBotQueueDue(due: string, locale: string): string {
  const date = new Date(Date.parse(due));
  return BARE_DATE.test(due)
    ? date.toLocaleDateString(locale, { month: "short", day: "numeric", timeZone: "UTC" })
    : date.toLocaleString(locale, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
}
