import { expect, it } from "vite-plus/test";

import { isSpentOnceTask } from "./scheduledTaskSpent.ts";

const runAt = "2026-12-05T15:00:00.000Z";
const before = Date.parse("2026-12-04T15:00:00.000Z");
const after = Date.parse("2026-12-06T15:00:00.000Z");
const paused = {
  schedule: { type: "once", runAt } as const,
  nextRunAt: null,
  lastRunStatus: "succeeded",
  enabled: false,
} as const;

it("is spent once its run time has passed and nothing is scheduled", () => {
  expect(isSpentOnceTask(paused, after)).toBe(true);
  // Ran early, then paused: resuming still schedules it until the run time passes.
  expect(isSpentOnceTask(paused, before)).toBe(false);
  expect(isSpentOnceTask({ ...paused, lastRunStatus: "never" }, after)).toBe(true);
});

it("keeps Pause while a run is in progress or a run is scheduled", () => {
  expect(isSpentOnceTask({ ...paused, enabled: true, lastRunStatus: "running" }, after)).toBe(
    false,
  );
  // The server rejects resuming it even mid-run.
  expect(isSpentOnceTask({ ...paused, lastRunStatus: "running" }, after)).toBe(true);
  expect(isSpentOnceTask({ ...paused, nextRunAt: runAt }, after)).toBe(false);
});
