import { describe, expect, it } from "@effect/vitest";

import {
  parseSnoozeAmount,
  parseSnoozeTime,
  snoozeDurationFields,
  snoozeDurationMinutes,
} from "./snoozePresetEditor.ts";

describe("snoozeDurationFields", () => {
  it("keeps the chosen unit while it divides the duration", () => {
    expect(snoozeDurationFields(60, "minutes")).toEqual({
      unit: "minutes",
      amount: 60,
      maxAmount: 43_200,
    });
  });

  it("falls back to the largest even unit when the chosen one does not divide it", () => {
    expect(snoozeDurationFields(90, "hours")).toEqual({
      unit: "minutes",
      amount: 90,
      maxAmount: 43_200,
    });
  });
});

describe("snoozeDurationMinutes", () => {
  it("rounds and clamps the amount to what the setting accepts", () => {
    expect(snoozeDurationMinutes(0, "hours")).toBe(60);
    expect(snoozeDurationMinutes(2.4, "hours")).toBe(120);
    expect(snoozeDurationMinutes(45, "days")).toBe(30 * 24 * 60);
  });
});

describe("parseSnoozeTime", () => {
  it("normalizes typed 24-hour times", () => {
    expect(parseSnoozeTime(" 8:30 ")).toBe("08:30");
    expect(parseSnoozeTime("18:05")).toBe("18:05");
  });

  it("rejects text that is not a time of day", () => {
    expect(parseSnoozeTime("24:00")).toBeNull();
    expect(parseSnoozeTime("8:60")).toBeNull();
    expect(parseSnoozeTime("8.30")).toBeNull();
    expect(parseSnoozeTime("108:30")).toBeNull();
  });
});

describe("parseSnoozeAmount", () => {
  it("reads typed amounts past any picker list, up to the setting's maximum", () => {
    expect(parseSnoozeAmount("270", "minutes")).toBe(270);
    expect(parseSnoozeAmount(" 50000 ", "minutes")).toBe(30 * 24 * 60);
  });

  it("rejects text that is not a number", () => {
    expect(parseSnoozeAmount("", "hours")).toBeNull();
    expect(parseSnoozeAmount("abc", "hours")).toBeNull();
  });
});
