import type { DesktopCalendarEvent } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  filterMeetings,
  clockTime,
  currentMeeting,
  dayFraction,
  formatDuration,
  hourTicks,
  isCanceled,
  joinUrl,
  layoutMeetings,
  meetingColor,
  nextMeeting,
  workingDay,
} from "./dayBar.logic";

/** Local times on Wed 2 Dec 2026. */
const at = (hour: number, minute = 0) => new Date(2026, 11, 2, hour, minute).getTime();
const meeting = (
  title: string,
  start: [number, number],
  end: [number, number],
  extra: Partial<DesktopCalendarEvent> = {},
): DesktopCalendarEvent => ({
  title,
  startMs: at(...start),
  endMs: at(...end),
  allDay: false,
  calendar: "Work",
  ...extra,
});

describe("workingDay", () => {
  it("spans 09:00–19:00 local on a weekday", () => {
    expect(workingDay(at(14, 32))).toEqual({ start: at(9), end: at(19), weekend: false });
  });

  it("marks Saturday and Sunday as the weekend", () => {
    expect(workingDay(new Date(2026, 11, 5, 12).getTime()).weekend).toBe(true);
    expect(workingDay(new Date(2026, 11, 6, 12).getTime()).weekend).toBe(true);
    expect(workingDay(new Date(2026, 11, 7, 12).getTime()).weekend).toBe(false);
  });
});

describe("dayFraction", () => {
  const day = workingDay(at(12));
  it("clamps before the day opens and after it closes", () => {
    expect(dayFraction(day, at(7))).toBe(0);
    expect(dayFraction(day, at(21))).toBe(1);
  });
  it("is the share of the ten hours elapsed", () => {
    expect(dayFraction(day, at(14))).toBe(0.5);
    expect(dayFraction(day, at(14, 30))).toBeCloseTo(0.55);
  });
});

describe("layoutMeetings", () => {
  const day = workingDay(at(12));

  it("places a meeting by its time and dims it once past", () => {
    const [standup] = layoutMeetings([meeting("Standup", [10, 0], [10, 30])], day, at(14));
    expect(standup).toMatchObject({
      left: 0.1,
      width: 0.05,
      lane: 0,
      lanes: 1,
      status: "past",
      canceled: false,
    });
  });

  it("marks canceled meetings", () => {
    const [sync] = layoutMeetings([meeting("Canceled: Sync", [10, 0], [10, 30])], day, at(9));
    expect(sync?.canceled).toBe(true);
  });

  it("clamps meetings that run outside working hours and drops all-day and outside ones", () => {
    const segments = layoutMeetings(
      [
        meeting("Early", [8, 0], [9, 30]),
        meeting("Late", [18, 30], [20, 0]),
        meeting("Night", [20, 0], [21, 0]),
        meeting("Holiday", [0, 0], [23, 59], { allDay: true }),
      ],
      day,
      at(9, 15),
    );
    expect(segments.map((segment) => segment.event.title)).toEqual(["Early", "Late"]);
    expect(segments[0]).toMatchObject({ left: 0, width: 0.05, status: "current" });
    expect(segments[1]).toMatchObject({ left: 0.95, width: 0.05, status: "upcoming" });
  });

  it("stacks overlapping meetings in rows and leaves separate ones full height", () => {
    const segments = layoutMeetings(
      [
        meeting("A", [10, 0], [11, 0]),
        meeting("B", [10, 30], [11, 30]),
        meeting("C", [10, 45], [11, 15]),
        meeting("D", [11, 0], [12, 0]),
        meeting("E", [15, 0], [16, 0]),
      ],
      day,
      at(9),
    );
    const byTitle = Object.fromEntries(segments.map((s) => [s.event.title, [s.lane, s.lanes]]));
    expect(byTitle).toEqual({ A: [0, 3], B: [1, 3], C: [2, 3], D: [0, 3], E: [0, 1] });
  });
});

describe("nextMeeting", () => {
  const day = workingDay(at(12));
  const events = [
    meeting("Done", [9, 0], [9, 30]),
    meeting("Standup", [15, 0], [15, 15]),
    meeting("Retro", [16, 0], [17, 0]),
    meeting("Tomorrow", [9, 0], [9, 30], { startMs: at(9) + 86_400_000 }),
  ];
  it("is the next one starting today", () => {
    expect(nextMeeting(events, day, at(14, 48))?.title).toBe("Standup");
    expect(nextMeeting(events, day, at(17, 30))).toBeNull();
  });

  it("skips canceled meetings", () => {
    const withCanceled = [meeting("Canceled: Planning", [14, 50], [15, 0]), ...events];
    expect(nextMeeting(withCanceled, day, at(14, 48))?.title).toBe("Standup");
  });
});

describe("currentMeeting", () => {
  it("is the latest-started meeting in progress that is not canceled", () => {
    const events = [
      meeting("Long", [10, 0], [12, 0]),
      meeting("Short", [11, 0], [11, 30]),
      meeting("Cancelled: Later", [11, 10], [11, 40]),
    ];
    expect(currentMeeting(events, at(11, 15))?.title).toBe("Short");
    expect(currentMeeting(events, at(11, 45))?.title).toBe("Long");
    expect(currentMeeting(events, at(12, 30))).toBeNull();
  });
});

describe("isCanceled and hourTicks", () => {
  it("recognises both spellings of a canceled title", () => {
    expect(isCanceled(meeting("Canceled: Sync", [9, 0], [10, 0]))).toBe(true);
    expect(isCanceled(meeting("CANCELLED: Sync", [9, 0], [10, 0]))).toBe(true);
    expect(isCanceled(meeting("Sync about canceled orders", [9, 0], [10, 0]))).toBe(false);
  });

  it("marks each inner hour of the working day", () => {
    const ticks = hourTicks(workingDay(at(12)));
    expect(ticks).toHaveLength(9);
    expect(ticks[0]).toBeCloseTo(0.1);
    expect(ticks[8]).toBeCloseTo(0.9);
  });
});

describe("formatting", () => {
  it("formats remaining time and the clock", () => {
    expect(formatDuration(208 * 60_000)).toBe("3h 28m");
    expect(formatDuration(45 * 60_000)).toBe("45m");
    expect(formatDuration(120 * 60_000)).toBe("2h");
    expect(formatDuration(-5)).toBe("0m");
    expect(clockTime(at(9, 5))).toBe("09:05");
  });

  it("uses the calendar's colour, else a stable palette colour", () => {
    expect(meetingColor(meeting("A", [9, 0], [10, 0], { color: "#1BADF8" }))).toBe("#1BADF8");
    const fallback = meetingColor(meeting("A", [9, 0], [10, 0], { color: "red" }));
    expect(fallback).toMatch(/^#[\da-f]{6}$/);
    expect(meetingColor(meeting("B", [9, 0], [10, 0]))).toBe(fallback);
  });

  it("opens only https join links", () => {
    expect(joinUrl(meeting("A", [9, 0], [10, 0], { url: "https://zoom.us/j/1" }))).toBe(
      "https://zoom.us/j/1",
    );
    expect(joinUrl(meeting("A", [9, 0], [10, 0], { url: "javascript:alert(1)" }))).toBeNull();
    expect(joinUrl(meeting("A", [9, 0], [10, 0], { url: "http://x.test" }))).toBeNull();
    expect(joinUrl(meeting("A", [9, 0], [10, 0]))).toBeNull();
  });
});

describe("filterMeetings", () => {
  const events = [
    meeting("Standup", [9, 0], [9, 15]),
    meeting("Lunch", [12, 0], [13, 0]),
    meeting("Cancelled: Retro", [16, 0], [17, 0]),
  ];
  const none = { showOnly: "", hide: "", hideCanceled: false };

  it("keeps everything with no filter", () => {
    expect(filterMeetings(events, none)).toHaveLength(3);
  });

  it("hides and shows by keyword, ignoring case and spaces around commas", () => {
    expect(filterMeetings(events, { ...none, hide: " LUNCH , focus" }).map((e) => e.title)).toEqual(
      ["Standup", "Cancelled: Retro"],
    );
    expect(filterMeetings(events, { ...none, showOnly: "stand" }).map((e) => e.title)).toEqual([
      "Standup",
    ]);
  });

  it("drops canceled meetings on request", () => {
    expect(filterMeetings(events, { ...none, hideCanceled: true })).toHaveLength(2);
  });
});

describe("workingDay with set hours", () => {
  it("uses the given start and end", () => {
    const day = workingDay(at(12, 0), 8, 17);
    expect(day.start).toBe(at(8));
    expect(day.end).toBe(at(17));
  });
});
