import { expect, it } from "vite-plus/test";

import { isSpentOnceTask } from "./scheduledTaskSpent.ts";

it("is spent only once it ran at or after its current run time", () => {
  const runAt = "2026-12-05T15:00:00.000Z";
  const once = { schedule: { type: "once", runAt } as const, nextRunAt: null };
  expect(isSpentOnceTask({ ...once, lastRunAt: runAt })).toBe(true);
  // Ran early, or edited to a later time, then paused: re-enabling still schedules it.
  expect(isSpentOnceTask({ ...once, lastRunAt: "2026-12-01T15:00:00.000Z" })).toBe(false);
  expect(isSpentOnceTask({ ...once, lastRunAt: null })).toBe(false);
});
