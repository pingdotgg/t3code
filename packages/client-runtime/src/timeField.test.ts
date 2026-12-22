import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_TIME_SLOTS,
  filterTimeOptions,
  parseTimeCandidates,
  parseTimeInput,
} from "./timeField.ts";

const format12 = (hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number);
  const period = h! >= 12 ? "PM" : "AM";
  const hour12 = h! % 12 || 12;
  return `${hour12}:${String(m).padStart(2, "0")} ${period}`;
};

describe("parseTimeCandidates", () => {
  it.each([
    { input: "930", hour12: false, expected: ["09:30"] },
    { input: "9:37pm", hour12: false, expected: ["21:37"] },
    { input: "12am", hour12: true, expected: ["00:00"] },
    { input: "12", hour12: true, expected: ["12:00", "00:00"] },
    { input: "21:37", hour12: true, expected: ["21:37"] },
    { input: "24:00", hour12: false, expected: [] },
    { input: "9:3", hour12: true, expected: [] },
    { input: "abc", hour12: true, expected: [] },
  ])("parses $input (hour12=$hour12)", ({ input, hour12, expected }) => {
    expect(parseTimeCandidates(input, { hour12 })).toEqual(expected);
  });

  it("prefers the current value's period for ambiguous 12-hour input", () => {
    expect(parseTimeCandidates("9:37", { hour12: true, preferredPeriod: "pm" })).toEqual([
      "21:37",
      "09:37",
    ]);
  });

  it("parses the h11 day-period label the field itself displays", () => {
    expect(
      parseTimeInput("午前0:30", {
        hour12: true,
        hourCycle: "h11",
        amTokens: ["午前"],
        pmTokens: ["午後"],
      }),
    ).toBe("00:30");
  });
});

describe("filterTimeOptions", () => {
  it("puts the parsed time first so Enter and blur commit the same value", () => {
    const parseOptions = { hour12: true, preferredPeriod: "pm" as const };
    for (const query of ["930", "9", "3:15", "6:00 PM"]) {
      const items = filterTimeOptions({
        query,
        currentValue: "18:00",
        slots: DEFAULT_TIME_SLOTS,
        formatSlot: format12,
        parseOptions,
      });
      expect(items[0]).toBe(parseTimeInput(query, parseOptions));
    }
  });
});
