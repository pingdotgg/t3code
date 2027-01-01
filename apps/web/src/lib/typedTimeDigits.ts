import { asciiDigits } from "@t3tools/client-runtime/ascii-digits";
import type { FocusEvent, KeyboardEvent, PointerEvent } from "react";

// Browsers drop non-ASCII digits typed into a native time field and expose neither its focused
// segment nor a way to type into it. Its segments do take author styles, so a style that is removed
// again before the next paint can find the focused segment and move the focus on.

const SEGMENTS = ["year", "month", "day", "hour", "minute", "ampm"] as const;
type Segment = (typeof SEGMENTS)[number];

const PROBE_HEIGHT = 1000;

interface Typing {
  /** Digits typed into the focused segment so far. */
  digits: string;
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

function measureSegment(input: HTMLInputElement, segments: ReadonlyArray<Segment>, state: string) {
  const css = segments.map(
    (segment, index) =>
      `${fieldSelector(segment)}${state}{display:block;height:${(index + 1) * PROBE_HEIGHT}px}`,
  );
  const height = withStyle(
    input,
    `input:focus{height:auto!important}${css.join("")}`,
    () => input.offsetHeight,
  );
  return segments[Math.floor(height / PROBE_HEIGHT) - 1];
}

const focusedSegment = (input: HTMLInputElement) =>
  measureSegment(input, SEGMENTS, ":focus-within");

const hasDayPeriod = (input: HTMLInputElement) => measureSegment(input, ["ampm"], "") !== undefined;

/** Focusing the field lands on its first visible segment, so hide those up to `segment`. */
function focusSegmentAfter(input: HTMLInputElement, segment: Segment) {
  const view = input.ownerDocument.defaultView;
  if (!view) return;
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
    const passed: Segment[] = [];
    while (!passed.includes(segment)) {
      const next = focusFirstExcept(passed);
      if (next === undefined) return;
      passed.push(next);
    }
    if (focusFirstExcept(passed) === undefined) {
      focusFirstExcept(SEGMENTS.filter((name) => name !== segment));
    }
  } finally {
    for (const type of events) view.removeEventListener(type, swallow, true);
  }
}

const pad = (value: number, length = 2) => String(value).padStart(length, "0");

function typeDigit(input: HTMLInputElement, typing: Typing, digit: string) {
  const segment = focusedSegment(input);
  const parts = /^(?:(\d+)-(\d\d)-(\d\d)T)?(\d\d):(\d\d)(.*)$/.exec(typing.value);
  if (segment === undefined || !parts) return;

  const twelveHour = hasDayPeriod(input);
  // `advance` is the highest number whose segment still waits for another digit.
  const [min, max, advance] = {
    year: [1, 275_760, 275_760],
    month: [1, 12, 12],
    day: [1, 31, 31],
    // A 12-hour field also takes 13 to 23, and zero as 12, but moves on like one that ends at 12.
    hour: [0, 23, twelveHour ? 12 : 23],
    minute: [0, 59, 59],
    ampm: [1, 2, 2],
  }[segment] as [number, number, number];
  // The native field reads 1 as AM and 2 as PM, and ignores the rest.
  if (segment === "ampm" && digit !== "1" && digit !== "2") return;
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

  if (segment === "ampm") return;
  if (typing.digits.length >= String(advance).length || typed * 10 > advance) {
    typing.digits = "";
    focusSegmentAfter(input, segment);
  }
}

function restartTyping(event: { currentTarget: HTMLInputElement }): Typing {
  const input = event.currentTarget;
  const value = input.value || (typingByInput.get(input)?.value ?? "");
  const typing = { digits: "", day: undefined, value };
  typingByInput.set(input, typing);
  return typing;
}

/** Lets a native `time` or `datetime-local` input take the digits of any script. */
export const typedTimeDigitHandlers = {
  // Not on focus: Chromium also reports one each time the value of a focused field is set.
  onBlur: (event: FocusEvent<HTMLInputElement>) => void restartTyping(event),
  onPointerDown: (event: PointerEvent<HTMLInputElement>) => void restartTyping(event),
  onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Shift") return;
    const input = event.currentTarget;
    const digit = asciiDigits(event.key);
    if (digit === event.key || !/^\d$/.test(digit) || event.ctrlKey || event.metaKey) {
      restartTyping(event);
      return;
    }
    if (input.readOnly) return;
    event.preventDefault();
    const typing = typingByInput.get(input) ?? restartTyping(event);
    if (input.value) typing.value = input.value;
    typeDigit(input, typing, digit);
  },
};
