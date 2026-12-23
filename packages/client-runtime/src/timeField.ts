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
const TIME_TEXT = /^(\D*?)(\d{1,2})(?:\s*[:.h]\s*(\d{0,2})|(\d{2}))?(\D*)$/;

/**
 * Parses a typed time, such as "9", "930", "9:37pm", "21:30" or "午前0:30", into `HH:MM`.
 * A time with no period label is read on the 24-hour clock.
 */
export function parseTimeInput(text: string, labels?: TimePeriodLabels): string | null {
  const typed = text.trim();
  if (typed.length > MAX_TIME_TEXT_LENGTH) return null;
  const match = TIME_TEXT.exec(normalizeTimeText(typed));
  if (!match) return null;
  const minuteText = match[3] || match[4] || "00";
  if (minuteText.length !== 2 || minuteText > "59") return null;

  const label = periodLabel(`${match[1]}${match[5]}`);
  const isAm = label === "am" || label === "a" || label === labels?.am;
  const isPm = label === "pm" || label === "p" || label === labels?.pm;
  // A 24-hour clock can write the same word around every time, as in "9:00 ч.".
  const period = isAm === isPm ? null : isPm ? "pm" : "am";
  if (label !== "" && !isAm && !isPm) return null;

  const typedHour = Number(match[2]);
  if (typedHour > (period === null ? 23 : 12)) return null;
  const hour = period === null ? typedHour : (typedHour % 12) + (period === "pm" ? 12 : 0);
  return `${String(hour).padStart(2, "0")}:${minuteText}`;
}
