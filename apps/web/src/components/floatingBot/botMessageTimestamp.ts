import type { TimestampFormat } from "@t3tools/contracts/settings";

export interface BotMessageTimestampParts {
  readonly date: string | null;
  readonly time: string;
  readonly label: string;
}

interface BotTimestampFormatters {
  readonly timeZone: string;
  readonly time: Intl.DateTimeFormat;
  readonly date: Intl.DateTimeFormat;
  readonly dateWithYear: Intl.DateTimeFormat;
  readonly year: Intl.DateTimeFormat;
}

const ZONE_RECHECK_MS = 1_000;
const formatterCache = new Map<string, BotTimestampFormatters>();
let cachedTimeZone: string | null = null;
let zoneCheckedAt = 0;

function currentTimeZone(): string {
  const now = Date.now();
  if (cachedTimeZone !== null && Math.abs(now - zoneCheckedAt) < ZONE_RECHECK_MS) {
    return cachedTimeZone;
  }
  zoneCheckedAt = now;
  cachedTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return cachedTimeZone;
}

function resolveSystemLocale(rawLocale: string | null | undefined): string | undefined {
  const tag = rawLocale?.trim();
  if (!tag) return undefined;
  try {
    Intl.DateTimeFormat.supportedLocalesOf([tag]);
    return tag;
  } catch {
    return undefined;
  }
}

function readHostSystemLocale(): string | undefined {
  if (typeof window === "undefined") return undefined;
  return resolveSystemLocale(window.desktopBridge?.getSystemLocale());
}

function buildFormatters(
  timeZone: string,
  locale: string | undefined,
  is24Hour: boolean | undefined,
): BotTimestampFormatters {
  return {
    timeZone,
    time: new Intl.DateTimeFormat(locale, {
      hour: "numeric",
      minute: "2-digit",
      timeZone,
      ...(is24Hour === undefined ? {} : { hourCycle: is24Hour ? "h23" : "h12" }),
    }),
    date: new Intl.DateTimeFormat(locale, {
      month: "numeric",
      day: "numeric",
      timeZone,
    }),
    dateWithYear: new Intl.DateTimeFormat(locale, {
      month: "numeric",
      day: "numeric",
      year: "numeric",
      timeZone,
    }),
    year: new Intl.DateTimeFormat(locale, {
      year: "numeric",
      timeZone,
    }),
  };
}

function getFormatters(
  timeZone: string,
  locale: string | undefined,
  is24Hour: boolean | undefined,
): BotTimestampFormatters {
  const key = `${timeZone}\u0000${locale ?? ""}\u0000${is24Hour === undefined ? "auto" : is24Hour ? "24" : "12"}`;
  const existing = formatterCache.get(key);
  if (existing !== undefined) return existing;
  const built = buildFormatters(timeZone, locale, is24Hour);
  formatterCache.set(key, built);
  return built;
}

export function is24HourFromTimestampFormat(timestampFormat: TimestampFormat): boolean | undefined {
  if (timestampFormat === "24-hour") return true;
  if (timestampFormat === "12-hour") return false;
  return undefined;
}

/**
 * Formats a bot bubble's send timestamp following the device locale and 12h/24h preference:
 * hours and minutes for today, leading with the date for any other calendar day.
 */
export function formatBotMessageTimestamp(
  input: string,
  options?: {
    readonly nowMs?: number | undefined;
    readonly timeZone?: string | undefined;
    readonly locale?: string | undefined;
    readonly is24Hour?: boolean | undefined;
  },
): BotMessageTimestampParts | null {
  const timestamp = Date.parse(input);
  if (Number.isNaN(timestamp)) return null;
  const nowMs = options?.nowMs ?? Date.now();
  const timeZone = options?.timeZone ?? currentTimeZone();
  const locale = options?.locale !== undefined ? options.locale : readHostSystemLocale();
  const formatters = getFormatters(timeZone, locale, options?.is24Hour);

  const time = formatters.time.format(timestamp);
  const dateWithYear = formatters.dateWithYear.format(timestamp);
  if (dateWithYear === formatters.dateWithYear.format(nowMs)) {
    return { date: null, time, label: time };
  }
  const sameYear = formatters.year.format(timestamp) === formatters.year.format(nowMs);
  const date = sameYear ? formatters.date.format(timestamp) : dateWithYear;
  return { date, time, label: `${date} ${time}` };
}
