import { asciiDigits } from "@t3tools/client-runtime/ascii-digits";
import type { FocusEvent, KeyboardEvent, PointerEvent } from "react";

// Browsers drop non-ASCII digits typed into a native time field and expose neither its focused
// segment nor a way to type into it. In Chromium and Safari the segments take author styles, so a
// style that is removed again before the next paint can find the focused segment and move the focus
// on. Firefox has no such styles, so there the segment is followed from the keys and clicks.

const SEGMENTS = ["year", "month", "day", "hour", "minute", "ampm"] as const;
type Segment = (typeof SEGMENTS)[number];

const PROBE_HEIGHT = 1000;

interface Typing {
  /** Digits typed into the segment so far. */
  digits: string;
  /** The segment non-ASCII digits go to, once one was typed. */
  segment: Segment | undefined;
  /** The segments before it, as far as they are known. */
  passed: Segment[];
  twelveHour: boolean | undefined;
  /** The index of the segment that has the focus in Firefox, where a script cannot move it. */
  position: number;
  /** The day to return to when a half-typed month or year is too short for it. */
  day: number | undefined;
  /** The last complete value, because the field reads as empty while a segment is cleared. */
  value: string;
}

const typingByInput = new WeakMap<HTMLInputElement, Typing>();

function withStyle<A>(input: HTMLInputElement, css: string, run: () => A): A {
  const style = input.ownerDocument.createElement("style");
  style.textContent = css;
  input.ownerDocument.head.append(style);
  try {
    return run();
  } finally {
    style.remove();
  }
}

const fieldSelector = (segment: Segment) => `input::-webkit-datetime-edit-${segment}-field`;

function measure(input: HTMLInputElement, segments: ReadonlyArray<Segment>, state: string) {
  const css = segments.map(
    (segment, index) =>
      `${fieldSelector(segment)}${state}{display:block;height:${(index + 1) * PROBE_HEIGHT}px}`,
  );
  const height = withStyle(
    input,
    `input:focus{height:auto!important}${css.join("")}`,
    () => input.offsetHeight,
  );
  return Math.floor(height / PROBE_HEIGHT);
}

const focusedSegment = (input: HTMLInputElement): Segment | undefined =>
  SEGMENTS[measure(input, SEGMENTS, ":focus-within") - 1];

const hasSegment = (input: HTMLInputElement, segments: ReadonlyArray<Segment>) =>
  measure(input, segments, "") > 0;

/** Focusing the field lands on its first visible segment, so hide those up to `segment`. */
function focusSegmentAfter(input: HTMLInputElement, segment: Segment, passed: Segment[]) {
  const view = input.ownerDocument.defaultView;
  if (!view) return segment;
  // The field keeps the focus, so nothing outside it should see it leave and return.
  const events = ["blur", "focus", "focusin", "focusout", "change"];
  const swallow = (event: Event) => event.stopImmediatePropagation();
  const focusFirstExcept = (hidden: ReadonlyArray<Segment>) => {
    const css = hidden.map((name) => `${fieldSelector(name)}{display:none}`).join("");
    // Hiding a segment that still has the focus makes the browser move the focus itself, later.
    input.blur();
    withStyle(input, css, () => input.focus({ preventScroll: true }));
    return focusedSegment(input);
  };
  for (const type of events) view.addEventListener(type, swallow, true);
  try {
    // The order of the segments depends on the browser's locale.
    while (!passed.includes(segment)) {
      const next = focusFirstExcept(passed);
      if (next === undefined) return segment;
      passed.push(next);
    }
    // Past the last segment the focus would leave the segments and not come back.
    const rest = SEGMENTS.filter((name) => !passed.includes(name));
    return hasSegment(input, rest) ? (focusFirstExcept(passed) ?? segment) : segment;
  } finally {
    for (const type of events) view.removeEventListener(type, swallow, true);
  }
}

const hasSegmentStyles = () => CSS.supports("selector(::-webkit-datetime-edit-hour-field)");

/** What Firefox shows: it builds the field from this same format. */
function firefoxParts(input: HTMLInputElement, value: string) {
  const isTime = input.type === "time";
  const date = new Date(isTime ? `2000-01-01T${value}` : value);
  const format = new Intl.DateTimeFormat(undefined, {
    ...(isTime ? {} : { year: "numeric", month: "numeric", day: "numeric" }),
    hour: "numeric",
    minute: "numeric",
  });
  return format.formatToParts(Number.isNaN(date.getTime()) ? 0 : date).map(({ type, value }) => {
    const segment = type === "dayPeriod" ? "ampm" : SEGMENTS.find((name) => name === type);
    if (segment === undefined || segment === "ampm") return { segment, text: value };
    const text = Number(asciiDigits(value)).toLocaleString(undefined, {
      minimumIntegerDigits: segment === "year" ? 4 : 2,
      useGrouping: false,
    });
    return { segment, text };
  });
}

const firefoxSegments = (input: HTMLInputElement, value: string) =>
  firefoxParts(input, value).flatMap(({ segment }) => segment ?? []);

/** The index of the segment a click focuses in Firefox. */
function firefoxPositionAt(input: HTMLInputElement, value: string, clientX: number): number {
  const context = input.ownerDocument.createElement("canvas").getContext("2d");
  if (!context) return 0;
  const style = getComputedStyle(input);
  context.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const box = input.getBoundingClientRect();
  // Firefox lays the segments out in the direction of its own language, not the page's.
  const { locale } = new Intl.DateTimeFormat().resolvedOptions();
  const x = /^(ar|ckb|fa|he|ur)\b/.test(locale)
    ? box.right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight) - clientX
    : clientX - box.left - parseFloat(style.borderLeftWidth) - parseFloat(style.paddingLeft);
  let position = 0;
  let end = 0;
  for (const { segment, text } of firefoxParts(input, value)) {
    const start = end;
    // Firefox pads each segment by 3px on both sides.
    end += context.measureText(text).width + (segment ? 6 : 0);
    if (segment && x >= start && x < end) return position;
    if (segment) position++;
  }
  // A click between or beside the segments focuses the first one.
  return 0;
}

const pad = (value: number, length = 2) => String(value).padStart(length, "0");

function segmentRange(segment: Segment, twelveHour: boolean) {
  const firefox = !hasSegmentStyles();
  // `advance` is the highest number whose segment still waits for another digit.
  const [min, max, advance = max] = (
    {
      year: [1, firefox ? 9999 : 275_760],
      month: [1, 12],
      day: [1, 31],
      // A 12-hour field also takes 13 to 23, and zero as 12. Only Firefox waits for 20 to 23.
      hour: [0, 23, twelveHour && !firefox ? 12 : 23],
      minute: [0, 59],
      ampm: [1, 2],
    } satisfies Record<Segment, [number, number, number?]>
  )[segment] as [number, number, number?];
  const isComplete = (digits: string) =>
    segment !== "ampm" &&
    (digits.length >= String(advance).length || Number(digits) * 10 > advance);
  return { min, max, isComplete };
}

function typeDigit(input: HTMLInputElement, typing: Typing, digit: string) {
  const parts = /^(?:(\d+)-(\d\d)-(\d\d)T)?(\d\d):(\d\d)(.*)$/.exec(typing.value);
  if (!parts) return;
  const order = hasSegmentStyles() ? undefined : firefoxSegments(input, typing.value);
  if (typing.segment === undefined) {
    typing.segment = order ? order[typing.position] : focusedSegment(input);
    typing.digits = "";
  }
  const { segment } = typing;
  if (segment === undefined) return;
  // Chromium and Safari read 1 as AM and 2 as PM, and ignore the rest. Firefox ignores all digits.
  if (segment === "ampm" && (order || (digit !== "1" && digit !== "2"))) return;

  typing.twelveHour ??= order ? order.includes("ampm") : hasSegment(input, ["ampm"]);
  const { twelveHour } = typing;
  const { min, max, isComplete } = segmentRange(segment, twelveHour);
  typing.digits = segment === "ampm" ? digit : typing.digits + digit;
  const typed = Number(typing.digits);

  if (typed >= min) {
    const number = Math.min(typed, max);
    const now = {
      year: Number(parts[1]),
      month: Number(parts[2]),
      day: typing.day ?? Number(parts[3]),
      hour: Number(parts[4]),
      minute: Number(parts[5]),
    };
    const next = { ...now, [segment]: number };
    if (segment === "ampm") next.hour = (now.hour % 12) + (number === 2 ? 12 : 0);
    if (segment === "hour" && twelveHour && number <= 12) {
      next.hour = (number % 12) + (now.hour >= 12 ? 12 : 0);
      // Firefox reads these two as 24-hour times.
      if (order && (number === 12 || typing.digits === "00")) next.hour = number;
    }
    let value = `${pad(next.hour)}:${pad(next.minute)}${parts[6]}`;
    if (parts[1] !== undefined) {
      typing.day = next.day;
      const lastDay = new Date(Date.UTC(2000, 0, 1));
      lastDay.setUTCFullYear(next.year, next.month, 0);
      const day = Math.min(next.day, lastDay.getUTCDate());
      value = `${pad(next.year, 4)}-${pad(next.month)}-${pad(day)}T${value}`;
    }
    typing.value = value;
    // React ignores an input event whose value was set through its own property.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }

  if (!isComplete(typing.digits)) return;
  typing.digits = "";
  typing.segment = order
    ? (order[order.indexOf(segment) + 1] ?? segment)
    : focusSegmentAfter(input, segment, typing.passed);
}

function restartTyping(input: HTMLInputElement, position = 0): Typing {
  const value = input.value || (typingByInput.get(input)?.value ?? "");
  const typing: Typing = {
    digits: "",
    segment: undefined,
    passed: [],
    twelveHour: undefined,
    position,
    day: undefined,
    value,
  };
  typingByInput.set(input, typing);
  return typing;
}

/** Follows the focus through the keys that Firefox handles itself. */
function followFirefoxKey(input: HTMLInputElement, event: KeyboardEvent, previous?: Typing) {
  const position = previous?.position ?? 0;
  const typing = restartTyping(input, position);
  const order = firefoxSegments(input, typing.value);
  const move = (by: number) => {
    typing.position = Math.max(0, Math.min(order.length - 1, position + by));
  };
  if (event.key === "ArrowLeft" || (event.key === "Tab" && event.shiftKey)) move(-1);
  else if (event.key === "ArrowRight" || event.key === "Tab") move(1);
  else if (/^\d$/.test(event.key)) {
    const digits = (previous?.segment === undefined ? (previous?.digits ?? "") : "") + event.key;
    if (segmentRange(order[position]!, order.includes("ampm")).isComplete(digits)) move(1);
    else typing.digits = digits;
  }
}

/** Lets a native `time` or `datetime-local` input take the digits of any script. */
export const typedTimeDigitHandlers = {
  // Not on focus: Chromium also reports one each time the value of a focused field is set.
  onBlur: (event: FocusEvent<HTMLInputElement>) => void restartTyping(event.currentTarget),
  onPointerDown: (event: PointerEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    const typing = restartTyping(input);
    if (!hasSegmentStyles()) {
      typing.position = firefoxPositionAt(input, typing.value, event.clientX);
    }
  },
  onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Shift") return;
    const input = event.currentTarget;
    const digit = asciiDigits(event.key);
    if (digit === event.key || !/^\d$/.test(digit) || event.ctrlKey || event.metaKey) {
      if (hasSegmentStyles()) restartTyping(input);
      else followFirefoxKey(input, event, typingByInput.get(input));
      return;
    }
    if (input.readOnly) return;
    event.preventDefault();
    const typing = typingByInput.get(input) ?? restartTyping(input);
    if (input.value) typing.value = input.value;
    typeDigit(input, typing, digit);
  },
};
