// oxlint-disable effecttsgo/global-date -- time and date fields edit local calendar dates.
export interface TimeParseOptions {
  readonly hour12: boolean;
  readonly amTokens?: ReadonlyArray<string> | undefined;
  readonly pmTokens?: ReadonlyArray<string> | undefined;
  readonly preferredPeriod?: "am" | "pm" | undefined;
}

const DEFAULT_AM_TOKENS = ["am", "a"] as const;
const DEFAULT_PM_TOKENS = ["pm", "p"] as const;

function formatHHMM(hours: number, minutes: number): string {
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

export function parseHHMM(
  value: string,
): { readonly hours: number; readonly minutes: number } | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  return { hours, minutes };
}

export function normalizeHHMM(value: string): string {
  const parsed = parseHHMM(value);
  return parsed ? formatHHMM(parsed.hours, parsed.minutes) : "";
}

const QUARTERS = [0, 15, 30, 45];

const DEFAULT_TIME_SLOTS: ReadonlyArray<string> = Array.from({ length: 24 }, (_, hours) =>
  QUARTERS.map((minutes) => formatHHMM(hours, minutes)),
).flat();

/** The slots to pick from, with an off-grid current value in its place. */
export function timeSlotsWith(value: string): ReadonlyArray<string> {
  const normalized = normalizeHHMM(value);
  if (!normalized || DEFAULT_TIME_SLOTS.includes(normalized)) return DEFAULT_TIME_SLOTS;
  const next = [...DEFAULT_TIME_SLOTS];
  const index = next.findIndex((slot) => slot > normalized);
  if (index === -1) {
    next.push(normalized);
  } else {
    next.splice(index, 0, normalized);
  }
  return next;
}

const DECIMAL_DIGIT_RE = /\p{Nd}/u;

// Unicode lays out every decimal digit set (Arabic, Myanmar, full-width, ...) as runs of ten
// starting at zero, so a digit's value is its offset from the start of its run.
function toAsciiDigit(digit: string): string {
  const codePoint = digit.codePointAt(0) ?? 0;
  let start = codePoint;
  while (DECIMAL_DIGIT_RE.test(String.fromCodePoint(start - 1))) start--;
  return String((codePoint - start) % 10);
}

// Also drops invisible format characters such as bidi marks that ride along with pasted text.
function normalizeDigits(text: string): string {
  return text
    .replace(/\p{Cf}/gu, "")
    .replace(/\p{Nd}/gu, (digit) => (digit >= "0" && digit <= "9" ? digit : toAsciiDigit(digit)))
    .replaceAll("：", ":")
    .replaceAll("．", ".");
}

function normalizeToken(text: string): string {
  return normalizeDigits(text)
    .toLowerCase()
    .replace(/[\s.\u00a0\u202f]/g, "");
}

/** Reads the clock and its AM/PM labels off a formatter, so any time it displays also parses. */
export function timeParseOptions(formatSlot: (value: string) => string): TimeParseOptions {
  const morning = normalizeToken(formatSlot("09:00"));
  const evening = normalizeToken(formatSlot("21:00"));
  if (evening.includes("21")) return { hour12: false };
  return {
    hour12: true,
    amTokens: [morning.replace(/[\d:]/g, "")],
    pmTokens: [evening.replace(/[\d:]/g, "")],
  };
}

function collectPeriodTokens(
  extra: ReadonlyArray<string> | undefined,
  defaults: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const set = new Set<string>();
  for (const token of [...(extra ?? []), ...defaults]) {
    const normalized = normalizeToken(token);
    if (normalized) set.add(normalized);
  }
  return [...set].sort((a, b) => b.length - a.length);
}

function stripMeridiem(
  raw: string,
  amTokens: ReadonlyArray<string>,
  pmTokens: ReadonlyArray<string>,
): { readonly core: string; readonly meridiem: "am" | "pm" | null } {
  const trimmed = raw.trim();
  const entries: ReadonlyArray<readonly [string, "am" | "pm"]> = [
    ...amTokens.map((token) => [token, "am"] as const),
    ...pmTokens.map((token) => [token, "pm"] as const),
  ].sort((a, b) => b[0].length - a[0].length);

  const parts = /^([^\d]*?)(\d[\d:.\shH]*)([^\d]*)$/.exec(trimmed);
  if (!parts) return { core: trimmed, meridiem: null };

  const leadingRaw = parts[1] ?? "";
  const core = (parts[2] ?? "").trim();
  const trailingRaw = parts[3] ?? "";
  const leading = normalizeToken(leadingRaw);
  const trailing = normalizeToken(trailingRaw);

  if (leading && trailing) return { core: trimmed, meridiem: null };

  if (trailing) {
    for (const [token, period] of entries) {
      if (trailing === token) {
        return { core, meridiem: period };
      }
    }
    return { core: trimmed, meridiem: null };
  }

  if (leading) {
    for (const [token, period] of entries) {
      // Single-letter English tokens ("a"/"p") only make sense as suffixes, not prefixes.
      if (token === "a" || token === "p") continue;
      if (leading === token) {
        return { core, meridiem: period };
      }
    }
    return { core: trimmed, meridiem: null };
  }

  return { core, meridiem: null };
}

/** The hours typed text can mean, most likely first, and its minute digits as typed so far. */
function readTypedTime(
  raw: string,
  options: TimeParseOptions,
): { readonly hours: ReadonlyArray<number>; readonly minutes: string } | null {
  const { core: text, meridiem } = stripMeridiem(
    normalizeDigits(raw).trim(),
    collectPeriodTokens(options.amTokens, DEFAULT_AM_TOKENS),
    collectPeriodTokens(options.pmTokens, DEFAULT_PM_TOKENS),
  );
  // No hour goes past 23, so "93" is "930" on its way.
  const core = /^\d{2}$/.test(text) && text > "23" ? `${text[0]}:${text[1]}` : text;
  const match =
    /^(\d{1,2})(?:\s*[:.hH\s]\s*(\d{0,2}))?$/.exec(core) ?? /^(\d{1,2})(\d{2})$/.exec(core);
  if (!match) return null;
  const hour = Number(match[1]);
  const minutes = match[2] || "00";
  if (minutes > "59") return null;

  if (meridiem !== null) {
    return hour > 12 ? null : { hours: [(hour % 12) + (meridiem === "pm" ? 12 : 0)], minutes };
  }
  if (hour > 23) return null;
  if (!options.hour12 || hour === 0 || hour > 12) return { hours: [hour], minutes };
  // Bare "12" in 12-hour mode means noon first; explicit "12am" selects midnight.
  if (hour === 12) return { hours: [12, 0], minutes };
  return {
    hours: options.preferredPeriod === "pm" ? [hour + 12, hour] : [hour, hour + 12],
    minutes,
  };
}

/** Parses typed time text (e.g. "9", "930", "9:37pm", "21:30", "午前0:30") into `"HH:MM"`. */
export function parseTimeInput(raw: string, options: TimeParseOptions): string | null {
  const typed = readTypedTime(raw, options);
  const hour = typed?.hours[0];
  if (!typed || hour === undefined || typed.minutes.length < 2) return null;
  return formatHHMM(hour, Number(typed.minutes));
}

/**
 * Times to offer for typed text. Built from the typed digits, so a keystroke never formats or
 * renders the whole slot list. The first is what `parseTimeInput` returns, so Enter and blur agree.
 */
export function suggestTimes(raw: string, options: TimeParseOptions): ReadonlyArray<string> {
  const typed = readTypedTime(raw, options);
  if (!typed) return [];
  const digits = typed.minutes;
  let minutes = [Number(digits)];
  if (digits === "00") {
    minutes = QUARTERS;
  } else if (digits.length === 1) {
    // "9:3" is on its way to 9:30; tens without a quarter still offer their start, as in "9:2".
    const quarters = QUARTERS.filter((quarter) => String(quarter).padStart(2, "0")[0] === digits);
    minutes = quarters.length > 0 ? quarters : [Number(digits) * 10];
  }
  return typed.hours.flatMap((hour) => minutes.map((minute) => formatHHMM(hour, minute)));
}

/** A date's `YYYY-MM-DD` in the local time zone. */
export function formatLocalDate(date: Date): string {
  const year = String(date.getFullYear()).padStart(4, "0");
  return `${year}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** A date's `HH:MM` in the local time zone. */
export function formatLocalTime(date: Date): string {
  return formatHHMM(date.getHours(), date.getMinutes());
}

/** Formats a date as `YYYY-MM-DDTHH:MM` in the local time zone. */
export function toDateTimeLocalValue(date: Date): string {
  return `${formatLocalDate(date)}T${formatLocalTime(date)}`;
}

export function parseDateTimeLocalParts(value: string): {
  readonly date: Date | null;
  readonly datePart: string;
  readonly timePart: string;
} {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}:\d{2})?$/.exec(value);
  if (!match) return { date: null, datePart: "", timePart: "" };
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  // `new Date(year, ...)` reads years 0-99 as 1900-1999.
  const date = new Date(2000, 0, 1);
  date.setFullYear(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    return { date: null, datePart: "", timePart: "" };
  }
  return { date, datePart: `${match[1]}-${match[2]}-${match[3]}`, timePart: match[4] ?? "" };
}

export function updateDateTimeLocalDate(current: string, selected: Date): string {
  const parts = parseDateTimeLocalParts(current);
  // Keep an invalidated empty time (`YYYY-MM-DDT`) invalid when changing the date; only default when starting empty.
  const timePart = parts.datePart ? parts.timePart : "09:00";
  return `${formatLocalDate(selected)}T${timePart}`;
}

export function updateDateTimeLocalTime(current: string, time: string, fallbackDate: Date): string {
  const parts = parseDateTimeLocalParts(current);
  if (!time) {
    return parts.datePart ? `${parts.datePart}T` : "";
  }
  const datePart = parts.datePart || formatLocalDate(fallbackDate);
  return `${datePart}T${time}`;
}
