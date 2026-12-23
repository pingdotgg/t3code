import { describe, expect, it } from "vite-plus/test";

import { parseTimeInput, timePeriodLabels } from "./timeField.ts";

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
});
