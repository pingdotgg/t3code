// oxlint-disable effecttsgo/global-date -- Local calendar arithmetic clients call from a send handler, outside an Effect runtime.
/** The times people type after `/remind` and `/dnd`, in their own time zone. English only. */

const MINUTE = 60_000;
const UNITS: Readonly<Record<string, number>> = {
  m: MINUTE,
  min: MINUTE,
  minute: MINUTE,
  h: 60 * MINUTE,
  hr: 60 * MINUTE,
  hour: 60 * MINUTE,
};
const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const MORNING = { hours: 9, minutes: 0 };

type Clock = { readonly hours: number; readonly minutes: number };

/** "30m", "2 hours", "1h 30m", "an hour", "3 days": the moment that long from now. */
function afterDuration(text: string, now: Date): number | null {
  const parts = text
    .replace(/\bhalf an hour\b/, "30m")
    .replace(/\b(?:an?|one)\s+(?=[a-z])/g, "1 ")
    .replace(/\s+and\s+/g, " ");
  if (!/^(?:\d{1,4}\s*[a-z]+\s*)+$/.test(parts)) return null;
  const at = new Date(now);
  let total = 0;
  for (const [, amount, word] of parts.matchAll(/(\d{1,4})\s*([a-z]+)/g)) {
    const unit = word!.length > 1 ? word!.replace(/s$/, "") : word!;
    const days = unit === "d" || unit === "day" ? 1 : unit === "w" || unit === "week" ? 7 : 0;
    // Whole days keep the time of day when the clocks change.
    if (days > 0) at.setDate(at.getDate() + days * Number(amount));
    else if (UNITS[unit] !== undefined) total += UNITS[unit] * Number(amount);
    else return null;
  }
  const end = at.getTime() + total;
  return end > now.getTime() ? end : null;
}

/** "3pm", "15:30", "noon". `loose` also takes a bare "3", after an "at". */
function clockOf(text: string, loose: boolean): (Clock & { readonly vague?: true }) | null {
  if (text === "noon") return { hours: 12, minutes: 0 };
  if (text === "midnight") return { hours: 0, minutes: 0 };
  const match = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/.exec(text);
  if (!match) return null;
  const [, hour, minute, half] = match;
  const hours = Number(hour);
  const minutes = Number(minute ?? 0);
  if (minutes > 59) return null;
  if (half !== undefined)
    return hours < 1 || hours > 12
      ? null
      : { hours: (hours % 12) + (half === "pm" ? 12 : 0), minutes };
  if (hours > 23 || (minute === undefined && !loose)) return null;
  // "at 3" could be either half of the day; "15:30" and "09:00" couldn't.
  const vague = hours > 0 && hours <= 12 && (minute === undefined || hour!.length === 1);
  return { hours, minutes, ...(vague ? { vague: true as const } : {}) };
}

const at = (day: Date, clock: Clock) => {
  const date = new Date(day);
  date.setHours(clock.hours, clock.minutes, 0, 0);
  return date;
};

/** On a named day, a vague hour is the one people are awake for: "tomorrow at 3" is 3 PM. */
const awake = (clock: Clock & { readonly vague?: true }): Clock =>
  clock.vague && clock.hours < 8 ? { ...clock, hours: clock.hours + 12 } : clock;

function dayOf(text: string, now: Date): Date | null {
  const day = new Date(now);
  const word = text.replace(/^on\s+/, "");
  if (word === "today" || word === "tonight") return day;
  if (word === "tomorrow") {
    day.setDate(day.getDate() + 1);
    return day;
  }
  const name = word === "next week" ? "monday" : word.replace(/^(?:next|this)\s+/, "");
  const index =
    name.length < 3 ? -1 : DAYS.findIndex((full) => full === name || full.slice(0, 3) === name);
  if (index === -1) return null;
  day.setDate(day.getDate() + ((index - day.getDay() + 7) % 7 || 7));
  return day;
}

/**
 * The moment a phrase means: "in 20 minutes", "2h", "at 3pm", "tomorrow", "friday at 10:30",
 * "9am tomorrow", "next week". Null when it isn't a time, or has passed.
 */
export function parsePingTime(phrase: string, now: Date): number | null {
  const text = phrase
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[.!]+$/, "");
  if (text === "") return null;
  const later = afterDuration(text.replace(/^in /, ""), now);
  if (later !== null) return later;

  const alone = clockOf(text.replace(/^at /, ""), text.startsWith("at "));
  if (alone !== null) {
    let date = at(now, alone);
    // The next time a clock shows it: "at 3" said at noon is 3 PM.
    if (date <= now && alone.vague && alone.hours < 12)
      date = at(now, { ...alone, hours: alone.hours + 12 });
    if (date <= now) {
      date = new Date(now);
      date.setDate(date.getDate() + 1);
      date = at(date, alone);
    }
    return date.getTime();
  }

  const candidates: Array<readonly [string, string | undefined]> = [[text, undefined]];
  for (const { index } of text.matchAll(/ /g)) {
    const [before, after] = [text.slice(0, index), text.slice(index + 1)];
    candidates.push([before, after], [after, before]);
  }
  for (const [dayText, timeText] of candidates) {
    const day = dayOf(dayText, now);
    if (day === null) continue;
    const clock =
      timeText === undefined
        ? dayText === "tonight"
          ? { hours: 20, minutes: 0 }
          : MORNING
        : clockOf(timeText.replace(/^at /, ""), true);
    if (clock === null) continue;
    const date = at(day, awake(clock));
    if (date > now) return date.getTime();
  }
  return null;
}

/** Splits "call Ann tomorrow at 9am" (or "in 5 minutes to call Ann") into what and when. */
export function parsePingReminder(
  text: string,
  now: Date,
): { readonly what: string; readonly at: number } | null {
  const words = text.trim().split(/\s+/);
  const clean = (part: ReadonlyArray<string>) => part.join(" ").replace(/^to\s+/i, "");
  for (let index = 1; index < words.length; index += 1) {
    const time = parsePingTime(words.slice(index).join(" "), now);
    const what = clean(words.slice(0, index));
    if (time !== null && what !== "") return { what, at: time };
  }
  for (let index = words.length - 1; index > 0; index -= 1) {
    const time = parsePingTime(words.slice(0, index).join(" "), now);
    const what = clean(words.slice(index));
    if (time !== null && what !== "") return { what, at: time };
  }
  return null;
}
