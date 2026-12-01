// Formatters pin the default zone when built, and Hermes keeps Date's local offset until a cold
// start (react/react-native#59131), so formatting and day checks follow the zone Intl reports.
// Each costs ~15 ms to build on Android, so a formatter is built when a timestamp first needs it.
function lazyFormatter(options: Intl.DateTimeFormatOptions) {
  let formatter: Intl.DateTimeFormat | undefined;
  return () => (formatter ??= new Intl.DateTimeFormat(undefined, options));
}

function buildFormatters(timeZone: string) {
  return {
    timeZone,
    time: lazyFormatter({ hour: "numeric", minute: "2-digit", timeZone }),
    date: lazyFormatter({ month: "numeric", day: "numeric", timeZone }),
    dateWithYear: lazyFormatter({ month: "numeric", day: "numeric", year: "numeric", timeZone }),
    year: lazyFormatter({ year: "numeric", timeZone }),
  };
}

// Reading the zone builds a formatter (tens of µs), so feed rows share one read per second.
const ZONE_RECHECK_MS = 1_000;
let formatters: ReturnType<typeof buildFormatters> | null = null;
let zoneCheckedAt = 0;
function currentFormatters() {
  const now = Date.now();
  if (formatters && Math.abs(now - zoneCheckedAt) < ZONE_RECHECK_MS) return formatters;
  zoneCheckedAt = now;
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (!formatters || formatters.timeZone !== timeZone) formatters = buildFormatters(timeZone);
  return formatters;
}

interface Today {
  readonly formatters: ReturnType<typeof buildFormatters>;
  readonly dateWithYear: string;
  year: string | null;
  minute: number;
}
let today: Today | null = null;
// Zone offsets are whole minutes, so a day never changes within one.
function currentToday(formatters: Today["formatters"], nowMs: number): Today {
  const minute = Math.floor(nowMs / 60_000);
  if (today?.formatters === formatters && today.minute === minute) return today;
  const dateWithYear = formatters.dateWithYear().format(nowMs);
  if (today?.formatters === formatters && today.dateWithYear === dateWithYear) {
    today.minute = minute;
    return today;
  }
  today = { formatters, dateWithYear, year: null, minute };
  return today;
}

// Every format call crosses into native Intl, a row makes up to five, and a feed row renders again
// each time the list recycles it. Its text depends only on its time, the day and the time format.
const formattedByTimeFormatter = new WeakMap<
  Intl.DateTimeFormat,
  { today: Today; byTimestamp: Map<number, string> }
>();

/** Time only for today's messages; older ones lead with the day and month. */
export function formatMessageTimestamp(
  input: string,
  nowMs: number = Date.now(),
  timeFormatter?: Intl.DateTimeFormat,
): string {
  const timestamp = Date.parse(input);
  if (Number.isNaN(timestamp)) return "";
  const f = currentFormatters();
  const day = currentToday(f, nowMs);
  const timeFormat = timeFormatter ?? f.time();
  let formatted = formattedByTimeFormatter.get(timeFormat);
  if (formatted?.today !== day || formatted.byTimestamp.size > 2000) {
    formatted = { today: day, byTimestamp: new Map() };
    formattedByTimeFormatter.set(timeFormat, formatted);
  }
  let text = formatted.byTimestamp.get(timestamp);
  if (text === undefined) {
    const time = timeFormat.format(timestamp);
    const dateWithYear = f.dateWithYear().format(timestamp);
    if (dateWithYear === day.dateWithYear) text = time;
    else {
      day.year ??= f.year().format(nowMs);
      const sameYear = f.year().format(timestamp) === day.year;
      text = `${sameYear ? f.date().format(timestamp) : dateWithYear} ${time}`;
    }
    formatted.byTimestamp.set(timestamp, text);
  }
  return text;
}

/** `is24Hour` overrides the locale's hour cycle with the system clock preference when known. */
export function createMessageTimeFormatter(is24Hour: boolean | undefined, locale?: string) {
  let cached: { timeZone: string; formatter: Intl.DateTimeFormat } | null = null;
  return (input: string, nowMs?: number): string => {
    const { timeZone } = currentFormatters();
    if (cached?.timeZone !== timeZone) {
      cached = {
        timeZone,
        formatter: new Intl.DateTimeFormat(locale, {
          hour: "numeric",
          minute: "2-digit",
          timeZone,
          ...(is24Hour === undefined ? {} : { hourCycle: is24Hour ? "h23" : "h12" }),
        }),
      };
    }
    return formatMessageTimestamp(input, nowMs, cached.formatter);
  };
}
