/** What a clock writes around the digits of a morning and an evening time, such as "am" and "pm". */
export interface TimePeriodLabels {
  readonly am: string;
  readonly pm: string;
}

const DECIMAL_DIGIT = /\p{Nd}/u;

// Unicode lays out every decimal digit set (Arabic, Myanmar, full-width, ...) as runs of ten
// starting at zero, so a digit's value is its offset from the start of its run.
function toAsciiDigit(digit: string): string {
  const codePoint = digit.codePointAt(0) ?? 0;
  let start = codePoint;
  while (DECIMAL_DIGIT.test(String.fromCodePoint(start - 1))) start--;
  return String((codePoint - start) % 10);
}

// Also drops invisible format characters, such as the bidi marks a formatted Arabic time carries.
function normalizeTimeText(text: string): string {
  return text
    .replace(/\p{Cf}/gu, "")
    .replace(/\p{Nd}/gu, (digit) => (digit >= "0" && digit <= "9" ? digit : toAsciiDigit(digit)))
    .replaceAll("：", ":")
    .toLowerCase();
}

function periodLabel(text: string): string {
  return text.replace(/[\s.]/g, "");
}

/** Reads the period labels off a clock, so any time that clock displays also parses. */
export function timePeriodLabels(formatTime: (time: string) => string): TimePeriodLabels {
  const label = (time: string) =>
    periodLabel(normalizeTimeText(formatTime(time))).replace(/[\d:]/g, "");
  return { am: label("09:00"), pm: label("21:00") };
}

// Longer than any locale writes a time, so a long paste never reaches the pattern below.
const MAX_TIME_TEXT_LENGTH = 32;
const TIME_TEXT = /^(\D*?)(\d{1,2})(?:\s*[:.h]\s*(\d{2})|(\d{2}))?(\D*)$/;
// A separator with nothing after it is a time whose minutes were deleted, not a bare hour.
const DANGLING_SEPARATOR = /^\s*(?:[:.]|h\s*$)/;

/**
 * Parses a typed time, such as "9", "930", "9:37pm", "21:30" or "午前0:30", into `HH:MM`.
 * With `current`, the `HH:MM` being edited on a 12-hour clock, an hour from 1 to 12 typed with
 * no period keeps the afternoon of an afternoon time; otherwise it is read on the 24-hour clock.
 */
export function parseTimeInput(
  text: string,
  labels?: TimePeriodLabels,
  current?: string,
): string | null {
  const typed = text.trim();
  if (typed.length > MAX_TIME_TEXT_LENGTH) return null;
  const match = TIME_TEXT.exec(normalizeTimeText(typed));
  if (!match || DANGLING_SEPARATOR.test(match[5] ?? "")) return null;
  const minuteText = match[3] ?? match[4] ?? "00";
  if (minuteText > "59") return null;

  const label = periodLabel(`${match[1]}${match[5]}`);
  const isAm = label === "am" || label === "a" || label === labels?.am;
  const isPm = label === "pm" || label === "p" || label === labels?.pm;
  if (label !== "" && !isAm && !isPm) return null;

  const typedHour = Number(match[2]);
  // A 24-hour clock can write the same word around every time, as in "9:00 ч.".
  const keepsAfternoon =
    isAm === isPm &&
    labels !== undefined &&
    labels.am !== labels.pm &&
    typedHour >= 1 &&
    typedHour <= 12 &&
    current !== undefined &&
    current >= "12:00";
  const period = keepsAfternoon ? "pm" : isAm === isPm ? null : isPm ? "pm" : "am";
  if (typedHour > (period === null ? 23 : 12)) return null;
  const hour = period === null ? typedHour : (typedHour % 12) + (period === "pm" ? 12 : 0);
  return `${String(hour).padStart(2, "0")}:${minuteText}`;
}

export type TimeSegment = "hour" | "minute" | "period";

/** The part of a displayed time the caret is in, with where that part starts and ends. */
export function timeSegmentAt(
  text: string,
  caret: number,
): { readonly segment: TimeSegment; readonly start: number; readonly end: number } {
  const [hour, minute] = [...text.matchAll(/\p{Nd}+/gu)].map((run) => ({
    start: run.index,
    end: run.index + run[0].length,
  }));
  if (minute !== undefined && caret >= minute.start && caret <= minute.end)
    return { segment: "minute", ...minute };
  if (hour === undefined || (caret >= hour.start && caret <= hour.end))
    return { segment: "hour", start: hour?.start ?? 0, end: hour?.end ?? 0 };
  // Outside the digits is the period label, which sits before them on some clocks.
  const last = minute ?? hour;
  return caret < hour.start
    ? { segment: "period", start: 0, end: hour.start }
    : { segment: "period", start: last.end, end: text.length };
}

/**
 * Steps one part of an `HH:MM` the way a native time input does: the part wraps and the others
 * stay, so the hour of a 12-hour clock stays in its half of the day.
 */
export function stepTime(
  time: string,
  segment: TimeSegment,
  delta: 1 | -1,
  hour12: boolean,
): string {
  const hour = Number(time.slice(0, 2));
  const minute = Number(time.slice(3, 5));
  const pad = (value: number) => String(value).padStart(2, "0");
  if (segment === "minute") return `${pad(hour)}:${pad((minute + delta + 60) % 60)}`;
  if (segment === "period") return `${pad((hour + 12) % 24)}:${pad(minute)}`;
  const span = hour12 ? 12 : 24;
  return `${pad(hour - (hour % span) + ((hour + delta + span) % span))}:${pad(minute)}`;
}
