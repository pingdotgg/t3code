// oxlint-disable effecttsgo/global-date -- Message times are formatted from wall-clock "now" in the viewer's zone via Intl.
// Formatters pin the default zone when built, and Hermes keeps Date's local offset until a cold
// start (react/react-native#59131), so formatting and day checks follow the zone Intl reports.
function buildFormatters(
  timeZone: string,
  locale?: string,
  is24Hour?: boolean,
  datePattern?: string,
) {
  return {
    timeZone,
    time: new Intl.DateTimeFormat(locale, {
      hour: "numeric",
      minute: "2-digit",
      timeZone,
      ...(is24Hour === undefined ? {} : { hourCycle: is24Hour ? "h23" : "h12" }),
    }),
    ...(numericPatternFormatters(timeZone, datePattern) ?? {
      date: new Intl.DateTimeFormat(locale, { month: "numeric", day: "numeric", timeZone }),
      dateWithYear: new Intl.DateTimeFormat(locale, {
        month: "numeric",
        day: "numeric",
        year: "numeric",
        timeZone,
      }),
    }),
    year: new Intl.DateTimeFormat(locale, { year: "numeric", timeZone }),
  };
}

/** Dates in a numeric Unicode pattern such as `d.M.y`; undefined for one with names or an era. */
function numericPatternFormatters(timeZone: string, datePattern: string | undefined) {
  const pattern = datePattern?.replaceAll("'", "");
  if (!pattern || !/^[^a-z]*(?:(?:d{1,2}|M{1,2}|y+)[^a-z]*){3}$/i.test(pattern)) return undefined;
  const parts = new Intl.DateTimeFormat("en-US", {
    month: "numeric",
    day: "numeric",
    year: "numeric",
    timeZone,
  });
  const using = (fields: string) => ({
    format: (timestamp: number) => {
      const [month = "", day = "", year = ""] = parts.format(timestamp).split("/");
      return fields.replace(/d+|M+|y+/g, (field) =>
        field === "yy"
          ? year.slice(-2)
          : (field[0] === "d" ? day : field[0] === "M" ? month : year).padStart(field.length, "0"),
      );
    },
  });
  // Without the year, `d.M.y` keeps the dot that ends the month.
  const withoutYear = pattern.replace(/^y+[^dM]*/, "").replace(/(\.?)[^dM]*y.*$/, "$1");
  return { date: using(withoutYear), dateWithYear: using(pattern) };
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

/** Time only for today's messages; older ones lead with the day and month. */
export function formatMessageTimestamp(
  input: string,
  nowMs: number = Date.now(),
  f: ReturnType<typeof buildFormatters> = currentFormatters(),
): string {
  const timestamp = Date.parse(input);
  if (Number.isNaN(timestamp)) return "";
  const time = f.time.format(timestamp);
  const dateWithYear = f.dateWithYear.format(timestamp);
  if (dateWithYear === f.dateWithYear.format(nowMs)) return time;
  const sameYear = f.year.format(timestamp) === f.year.format(nowMs);
  return `${sameYear ? f.date.format(timestamp) : dateWithYear} ${time}`;
}

/**
 * `is24Hour` overrides the locale's hour cycle with the system clock preference when known, and
 * `datePattern` the locale's numeric date with the system's.
 */
export function createMessageTimeFormatter(
  is24Hour: boolean | undefined,
  locale?: string,
  datePattern?: string,
) {
  let cached: ReturnType<typeof buildFormatters> | null = null;
  return (input: string, nowMs?: number): string => {
    const { timeZone } = currentFormatters();
    if (cached?.timeZone !== timeZone)
      cached = buildFormatters(timeZone, locale, is24Hour, datePattern);
    return formatMessageTimestamp(input, nowMs, cached);
  };
}
