import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  isJarvisThread,
  jarvisDayOf,
  type EnvironmentId,
  type PluginThreadCards,
  type ThreadId,
} from "@t3tools/contracts";

type JarvisTagged = { readonly tags?: ReadonlyArray<string> | null | undefined };

/** The UTC midnight of a YYYY-MM-DD day, or null when the day is not on the calendar. */
function calendarDayMs(day: string): number | null {
  const [year, month, date] = day.split("-").map(Number);
  if (year === undefined || month === undefined || date === undefined) return null;
  const ms = Date.UTC(year, month - 1, date);
  return new Date(ms).toISOString().slice(0, 10) === day ? ms : null;
}

/** A thread's Jarvis day, or null when its tag is missing or names no calendar day. */
export function jarvisRowDay(source: JarvisTagged): string | null {
  if (!isJarvisThread(source)) return null;
  const day = jarvisDayOf(source);
  return day !== null && calendarDayMs(day) !== null ? day : null;
}

/**
 * "Mon Nov 30" in en. Formatted in UTC because the day is a calendar date, not an instant;
 * the comma Intl puts after the weekday is dropped so the label reads as one phrase.
 */
export function formatJarvisDay(day: string, locale: string): string | null {
  const ms = calendarDayMs(day);
  if (ms === null) return null;
  return new Intl.DateTimeFormat(locale, {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  })
    .formatToParts(ms)
    .map((part) => (part.type === "literal" ? part.value.replaceAll(",", "") : part.value))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

/** Jarvis cards still waiting on the owner: proposals that still offer Confirm and Cancel. */
export function jarvisWaitingCount(cards: PluginThreadCards | null): number {
  if (cards === null) return 0;
  return cards.cards.filter((card) => card.kind === "jarvis.proposal" && card.actions.length > 0)
    .length;
}

/**
 * Unpinned Jarvis threads older than their environment's newest Jarvis day, which the sidebar
 * lists on the Settled shelf without the server settling them. A thread the owner un-settled
 * stays where they put it.
 */
export function earlierJarvisThreadKeys(
  threads: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly id: ThreadId;
    readonly pinnedAt: string | null;
    readonly settledOverride: "settled" | "active" | null;
    readonly source: JarvisTagged;
  }>,
): ReadonlySet<string> {
  const newestDayByEnvironment = new Map<EnvironmentId, string>();
  const dated: Array<{ readonly thread: (typeof threads)[number]; readonly day: string }> = [];
  for (const thread of threads) {
    const day = jarvisRowDay(thread.source);
    if (day === null) continue;
    dated.push({ thread, day });
    const newest = newestDayByEnvironment.get(thread.environmentId);
    if (newest === undefined || day > newest) newestDayByEnvironment.set(thread.environmentId, day);
  }
  const keys = new Set<string>();
  for (const { thread, day } of dated) {
    if (thread.pinnedAt != null || thread.settledOverride === "active") continue;
    if (day >= newestDayByEnvironment.get(thread.environmentId)!) continue;
    keys.add(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)));
  }
  return keys;
}
