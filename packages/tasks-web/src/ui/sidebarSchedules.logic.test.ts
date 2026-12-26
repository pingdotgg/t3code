import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { describe, expect, it } from "vite-plus/test";

import {
  buildPresetSchedule,
  deriveScheduleTitle,
  isActionableFailedSchedule,
  isFinishedOnceSchedule,
  sortSidebarSchedules,
} from "./sidebarSchedules.logic.ts";

describe("sidebarSchedules.logic", () => {
  it("builds valid schedules for every quick-add preset", () => {
    const now = new Date("2026-12-01T00:00:00.000Z");

    const later = buildPresetSchedule("later", now);
    expect(later.enabled).toBe(false);
    expect(later.schedule.type).toBe("once");

    const in1h = buildPresetSchedule("in_1h", now);
    expect(in1h.enabled).toBe(true);
    expect(in1h.schedule).toEqual({
      type: "once",
      runAt: "2026-12-01T01:00:00.000Z",
    });

    const tomorrow = buildPresetSchedule("tomorrow_9am", now);
    expect(tomorrow.enabled).toBe(true);
    expect(tomorrow.schedule.type).toBe("once");

    const daily = buildPresetSchedule("daily_9am", now);
    expect(daily).toEqual({
      enabled: true,
      schedule: { type: "fixed_time", timeOfDay: "09:00" },
    });

    const hourly = buildPresetSchedule("hourly", now);
    expect(hourly).toEqual({
      enabled: true,
      schedule: { type: "interval", everyMs: 3_600_000 },
    });
  });

  it("derives a concise title from multi-line or long prompt text", () => {
    expect(deriveScheduleTitle("  Check unpushed branches  ")).toBe("Check unpushed branches");
    expect(deriveScheduleTitle("\nFirst line\nSecond line details")).toBe("First line");
    const longTitle = deriveScheduleTitle("a".repeat(80), 20);
    expect(longTitle.length).toBeLessThanOrEqual(20);
    expect(longTitle.endsWith("…")).toBe(true);
  });

  it("sorts running, failed, active (soonest next), and paused schedules", () => {
    const makeTask = (overrides: Partial<ScheduledTask>): ScheduledTask =>
      ({
        id: "t-1",
        title: "Task",
        prompt: "Run check",
        enabled: true,
        schedule: { type: "interval", everyMs: 3_600_000 },
        projectId: "proj-1",
        threadId: null,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: "claude", model: "claude-sonnet" },
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "web",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
        nextRunAt: null,
        lastRunAt: null,
        lastRunStatus: "never",
        lastRunError: null,
        runCount: 0,
        ...overrides,
      }) as ScheduledTask;

    const paused = makeTask({
      id: "paused" as ScheduledTask["id"],
      enabled: false,
      updatedAt: "2026-12-01T03:00:00.000Z",
    });
    const activeLater = makeTask({
      id: "active-later" as ScheduledTask["id"],
      enabled: true,
      nextRunAt: "2026-12-01T09:00:00.000Z",
    });
    const activeSoon = makeTask({
      id: "active-soon" as ScheduledTask["id"],
      enabled: true,
      nextRunAt: "2026-12-01T02:00:00.000Z",
    });
    const failed = makeTask({
      id: "failed" as ScheduledTask["id"],
      lastRunStatus: "failed",
    });
    const running = makeTask({
      id: "running" as ScheduledTask["id"],
      lastRunStatus: "running",
    });

    const finished = makeTask({
      id: "finished" as ScheduledTask["id"],
      schedule: { type: "once", runAt: "2026-11-16T09:05:00.000Z" },
      lastRunAt: "2026-11-16T09:05:00.000Z",
      lastRunStatus: "succeeded",
    });
    expect(isFinishedOnceSchedule(finished)).toBe(true);
    expect(isFinishedOnceSchedule(activeSoon)).toBe(false);

    const sorted = sortSidebarSchedules([
      finished,
      paused,
      activeLater,
      activeSoon,
      failed,
      running,
    ]);
    expect(sorted.map((task) => task.id)).toEqual([
      "running",
      "failed",
      "active-soon",
      "active-later",
      "finished",
      "paused",
    ]);
  });

  it("excludes settled, archived, disabled, or stale (>24h) failed schedules from Needs you", () => {
    const nowMs = Date.parse("2026-12-01T12:00:00.000Z");
    const recentFail = {
      enabled: true,
      lastRunStatus: "failed" as const,
      lastRunAt: "2026-12-01T10:00:00.000Z",
    };
    const staleFail = {
      enabled: true,
      lastRunStatus: "failed" as const,
      lastRunAt: "2026-11-19T10:00:00.000Z",
    };

    expect(isActionableFailedSchedule(recentFail, null, nowMs)).toBe(true);
    expect(
      isActionableFailedSchedule(recentFail, { settledAt: null, archivedAt: null }, nowMs),
    ).toBe(true);
    expect(
      isActionableFailedSchedule(
        recentFail,
        { settledAt: "2026-12-01T11:00:00.000Z", archivedAt: null },
        nowMs,
      ),
    ).toBe(false);
    expect(
      isActionableFailedSchedule(
        recentFail,
        { settledAt: null, archivedAt: "2026-12-01T11:00:00.000Z" },
        nowMs,
      ),
    ).toBe(false);
    expect(isActionableFailedSchedule({ ...recentFail, enabled: false }, null, nowMs)).toBe(false);
    expect(isActionableFailedSchedule(staleFail, null, nowMs)).toBe(false);
  });
});
