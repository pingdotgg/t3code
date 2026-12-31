// oxlint-disable effecttsgo/global-date -- Message times are formatted from wall-clock "now" in the viewer's zone via Intl.
// Formatters pin the default zone when built, and Hermes keeps Date's local offset until a cold
// start (react/react-native#59131), so formatting and day checks follow the zone Intl reports.
type DatePart = string | { readonly field: "d" | "M" | "y"; readonly pad: boolean };

/**
 * Splits a CLDR date pattern of numbers only, such as `d.M.yyyy` or `y-MM-dd`, into the day, month
 * and year fields and the text between them. Undefined for any other pattern.
 */
function parseNumericDatePattern(pattern: string) {
  const withYear: DatePart[] = [];
  for (const match of pattern.matchAll(/(d{1,2}|M{1,2}|y+)|'((?:[^']|'')*)'|([^A-Za-z'])|./g)) {
    const [, field, quoted, literal] = match;
    if (field) withYear.push({ field: field[0] as "d" | "M" | "y", pad: field.length === 2 });
    else if (quoted !== undefined) withYear.push(quoted.replaceAll("''", "'"));
    else if (literal !== undefined) withYear.push(literal);
    else return undefined;
  }
  const fields = withYear.flatMap((part, index) => (typeof part === "string" ? [] : [index]));
  const order = fields.map((index) => (withYear[index] as { field: string }).field).join("");
  // Without its year a date also loses the text that joined the year to it.
  if (/^y(dM|Md)$/.test(order)) return { withYear, withoutYear: withYear.slice(fields[1]) };
  if (/^(dM|Md)y$/.test(order)) return { withYear, withoutYear: withYear.slice(0, fields[1]! + 1) };
  return undefined;
}

const INTL_FIELD: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = {
  day: "d",
  month: "M",
  year: "y",
};

function writeDate(parts: ReadonlyArray<DatePart>, monthDayYear: string): string {
  const [month = "", day = "", year = ""] = monthDayYear.split("/");
  const values = { d: day, M: month, y: year };
  return parts
    .map((part) => {
      if (typeof part === "string") return part;
      return part.pad ? values[part.field].padStart(2, "0") : values[part.field];
    })
    .join("");
}

function buildFormatters(
  timeZone: string,
  locale?: string,
  is24Hour?: boolean,
  numericDatePattern?: string,
) {
  const time = new Intl.DateTimeFormat(locale, {
    hour: "numeric",
    minute: "2-digit",
    timeZone,
    ...(is24Hour === undefined ? {} : { hourCycle: is24Hour ? "h23" : "h12" }),
  });
  const pattern = numericDatePattern ? parseNumericDatePattern(numericDatePattern) : undefined;
  if (pattern) {
    return {
      timeZone,
      time,
      numeric: {
        ...pattern,
        // Always `month/day/year` in plain digits, for writeDate to take apart.
        monthDayYear: new Intl.DateTimeFormat("en-US", {
          calendar: "gregory",
          numberingSystem: "latn",
          month: "numeric",
          day: "numeric",
          year: "numeric",
          timeZone,
        }),
      },
    };
  }
  return {
    timeZone,
    time,
    dateWithYear: new Intl.DateTimeFormat(locale, {
      month: "numeric",
      day: "numeric",
      year: "numeric",
      timeZone,
    }),
    date: new Intl.DateTimeFormat(locale, { month: "numeric", day: "numeric", timeZone }),
    year: new Intl.DateTimeFormat(locale, { year: "numeric", timeZone }),
  };
}

let effective: { pattern: string; locale: string | undefined; result: string | undefined } | null =
  null;

/**
 * `pattern` when it orders or joins the day, month and year differently from `locale`, otherwise
 * undefined: a date the locale already writes that way keeps the locale's own padding and
 * punctuation, and its formatter is the one built without a pattern.
 */
export function effectiveNumericDatePattern(
  pattern: string | undefined,
  locale?: string,
): string | undefined {
  if (pattern === undefined) return undefined;
  if (effective?.pattern === pattern && effective.locale === locale) return effective.result;
  const fields = parseNumericDatePattern(pattern)
    ?.withYear.map((part) => (typeof part === "string" ? part : part.field))
    .join("");
  const localeFields = new Intl.DateTimeFormat(locale, {
    month: "numeric",
    day: "numeric",
    year: "numeric",
  })
    .formatToParts(0)
    .map((part) => INTL_FIELD[part.type] ?? part.value)
    .join("");
  effective = {
    pattern,
    locale,
    result: fields === undefined || fields === localeFields ? undefined : pattern,
  };
  return effective.result;
}

// Reading the zone builds a formatter (tens of µs), so feed rows share one read per second.
const ZONE_RECHECK_MS = 1_000;
let timeZone: string | undefined;
let zoneCheckedAt = 0;
function currentTimeZone(): string {
  const now = Date.now();
  if (timeZone !== undefined && Math.abs(now - zoneCheckedAt) < ZONE_RECHECK_MS) return timeZone;
  zoneCheckedAt = now;
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return timeZone;
}

let formatters: ReturnType<typeof buildFormatters> | null = null;
function currentFormatters() {
  const zone = currentTimeZone();
  if (formatters?.timeZone !== zone) formatters = buildFormatters(zone);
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
  if (f.numeric) {
    const day = f.numeric.monthDayYear.format(timestamp);
    const today = f.numeric.monthDayYear.format(nowMs);
    if (day === today) return time;
    const sameYear = day.slice(day.lastIndexOf("/")) === today.slice(today.lastIndexOf("/"));
    return `${writeDate(sameYear ? f.numeric.withoutYear : f.numeric.withYear, day)} ${time}`;
  }
  const dateWithYear = f.dateWithYear.format(timestamp);
  if (dateWithYear === f.dateWithYear.format(nowMs)) return time;
  const sameYear = f.year.format(timestamp) === f.year.format(nowMs);
  return `${sameYear ? f.date.format(timestamp) : dateWithYear} ${time}`;
}

/**
 * `is24Hour` overrides the locale's hour cycle with the system clock preference when known.
 * `numericDatePattern` is the device's own short date, such as iOS's Date Format setting, passed
 * through {@linkcode effectiveNumericDatePattern}: it writes the day, month and year.
 */
export function createMessageTimeFormatter(
  is24Hour: boolean | undefined,
  locale?: string,
  numericDatePattern?: string,
) {
  let cached: ReturnType<typeof buildFormatters> | null = null;
  return (input: string, nowMs?: number): string => {
    const zone = currentTimeZone();
    if (cached?.timeZone !== zone) {
      cached = buildFormatters(zone, locale, is24Hour, numericDatePattern);
    }
    return formatMessageTimestamp(input, nowMs, cached);
  };
}
