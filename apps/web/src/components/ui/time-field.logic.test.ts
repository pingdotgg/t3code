import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_TIME_SLOTS,
  filterTimeOptions,
  parseTimeCandidates,
  parseTimeInput,
} from "./time-field.logic";

const format12 = (hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number);
  const period = h! >= 12 ? "PM" : "AM";
  const hour12 = h! % 12 || 12;
  return `${hour12}:${String(m).padStart(2, "0")} ${period}`;
};

describe("parseTimeCandidates", () => {
  it.each([
    { input: "9", hour12: false, expected: ["09:00"] },
    { input: "930", hour12: false, expected: ["09:30"] },
    { input: "0930", hour12: false, expected: ["09:30"] },
    { input: "21:30", hour12: false, expected: ["21:30"] },
    { input: "14h", hour12: false, expected: ["14:00"] },
    { input: "9.30", hour12: false, expected: ["09:30"] },
    { input: "9:37pm", hour12: false, expected: ["21:37"] },
    { input: "12am", hour12: true, expected: ["00:00"] },
    { input: "12pm", hour12: true, expected: ["12:00"] },
    { input: "12:30 a.m.", hour12: true, expected: ["00:30"] },
    { input: "930p", hour12: true, expected: ["21:30"] },
    { input: "21:37", hour12: true, expected: ["21:37"] },
    { input: "２１：３０", hour12: true, expected: ["21:30"] },
    { input: "24:00", hour12: false, expected: [] },
    { input: "9:60", hour12: false, expected: [] },
    { input: "13pm", hour12: true, expected: [] },
    { input: "0am", hour12: true, expected: [] },
    { input: "9:3", hour12: true, expected: [] },
    { input: "abc", hour12: true, expected: [] },
  ])("parses $input (hour12=$hour12)", ({ input, hour12, expected }) => {
    expect(parseTimeCandidates(input, { hour12 })).toEqual(expected);
  });

  it("orders ambiguous 12-hour input by preferredPeriod", () => {
    expect(parseTimeCandidates("9:37", { hour12: true, preferredPeriod: "am" })).toEqual([
      "09:37",
      "21:37",
    ]);
    expect(parseTimeCandidates("9:37", { hour12: true, preferredPeriod: "pm" })).toEqual([
      "21:37",
      "09:37",
    ]);
  });

  it("understands localized prefix and suffix day-period tokens", () => {
    expect(
      parseTimeInput("午前9:30", {
        hour12: true,
        amTokens: ["午前"],
        pmTokens: ["午後"],
      }),
    ).toBe("09:30");
    expect(
      parseTimeInput("午後 3:15", {
        hour12: true,
        amTokens: ["午前"],
        pmTokens: ["午後"],
      }),
    ).toBe("15:15");
    expect(
      parseTimeInput("9:30 nachm.", {
        hour12: true,
        amTokens: ["vorm."],
        pmTokens: ["nachm."],
      }),
    ).toBe("21:30");
  });
});

describe("filterTimeOptions", () => {
  it("inserts an off-grid current value chronologically when not typing", () => {
    const items = filterTimeOptions({
      query: "9:37 AM",
      currentValue: "09:37",
      slots: DEFAULT_TIME_SLOTS,
      formatSlot: format12,
      parseOptions: { hour12: true },
    });
    expect(items).toHaveLength(DEFAULT_TIME_SLOTS.length + 1);
    const index = items.indexOf("09:37");
    expect(items[index - 1]).toBe("09:30");
    expect(items[index + 1]).toBe("09:45");
  });

  it("keeps colon-prefixed hour queries scoped to that hour and surfaces off-grid typed times", () => {
    const hourOne = filterTimeOptions({
      query: "1:",
      currentValue: "10:00",
      slots: DEFAULT_TIME_SLOTS,
      formatSlot: format12,
      parseOptions: { hour12: true },
    });
    expect(hourOne).toEqual([
      "01:00",
      "01:15",
      "01:30",
      "01:45",
      "13:00",
      "13:15",
      "13:30",
      "13:45",
    ]);

    const offGrid = filterTimeOptions({
      query: "9:37pm",
      currentValue: "10:00",
      slots: DEFAULT_TIME_SLOTS,
      formatSlot: format12,
      parseOptions: { hour12: true },
    });
    expect(offGrid).toEqual(["21:37"]);

    const invalid = filterTimeOptions({
      query: "abc",
      currentValue: "10:00",
      slots: DEFAULT_TIME_SLOTS,
      formatSlot: format12,
      parseOptions: { hour12: true },
    });
    expect(invalid).toEqual([]);
  });
});
