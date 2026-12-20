import { isContextCompactionActivityGroup } from "@t3tools/client-runtime/work-log/thread-feed";

import { isCompactionCommandFeedEntry, type ThreadFeedRow } from "./pending-thread-feed";

/** Gap between consecutive bubbles that starts a new centered timestamp separator. */
export const BOT_TIMESTAMP_GAP_MS = 15 * 60 * 1_000;

/**
 * Strips status-only rows from the bot's clean view feed so the conversation area shows only
 * messages and actionable cards/errors while working state and agents live in the right menu.
 */
export function filterBotCleanFeedEntries(
  entries: ReadonlyArray<ThreadFeedRow>,
): ReadonlyArray<ThreadFeedRow> {
  return entries.filter((entry) => {
    if (entry.type === "thinking" || entry.type === "run-fold" || entry.type === "pending-fold") {
      return false;
    }
    if (entry.type === "message" && isCompactionCommandFeedEntry(entry)) {
      return false;
    }
    if (entry.type === "activity-group" && isContextCompactionActivityGroup(entry)) {
      const status = entry.activities[0]?.projectedItem.item.status;
      return status === "failed";
    }
    return true;
  });
}

export function feedRowBubbleTimestamp(entry: ThreadFeedRow): string | null {
  if (entry.type === "message") {
    return entry.message.role === "assistant"
      ? entry.message.updatedAt || entry.message.createdAt
      : entry.message.createdAt;
  }
  if (entry.type === "sent-message") {
    return entry.createdAt;
  }
  if (
    entry.type === "activity-group" &&
    entry.activities.length > 0 &&
    entry.activities.every(
      ({ projectedItem: { item } }) => item.type === "error" && item.status === "failed",
    )
  ) {
    return entry.activities.at(-1)?.createdAt ?? entry.createdAt;
  }
  return null;
}

function calendarDayKey(timestampMs: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZone,
  }).format(timestampMs);
}

/**
 * Returns the row IDs in the bot's clean view that should show a centered timestamp separator
 * above their bubble: the first bubble, any bubble on a new local day, or any bubble after a gap
 * of at least `gapMs`.
 */
export function computeBotTimestampSeparators(
  entries: ReadonlyArray<ThreadFeedRow>,
  options?: { readonly gapMs?: number; readonly timeZone?: string },
): ReadonlyMap<string, string> {
  const gapMs = options?.gapMs ?? BOT_TIMESTAMP_GAP_MS;
  const timeZone = options?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const separators = new Map<string, string>();
  let previousMs: number | null = null;
  let previousDay: string | null = null;

  for (const entry of entries) {
    const iso = feedRowBubbleTimestamp(entry);
    if (iso === null) continue;
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) continue;
    const day = calendarDayKey(ms, timeZone);
    if (previousMs === null || day !== previousDay || ms - previousMs >= gapMs) {
      separators.set(entry.id, iso);
    }
    previousMs = ms;
    previousDay = day;
  }
  return separators;
}

export type BotTimestampDayKind = "today" | "yesterday" | "older";

function previousCalendarDayKey(dayKey: string): string {
  const [yearText, monthText, dayText] = dayKey.split("-");
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const utcNoon = Date.UTC(year, month - 1, day, 12, 0, 0) - 24 * 60 * 60 * 1_000;
  return new Date(utcNoon).toISOString().slice(0, 10);
}

/** Classifies a timestamp relative to `nowMs` in the viewer's timezone for centered separators. */
export function classifyBotTimestampDay(
  iso: string,
  options?: { readonly nowMs?: number; readonly timeZone?: string },
): BotTimestampDayKind | null {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const nowMs = options?.nowMs ?? Date.now();
  const timeZone = options?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const day = calendarDayKey(ms, timeZone);
  const today = calendarDayKey(nowMs, timeZone);
  if (day === today) return "today";
  if (day === previousCalendarDayKey(today)) return "yesterday";
  return "older";
}
