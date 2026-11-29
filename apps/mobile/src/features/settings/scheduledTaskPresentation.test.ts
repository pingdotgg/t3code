import { describe, expect, it } from "vite-plus/test";

import { formatNextScheduledTaskRun } from "./scheduledTaskPresentation";

describe("formatNextScheduledTaskRun", () => {
  it("names the rounded unit for a run later today", () => {
    const now = new Date(2026, 10, 3, 10, 0, 0).getTime();
    const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
    expect(formatNextScheduledTaskRun(at(59), now, false)).toBe("Next run in 59 minutes");
    expect(formatNextScheduledTaskRun(at(59.5), now, false)).toBe("Next run in 1 hour");
    expect(formatNextScheduledTaskRun(at(150), now, false)).toBe("Next run in 3 hours");
  });

  it("names tomorrow's time on the phone's clock", () => {
    const now = new Date(2026, 10, 3, 10, 0, 0).getTime();
    const tomorrow = new Date(2026, 10, 4, 15, 7, 0).toISOString();
    expect(formatNextScheduledTaskRun(tomorrow, now, true)).toBe("Next run tomorrow at 15:07");
    expect(formatNextScheduledTaskRun(tomorrow, now, false)).toMatch(
      /^Next run tomorrow at 3:07\sPM$/,
    );
  });
});
