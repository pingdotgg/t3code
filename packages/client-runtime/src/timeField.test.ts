import { describe, expect, it } from "vite-plus/test";

import { parseTimeInput, stepTime, timePeriodLabels, timeSegmentAt } from "./timeField.ts";

const clock = (locale: string, hour12?: boolean) => {
  const formatter = new Intl.DateTimeFormat(locale, {
    hour: "numeric",
    minute: "2-digit",
    timeZone: "UTC",
    ...(hour12 === undefined ? {} : { hour12 }),
  });
  return (time: string) => formatter.format(Date.parse(`2000-01-01T${time}:00Z`));
};

describe("parseTimeInput", () => {
  it.each([
    { input: "9", expected: "09:00" },
    { input: "930", expected: "09:30" },
    { input: " 9:37 PM ", expected: "21:37" },
    { input: "9.37 p.m.", expected: "21:37" },
    { input: "12am", expected: "00:00" },
    { input: "12", expected: "12:00" },
    { input: "14h30", expected: "14:30" },
    { input: "２１：３７", expected: "21:37" },
    { input: "24:00", expected: null },
    { input: "13pm", expected: null },
    { input: "9:60", expected: null },
    { input: "9:3", expected: null },
    { input: "09:", expected: null },
    { input: "9: PM", expected: null },
    { input: "9. pm", expected: null },
    { input: "14h", expected: null },
    { input: "9 o'clock", expected: null },
    { input: "", expected: null },
  ])("reads $input as $expected", ({ input, expected }) => {
    expect(parseTimeInput(input)).toBe(expected);
  });

  it.each([
    ["en-US", undefined],
    ["en-US", false],
    ["de-DE", true],
    ["fr-CA", undefined],
    ["fi-FI", undefined],
    ["es-MX", true],
    ["ja-JP-u-hc-h11", undefined],
    ["ko-KR", undefined],
    ["zh-CN", true],
    ["ar-EG", undefined],
  ] as const)("reads back every time the %s clock displays (hour12=%s)", (locale, hour12) => {
    const format = clock(locale, hour12);
    const labels = timePeriodLabels(format);
    for (const time of ["00:30", "09:00", "12:15", "18:00", "23:45"]) {
      expect(parseTimeInput(format(time), labels)).toBe(time);
    }
  });

  it("keeps the afternoon when a 12-hour time is retyped without its period", () => {
    const twelveHour = timePeriodLabels(clock("en-US"));
    expect(parseTimeInput("730", twelveHour, "18:00")).toBe("19:30");
    expect(parseTimeInput("12:15", twelveHour, "18:00")).toBe("12:15");
    expect(parseTimeInput("7:30 AM", twelveHour, "18:00")).toBe("07:30");
    expect(parseTimeInput("7:30", twelveHour, "09:00")).toBe("07:30");
    expect(parseTimeInput("19:30", twelveHour, "09:00")).toBe("19:30");
    expect(parseTimeInput("7:30", twelveHour, "")).toBe("07:30");
    // A 24-hour clock shows 18:00, so 7:30 typed over it is the morning.
    expect(parseTimeInput("7:30", timePeriodLabels(clock("de-DE")), "18:00")).toBe("07:30");
  });
});

describe("stepping a time with the arrow keys", () => {
  it("finds the part of the displayed time the caret is in", () => {
    expect(timeSegmentAt("6:30 PM", 0)).toEqual({ segment: "hour", start: 0, end: 1 });
    expect(timeSegmentAt("6:30 PM", 3)).toEqual({ segment: "minute", start: 2, end: 4 });
    expect(timeSegmentAt("6:30 PM", 7)).toEqual({ segment: "period", start: 4, end: 7 });
    expect(timeSegmentAt("午後6:30", 1)).toEqual({ segment: "period", start: 0, end: 2 });
    expect(timeSegmentAt("", 0).segment).toBe("hour");
  });

  it("wraps the stepped part and leaves the others", () => {
    expect(stepTime("09:30", "hour", 1, false)).toBe("10:30");
    expect(stepTime("23:30", "hour", 1, false)).toBe("00:30");
    expect(stepTime("23:30", "hour", 1, true)).toBe("12:30");
    expect(stepTime("12:30", "hour", -1, true)).toBe("23:30");
    expect(stepTime("00:30", "hour", -1, true)).toBe("11:30");
    expect(stepTime("09:59", "minute", 1, false)).toBe("09:00");
    expect(stepTime("09:00", "minute", -1, false)).toBe("09:59");
    expect(stepTime("18:05", "period", 1, true)).toBe("06:05");
  });
});
