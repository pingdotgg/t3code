// @effect-diagnostics globalDate:off -- Message times are formatted from wall-clock "now" in the viewer's zone via Intl.
// Formatters pin the default zone when built, and Hermes keeps Date's local offset until a cold
// start (react/react-native#59131), so formatting and day checks follow the zone Intl reports.
// Each costs ~15 ms to build on Android, so a formatter is built when a timestamp first needs it.
function lazyFormatter(locale: string | undefined, options: Intl.DateTimeFormatOptions) {
  let formatter: Intl.DateTimeFormat | undefined;
  return () => (formatter ??= new Intl.DateTimeFormat(locale, options));
}

function buildFormatters(timeZone: string, locale?: string, is24Hour?: boolean) {
  return {
    timeZone,
    time: lazyFormatter(locale, {
      hour: "numeric",
      minute: "2-digit",
      timeZone,
      ...(is24Hour === undefined ? {} : { hourCycle: is24Hour ? "h23" : "h12" }),
    }),
    date: lazyFormatter(locale, { month: "numeric", day: "numeric", timeZone }),
    dateWithYear: lazyFormatter(locale, {
      month: "numeric",
      day: "numeric",
      year: "numeric",
      timeZone,
    }),
    year: lazyFormatter(locale, { year: "numeric", timeZone }),
  };
}

type Formatters = ReturnType<typeof buildFormatters>;

// Reading the zone builds a formatter (tens of µs), so feed rows share one read per second.
const ZONE_RECHECK_MS = 1_000;
let formatters: Formatters | null = null;
let zoneCheckedAt = 0;
function currentFormatters() {
  const now = Date.now();
  if (formatters && Math.abs(now - zoneCheckedAt) < ZONE_RECHECK_MS) return formatters;
  zoneCheckedAt = now;
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (!formatters || formatters.timeZone !== timeZone) formatters = buildFormatters(timeZone);
  return formatters;
}

interface FormattedDay {
  readonly today: string;
  minute: number;
  thisYear: string | null;
  readonly byTimestamp: Map<number, string>;
}

// Every format call crosses into native Intl, a row makes up to five, and a feed row renders again
// each time the list recycles it. Its text depends only on its time, the day and the formatters.
const formattedDays = new WeakMap<Formatters, FormattedDay>();

function formattedDay(f: Formatters, nowMs: number): FormattedDay {
  // Zone offsets are whole minutes, so a day never changes within one.
  const minute = Math.floor(nowMs / 60_000);
  const previous = formattedDays.get(f);
  if (previous?.minute === minute) return previous;
  const today = f.dateWithYear().format(nowMs);
  if (previous?.today === today && previous.byTimestamp.size <= 2_000) {
    previous.minute = minute;
    return previous;
  }
  const day: FormattedDay = { today, minute, thisYear: null, byTimestamp: new Map() };
  formattedDays.set(f, day);
  return day;
}

/** Time only for today's messages; older ones lead with the day and month. */
export function formatMessageTimestamp(
  input: string,
  nowMs: number = Date.now(),
  f: Formatters = currentFormatters(),
): string {
  const timestamp = Date.parse(input);
  if (Number.isNaN(timestamp)) return "";
  const day = formattedDay(f, nowMs);
  const cached = day.byTimestamp.get(timestamp);
  if (cached !== undefined) return cached;
  const time = f.time().format(timestamp);
  const dateWithYear = f.dateWithYear().format(timestamp);
  let text = time;
  if (dateWithYear !== day.today) {
    day.thisYear ??= f.year().format(nowMs);
    const sameYear = f.year().format(timestamp) === day.thisYear;
    text = `${sameYear ? f.date().format(timestamp) : dateWithYear} ${time}`;
  }
  day.byTimestamp.set(timestamp, text);
  return text;
}

/** `is24Hour` overrides the locale's hour cycle with the system clock preference when known. */
export function createMessageTimeFormatter(is24Hour: boolean | undefined, locale?: string) {
  let cached: Formatters | null = null;
  return (input: string, nowMs?: number): string => {
    const { timeZone } = currentFormatters();
    if (cached?.timeZone !== timeZone) cached = buildFormatters(timeZone, locale, is24Hour);
    return formatMessageTimestamp(input, nowMs, cached);
  };
}
