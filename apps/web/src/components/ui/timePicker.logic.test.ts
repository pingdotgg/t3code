import { describe, expect, it } from "vite-plus/test";

import { formatTimeText, parseTimeText, timeAtDialPoint } from "./timePicker.logic";

describe("parseTimeText", () => {
  it.each([
    ["8:45", "08:45"],
    ["0845", "08:45"],
    ["845", "08:45"],
    ["20:45", "20:45"],
    ["8:45 pm", "20:45"],
    ["8:45 p. m.", "20:45"],
    ["12:05 AM", "00:05"],
    ["12:05 pm", "12:05"],
    ["9 am", "09:00"],
    ["24:00", null],
    ["8:60", null],
    ["8:4", null],
    ["2.3", null],
    ["1:2.3", null],
    ["20.45", "20:45"],
    ["20:45 pm", null],
    ["0:30 am", null],
    ["soon", null],
    ["", null],
  ])("reads %j as %j", (text, expected) => {
    expect(parseTimeText(text)).toBe(expected);
  });

  it("reads back every time it formats", () => {
    for (const hour12 of [true, false]) {
      for (const time of ["00:00", "00:59", "11:59", "12:00", "13:07", "23:59"]) {
        expect(parseTimeText(formatTimeText(time, hour12))).toBe(time);
      }
    }
  });
});

// Points are fractions of the dial's width from its centre; y grows downwards.
describe("timeAtDialPoint", () => {
  it.each([
    ["12-hour ring keeps the morning", "09:30", "hour", true, [0.42, 0], "03:30"],
    ["12-hour ring keeps the afternoon", "21:30", "hour", true, [0, -0.42], "12:30"],
    ["24-hour outer ring is 1 to 12", "21:30", "hour", false, [0, -0.42], "12:30"],
    ["24-hour inner ring is 13 to 00", "09:30", "hour", false, [0.29, 0], "15:30"],
    ["24-hour inner ring ends at midnight", "09:30", "hour", false, [0, -0.29], "00:30"],
    ["minutes just before the hour", "09:30", "minute", true, [-0.044, -0.42], "09:59"],
    ["minutes round up to the hour", "09:30", "minute", true, [-0.001, -0.42], "09:00"],
  ] as const)("%s", (_, time, part, hour12, [x, y], expected) => {
    expect(timeAtDialPoint({ time, part, hour12, x, y })).toBe(expected);
  });
});
