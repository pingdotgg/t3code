import type { ProviderTaskAnalyticsTask } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { deriveBobalytics } from "./bobalytics.logic.ts";

// New York is four hours behind UTC here, and its clocks moved forward on March 8.
const TIME_ZONE = "America/New_York";

function task(
  id: string,
  workspace: string,
  updatedAt: string,
  cost: number,
  turns: number,
): ProviderTaskAnalyticsTask {
  return {
    id,
    title: id,
    workspace,
    mode: null,
    model: null,
    origin: "t3",
    createdAt: Date.parse(updatedAt),
    updatedAt: Date.parse(updatedAt),
    cost,
    contextTokens: 0,
    contextWindow: null,
    turns,
    replies: turns,
    toolCalls: 0,
    toolMs: 0,
    failed: false,
  };
}

const report = {
  generatedAt: Date.parse("2026-03-10T16:30:00Z"),
  spend: [
    // 23:00 on March 9 in New York, though already March 10 in UTC.
    { hour: Date.parse("2026-03-10T03:00:00Z"), cost: 1, replies: 1 },
    { hour: Date.parse("2026-03-10T04:00:00Z"), cost: 2, replies: 2 },
    // Half an hour older than the 24-hour window.
    { hour: Date.parse("2026-03-09T16:00:00Z"), cost: 4, replies: 1 },
    { hour: Date.parse("2026-02-20T12:00:00Z"), cost: 8, replies: 3 },
  ],
  tasks: [
    task("old", "/srv/beta", "2026-02-20T12:30:00Z", 4, 5),
    task("yesterday", "/home/dev/alpha", "2026-03-09T16:10:00Z", 1, 1),
    task("today", "/home/dev/alpha", "2026-03-10T15:00:00Z", 3, 2),
  ],
};

describe("deriveBobalytics", () => {
  it("counts the past 24 hours by clock hour", () => {
    const view = deriveBobalytics(report, "24h", TIME_ZONE);

    expect(view.columns).toHaveLength(24);
    expect(view.columns.at(-1)?.period).toBe("2026-03-10T16:00:00.000Z");
    expect(view.columns.filter((column) => column.cost > 0)).toEqual([
      { period: "2026-03-10T03:00:00.000Z", cost: 1, replies: 1 },
      { period: "2026-03-10T04:00:00.000Z", cost: 2, replies: 2 },
    ]);
    expect(view.summary).toMatchObject({ cost: 3, replies: 3, tasks: 1, turns: 2 });
    expect(view.tasks.map((entry) => entry.id)).toEqual(["today"]);
  });

  it("buckets spend by the viewer's calendar day and rolls tasks up by folder", () => {
    const view = deriveBobalytics(report, "7d", TIME_ZONE);

    expect(view.window.periods).toEqual([
      "2026-03-04",
      "2026-03-05",
      "2026-03-06",
      "2026-03-07",
      "2026-03-08",
      "2026-03-09",
      "2026-03-10",
    ]);
    expect(view.columns.slice(-2)).toEqual([
      { period: "2026-03-09", cost: 5, replies: 2 },
      { period: "2026-03-10", cost: 2, replies: 2 },
    ]);
    expect(view.summary).toMatchObject({ cost: 7, tasks: 2, turns: 3 });
    expect(view.tasks.map((entry) => entry.id)).toEqual(["today", "yesterday"]);
    expect(view.projects).toEqual([
      { workspace: "/home/dev/alpha", name: "alpha", tasks: 2, turns: 3, cost: 4, share: 1 },
    ]);
  });

  it("reaches back to the oldest record for the whole history", () => {
    const view = deriveBobalytics(report, "all", TIME_ZONE);

    expect(view.window.periods[0]).toBe("2026-02-20");
    expect(view.window.periods.at(-1)).toBe("2026-03-10");
    expect(view.summary).toMatchObject({ cost: 15, tasks: 3 });
    expect(view.projects.map((project) => [project.name, project.share])).toEqual([
      ["alpha", 0.5],
      ["beta", 0.5],
    ]);
  });
});
