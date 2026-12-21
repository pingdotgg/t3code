export type TimePart = "hour" | "minute";

/** Distances of the dial's rings from its centre, as fractions of the dial's width. */
export const DIAL_RING = { outer: 0.42, inner: 0.29 };

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function padTime(part: number): string {
  return String(part).padStart(2, "0");
}

/** Hour and minute of an "HH:MM" time. An unset time starts the picker at midnight. */
export function splitTime(time: string): { readonly hour: number; readonly minute: number } {
  const match = TIME.exec(time);
  return match ? { hour: Number(match[1]), minute: Number(match[2]) } : { hour: 0, minute: 0 };
}

/** "HH:MM", wrapping past either end of the day or the hour. */
export function joinTime(hour: number, minute: number): string {
  return `${padTime((hour + 24) % 24)}:${padTime((minute + 60) % 60)}`;
}

export function formatTimeText(time: string, hour12: boolean): string {
  if (!TIME.test(time)) return "";
  if (!hour12) return time;
  const { hour, minute } = splitTime(time);
  return `${padTime(hour % 12 || 12)}:${padTime(minute)} ${hour < 12 ? "AM" : "PM"}`;
}

/** Reads typed text as "HH:MM", or null when it names no time. Without AM or PM it is 24-hour. */
export function parseTimeText(text: string): string | null {
  const match = /^(\d{1,2})(?:[:.]?(\d{2}))?\s*(?:([ap])(?:\.?\s*m)?\.?)?$/.exec(
    text.trim().toLowerCase(),
  );
  if (!match) return null;
  const [, hourText, minuteText = "00", period] = match;
  const hour = Number(hourText);
  if (period && (hour < 1 || hour > 12)) return null;
  const time = `${padTime(period ? (hour % 12) + (period === "p" ? 12 : 0) : hour)}:${minuteText}`;
  return TIME.test(time) ? time : null;
}

/** The time a point on the dial picks. `x` and `y` are fractions of the dial's width from its centre. */
export function timeAtDialPoint({
  time,
  part,
  hour12,
  x,
  y,
}: {
  readonly time: string;
  readonly part: TimePart;
  readonly hour12: boolean;
  readonly x: number;
  readonly y: number;
}): string {
  const { hour, minute } = splitTime(time);
  const turn = (Math.atan2(x, -y) / (2 * Math.PI) + 1) % 1;
  if (part === "minute") return joinTime(hour, Math.round(turn * 60) % 60);
  const position = Math.round(turn * 12) % 12;
  if (hour12) return joinTime(position + (hour < 12 ? 0 : 12), minute);
  const inner = Math.hypot(x, y) < (DIAL_RING.outer + DIAL_RING.inner) / 2;
  // Twelve o'clock is 12 on the outer ring and 00 on the inner one.
  return joinTime(inner ? (position === 0 ? 0 : position + 12) : position || 12, minute);
}
