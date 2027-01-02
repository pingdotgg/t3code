// oxlint-disable effecttsgo/global-date -- time and date fields edit local calendar dates.
import { describe, expect, it } from "vite-plus/test";

import {
  parseDateTimeLocalParts,
  parseTimeInput,
  suggestTimes,
  timeParseOptions,
  updateDateTimeLocalDate,
  updateDateTimeLocalTime,
} from "./timeField.ts";

const clock = (locale: string) => {
  const formatter = new Intl.DateTimeFormat(locale, {
    hour: "numeric",
    minute: "2-digit",
    timeZone: "UTC",
  });
  return (value: string) => formatter.format(new Date(`2000-01-01T${value}:00Z`));
};

describe("parseTimeInput", () => {
  it.each([
    { input: "930", hour12: false, expected: "09:30" },
    { input: "9:37pm", hour12: false, expected: "21:37" },
    { input: "12am", hour12: true, expected: "00:00" },
    { input: "12", hour12: true, expected: "12:00" },
    { input: "21:37", hour12: true, expected: "21:37" },
    { input: "24:00", hour12: false, expected: null },
    { input: "9:3", hour12: true, expected: null },
    { input: "abc", hour12: true, expected: null },
  ])("parses $input (hour12=$hour12)", ({ input, hour12, expected }) => {
    expect(parseTimeInput(input, { hour12 })).toBe(expected);
  });

  it.each(["en-US", "de-DE", "fr-CA", "ja-JP-u-hc-h11", "ko-KR", "ar-EG"])(
    "reads back every time the %s clock displays",
    (locale) => {
      const format = clock(locale);
      for (const time of ["00:30", "09:00", "12:15", "18:00", "23:45"]) {
        expect(parseTimeInput(format(time), timeParseOptions(format))).toBe(time);
      }
    },
  );
});

describe("suggestTimes", () => {
  it("offers the parsed time first so Enter and blur commit the same value", () => {
    const options = { hour12: true, preferredPeriod: "pm" as const };
    for (const query of ["930", "9", "3:15", "6:00 PM"]) {
      expect(suggestTimes(query, options)[0]).toBe(parseTimeInput(query, options));
    }
    for (const partial of ["9:3", "93"]) {
      expect(suggestTimes(partial, options)).toEqual(["21:30", "09:30"]);
      expect(parseTimeInput(partial, options)).toBeNull();
    }
  });
});

describe("date and time parts", () => {
  it("edits the run date and time separately without losing the other part", () => {
    expect(updateDateTimeLocalDate("2026-11-02T15:30", new Date(2026, 11, 5))).toBe(
      "2026-12-05T15:30",
    );
    expect(updateDateTimeLocalTime("2026-11-02T15:30", "08:45", new Date(2026, 0, 1))).toBe(
      "2026-11-02T08:45",
    );
    const invalidated = updateDateTimeLocalTime("2026-11-02T15:30", "", new Date(2026, 0, 1));
    expect(parseDateTimeLocalParts(invalidated)).toMatchObject({
      datePart: "2026-11-02",
      timePart: "",
    });
    expect(updateDateTimeLocalDate(invalidated, new Date(2026, 10, 5))).toBe("2026-11-05T");
  });
});
