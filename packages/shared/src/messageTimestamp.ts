// oxlint-disable effecttsgo/global-date -- Message times are formatted from wall-clock "now" in the viewer's zone via Intl.
// Formatters pin the default zone when built, and Hermes keeps Date's local offset until a cold
// start (react/react-native#59131), so formatting and day checks follow the zone Intl reports.
function buildFormatters(
  timeZone: string,
  locale?: string,
  is24Hour?: boolean,
  datePattern?: string,
) {
  const pattern = parseNumericPattern(datePattern);
  return {
    timeZone,
    pattern,
    time: new Intl.DateTimeFormat(locale, {
      hour: "numeric",
      minute: "2-digit",
      timeZone,
      ...(is24Hour === undefined ? {} : { hourCycle: is24Hour ? "h23" : "h12" }),
    }),
    date: new Intl.DateTimeFormat(locale, { month: "numeric", day: "numeric", timeZone }),
    // `month/day/year`, which a pattern takes its fields from.
    dateWithYear: new Intl.DateTimeFormat(pattern ? "en-US" : locale, {
      month: "numeric",
      day: "numeric",
      year: "numeric",
      timeZone,
    }),
    year: new Intl.DateTimeFormat(locale, { year: "numeric", timeZone }),
  };
}

interface NumericPattern {
  readonly full: ReadonlyArray<string>;
  readonly withoutYear: ReadonlyArray<string>;
}

/** Splits a numeric Unicode date pattern such as `d.M.y`; undefined for one with names or an era. */
function parseNumericPattern(pattern: string | undefined): NumericPattern | undefined {
  const full = pattern?.replaceAll("'", "").match(/d+|M+|y+|[^dMy]+/g) ?? [];
  const fields = full.filter((token) => /^[dMy]/.test(token));
  const order = fields.map((field) => field[0]).join("");
  if (!["dMy", "Mdy", "yMd", "ydM"].includes(order)) return undefined;
  if (fields.some((field) => field.length > (field[0] === "y" ? 4 : 2))) return undefined;
  if (full.some((token) => !fields.includes(token) && /[a-z]/i.test(token))) return undefined;
  const year = full.findIndex((token) => token[0] === "y");
  if (order[0] === "y") return { full, withoutYear: full.slice(year + 2) };
  // Without the year, `d.M.y` keeps the dot that ends the month.
  const monthEnd = full[year - 1]?.startsWith(".") ? ["."] : [];
  return { full, withoutYear: [...full.slice(0, year - 1), ...monthEnd] };
}

function formatNumericPattern(tokens: ReadonlyArray<string>, monthDayYear: string): string {
  const [month = "", day = "", year = ""] = monthDayYear.split("/");
  return tokens
    .map((token) => {
      if (token === "yy") return year.slice(-2);
      const value = { d: day, M: month, y: year }[token[0] ?? ""];
      return value === undefined ? token : value.padStart(token.length, "0");
    })
    .join("");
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
  const today = f.dateWithYear.format(nowMs);
  if (dateWithYear === today) return time;
  if (f.pattern) {
    const sameYear = dateWithYear.split("/")[2] === today.split("/")[2];
    const tokens = sameYear ? f.pattern.withoutYear : f.pattern.full;
    return `${formatNumericPattern(tokens, dateWithYear)} ${time}`;
  }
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
