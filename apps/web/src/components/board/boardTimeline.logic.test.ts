import { describe, expect, it } from "vite-plus/test";

import {
  actualSpan,
  addDays,
  daysBetween,
  draggedSpan,
  placeSpan,
  planSpan,
  timelineWindow,
  weekStart,
} from "./boardTimeline.logic";

describe("timeline dates", () => {
  it("counts calendar days across months and years", () => {
    expect(addDays("2026-12-30", 3)).toBe("2027-01-02");
    expect(daysBetween("2026-11-27", "2026-12-01")).toBe(4);
    // 2026-11-27 is a Friday.
    expect(weekStart("2026-11-27")).toBe("2026-11-23");
    expect(weekStart("2026-11-23")).toBe("2026-11-23");
  });

  it("opens on the week before this one and moves by whole windows", () => {
    expect(timelineWindow("week", "2026-11-27", 0)).toEqual({ start: "2026-11-16", days: 42 });
    expect(timelineWindow("week", "2026-11-27", 1).start).toBe("2026-12-28");
  });

  it("spans a plan from start to due, or one day when only one is set", () => {
    expect(planSpan({ startDate: "2026-11-20", dueDate: "2026-11-25" })).toEqual({
      start: "2026-11-20",
      end: "2026-11-25",
    });
    expect(planSpan({ startDate: null, dueDate: "2026-11-25" })).toEqual({
      start: "2026-11-25",
      end: "2026-11-25",
    });
    expect(planSpan({ startDate: null, dueDate: null })).toBeNull();
  });

  it("draws what happened up to today while it runs", () => {
    const started = new Date(2026, 10, 24, 10).toISOString();
    expect(
      actualSpan({ startedAt: started, completedAt: null, column: "doing" }, "2026-11-27"),
    ).toEqual({ start: "2026-11-24", end: "2026-11-27" });
    expect(
      actualSpan({ startedAt: null, completedAt: null, column: "todo" }, "2026-11-27"),
    ).toBeNull();
  });

  it("clips a span to the window", () => {
    const window = { start: "2026-11-16", days: 42 };
    expect(placeSpan({ start: "2026-11-10", end: "2026-11-18" }, window)).toEqual({
      from: 0,
      length: 3,
      clippedStart: true,
      clippedEnd: false,
    });
    expect(placeSpan({ start: "2027-02-01", end: "2027-02-03" }, window)).toBeNull();
  });

  it("moves both ends, or one edge without crossing the other", () => {
    const span = { start: "2026-11-20", end: "2026-11-25" };
    expect(draggedSpan(span, "move", 2)).toEqual({ start: "2026-11-22", end: "2026-11-27" });
    expect(draggedSpan(span, "end", -9)).toEqual({ start: "2026-11-20", end: "2026-11-20" });
    expect(draggedSpan(span, "start", 1)).toEqual({ start: "2026-11-21", end: "2026-11-25" });
  });
});
