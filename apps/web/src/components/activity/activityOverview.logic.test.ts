import { describe, expect, it } from "vite-plus/test";

import type { ActivityItem } from "./activityOverview.logic";
import {
  activityHeaderSegments,
  activityTone,
  buildActivityOverview,
  canStopActivity,
  countActivities,
  formatActivityElapsed,
  formatActivityHeader,
  isActiveActivityStatus,
  isFinishedActivityStatus,
} from "./activityOverview.logic";

function item(overrides: Partial<ActivityItem> & Pick<ActivityItem, "id">): ActivityItem {
  return {
    kind: "subagent",
    title: overrides.id,
    status: "running",
    startedAtMs: 0,
    ...overrides,
  };
}

describe("buildActivityOverview", () => {
  it("puts active work first by status then age, and finished work under Previous by recency", () => {
    const overview = buildActivityOverview([
      item({ id: "scheduled", kind: "scheduled_task", status: "scheduled", startedAtMs: 40 }),
      item({ id: "done", status: "completed", startedAtMs: 10, finishedAtMs: 50 }),
      item({ id: "queued", kind: "queued_message", status: "queued", startedAtMs: 20 }),
      item({ id: "failed", kind: "command", status: "failed", startedAtMs: 5, finishedAtMs: 30 }),
      item({ id: "waiting", kind: "monitor", status: "waiting", startedAtMs: 30 }),
      item({ id: "running", startedAtMs: 10 }),
    ]);

    expect(overview.active.map(({ id }) => id)).toEqual([
      "running",
      "waiting",
      "queued",
      "scheduled",
    ]);
    expect(overview.previous.map(({ id }) => id)).toEqual(["done", "failed"]);
    expect(overview.counts).toMatchObject({ active: 4, previous: 2 });
  });

  it("sorts equal statuses by oldest start so long-running work surfaces first", () => {
    const overview = buildActivityOverview([
      item({ id: "new", startedAtMs: 200 }),
      item({ id: "old", startedAtMs: 100 }),
      item({ id: "unknown", startedAtMs: null }),
    ]);
    expect(overview.active.map(({ id }) => id)).toEqual(["old", "new", "unknown"]);
  });
});

describe("activity headers", () => {
  it("drops a lone kind so one running subagent reads as one running item", () => {
    expect(formatActivityHeader([item({ id: "a" })])).toBe("1 running");
    expect(activityHeaderSegments([item({ id: "a" })])).toEqual([
      { key: "running", count: 1, group: "status" },
    ]);
  });

  it("counts statuses first, then each kind when more than one kind is active", () => {
    const active = [
      item({ id: "agent", startedAtMs: 1 }),
      item({ id: "cmd-1", kind: "command", status: "queued", startedAtMs: 2 }),
      item({ id: "cmd-2", kind: "command", status: "queued", startedAtMs: 3 }),
    ];
    expect(formatActivityHeader(active)).toBe(
      "1 running · 2 queued · 1 subagent · 2 commands",
    );
    expect(formatActivityHeader([])).toBe("");
  });

  it("lets the caller localize each segment without rebuilding the counts", () => {
    const active = [item({ id: "a" }), item({ id: "b", kind: "command", startedAtMs: 1 })];
    expect(formatActivityHeader(active, (key, count) => `${key}:${count}`)).toBe(
      "running:2 · subagent:1 · command:1",
    );
  });
});

describe("formatActivityElapsed", () => {
  it("formats seconds, minutes and hours like the timeline", () => {
    expect(formatActivityElapsed(item({ id: "a" }), 9_000)).toBe("9s");
    expect(formatActivityElapsed(item({ id: "a" }), 72_000)).toBe("1m 12s");
    expect(formatActivityElapsed(item({ id: "a" }), 3_600_000)).toBe("1h 00m");
  });

  it("uses the finish time for Previous rows and tolerates missing times", () => {
    expect(
      formatActivityElapsed(
        item({ id: "a", status: "completed", finishedAtMs: 65_000 }),
        999_000,
      ),
    ).toBe("1m 05s");
    expect(formatActivityElapsed(item({ id: "a", status: "completed" }), 999_000)).toBe("");
    expect(formatActivityElapsed(item({ id: "a", startedAtMs: null }), 999_000)).toBe("");
    expect(formatActivityElapsed(item({ id: "a", startedAtMs: 100 }), 0)).toBe("0s");
  });
});

describe("activity status presentation", () => {
  it("treats idle as finished, and queued and scheduled as active", () => {
    expect(isFinishedActivityStatus("idle")).toBe(true);
    expect(isFinishedActivityStatus("completed")).toBe(true);
    expect(isActiveActivityStatus("queued")).toBe(true);
    expect(isActiveActivityStatus("scheduled")).toBe(true);
    expect(canStopActivity(item({ id: "a" }))).toBe(true);
    expect(canStopActivity(item({ id: "b", status: "completed" }))).toBe(false);
  });

  it("maps tones without a numeric confidence score", () => {
    expect(activityTone("running")).toBe("info");
    expect(activityTone("waiting")).toBe("warning");
    expect(activityTone("failed")).toBe("error");
    expect(activityTone("completed")).toBe("success");
    expect(activityTone("scheduled")).toBe("muted");
  });

  it("counts every kind and status, including finished rows", () => {
    const counts = countActivities([
      item({ id: "a" }),
      item({ id: "b", kind: "delegate", status: "idle" }),
      item({ id: "c", kind: "monitor", status: "waiting" }),
    ]);
    expect(counts.active).toBe(2);
    expect(counts.previous).toBe(1);
    expect(counts.kinds).toMatchObject({ subagent: 1, delegate: 1, monitor: 1 });
    expect(counts.statuses).toMatchObject({ running: 1, idle: 1, waiting: 1 });
  });
});
