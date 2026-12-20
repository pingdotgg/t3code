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
    { input: "9", hour12: false, expected: ["09:00"] },
    { input: "930", hour12: false, expected: ["09:30"] },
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
    { input: "13pm", hour12: true, expected: [] },
    { input: "0am", hour12: true, expected: [] },
    { input: "9:3", hour12: true, expected: [] },
    { input: "abc", hour12: true, expected: [] },
  ])("parses $input (hour12=$hour12)", ({ input, hour12, expected }) => {
    expect(parseTimeCandidates(input, { hour12 })).toEqual(expected);
  });

  it("orders ambiguous 12-hour input by preferredPeriod and treats bare 12 as noon first", () => {
    expect(parseTimeCandidates("9:37", { hour12: true, preferredPeriod: "am" })).toEqual([
      "09:37",
      "21:37",
    ]);
    expect(parseTimeCandidates("9:37", { hour12: true, preferredPeriod: "pm" })).toEqual([
      "21:37",
      "09:37",
    ]);
    expect(parseTimeCandidates("12", { hour12: true, preferredPeriod: "am" })).toEqual([
      "12:00",
      "00:00",
    ]);
    expect(parseTimeCandidates("12:30", { hour12: true })).toEqual(["12:30", "00:30"]);
  });

  it("round-trips localized day periods, h11/h24 hour cycles, non-Latin digits, and bidi marks", () => {
    expect(
      parseTimeInput("午前0:30", {
        hour12: true,
        hourCycle: "h11",
        amTokens: ["午前"],
        pmTokens: ["午後"],
      }),
    ).toBe("00:30");
    expect(
      parseTimeInput("午後 0:15", {
        hour12: true,
        hourCycle: "h11",
        amTokens: ["午前"],
        pmTokens: ["午後"],
      }),
    ).toBe("12:15");
    expect(parseTimeInput("24:00", { hour12: false, hourCycle: "h24" })).toBe("00:00");
    expect(
      parseTimeInput("\u200f٩:٣٠ م", {
        hour12: true,
        amTokens: ["ص"],
        pmTokens: ["م"],
      }),
    ).toBe("21:30");
    expect(
      parseTimeInput("۹:۳۰ ب.ظ.", {
        hour12: true,
        amTokens: ["ق.ظ."],
        pmTokens: ["ب.ظ."],
      }),
    ).toBe("21:30");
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
      query: null,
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

  it("puts parsed candidates first so Enter and blur agree, including when retyping the current value", () => {
    const pmOptions = { hour12: true, preferredPeriod: "pm" as const };
    for (const query of ["930", "9", "3:15", "9:37"]) {
      const items = filterTimeOptions({
        query,
        currentValue: "21:00",
        slots: DEFAULT_TIME_SLOTS,
        formatSlot: format12,
        parseOptions: pmOptions,
      });
      expect(items[0]).toBe(parseTimeInput(query, pmOptions));
    }

    const retyped = filterTimeOptions({
      query: "6:00 PM",
      currentValue: "18:00",
      slots: DEFAULT_TIME_SLOTS,
      formatSlot: format12,
      parseOptions: pmOptions,
    });
    expect(retyped[0]).toBe("18:00");

    const partialPm = filterTimeOptions({
      query: "9:3",
      currentValue: "18:00",
      slots: DEFAULT_TIME_SLOTS,
      formatSlot: format12,
      parseOptions: pmOptions,
    });
    expect(partialPm).toEqual(["21:30", "09:30"]);
  });

  it("scopes colon queries to that hour, handles prefix day-periods, and surfaces off-grid typed times", () => {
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

    const formatJa = (hhmm: string) => {
      const [h, m] = hhmm.split(":").map(Number);
      return `${h! < 12 ? "午前" : "午後"}${h! % 12}:${String(m).padStart(2, "0")}`;
    };
    const jaThree = filterTimeOptions({
      query: "3:",
      currentValue: "10:00",
      slots: DEFAULT_TIME_SLOTS,
      formatSlot: formatJa,
      parseOptions: { hour12: true, hourCycle: "h11", amTokens: ["午前"], pmTokens: ["午後"] },
    });
    expect(jaThree).toContain("03:00");
    expect(jaThree).toContain("15:00");

    expect(
      filterTimeOptions({
        query: "9:37pm",
        currentValue: "10:00",
        slots: DEFAULT_TIME_SLOTS,
        formatSlot: format12,
        parseOptions: { hour12: true },
      }),
    ).toEqual(["21:37"]);

    expect(
      filterTimeOptions({
        query: "abc",
        currentValue: "10:00",
        slots: DEFAULT_TIME_SLOTS,
        formatSlot: format12,
        parseOptions: { hour12: true },
      }),
    ).toEqual([]);
  });
});
