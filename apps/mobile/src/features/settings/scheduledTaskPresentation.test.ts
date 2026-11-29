import { describe, expect, it } from "vite-plus/test";

import { formatNextScheduledTaskRun } from "./scheduledTaskPresentation";

describe("formatNextScheduledTaskRun", () => {
  it("names the rounded unit for a run later today", () => {
    const now = new Date(2026, 10, 3, 10, 0, 0).getTime();
    const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
    expect(formatNextScheduledTaskRun(at(59), now)).toBe("Next run in 59 minutes");
    expect(formatNextScheduledTaskRun(at(59.5), now)).toBe("Next run in 1 hour");
    expect(formatNextScheduledTaskRun(at(150), now)).toBe("Next run in 3 hours");
  });

  it("formats future-day run times with the given 24-hour clock preference", () => {
    const now = new Date(2026, 10, 3, 10, 0, 0).getTime();
    const tomorrowAfternoon = new Date(2026, 10, 4, 15, 7, 0);
    const expected24 = tomorrowAfternoon.toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
      hourCycle: "h23",
    });
    const expected12 = tomorrowAfternoon.toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
      hourCycle: "h12",
    });
    expect(formatNextScheduledTaskRun(tomorrowAfternoon.toISOString(), now, undefined, true)).toBe(
      `Next run tomorrow at ${expected24}`,
    );
    expect(formatNextScheduledTaskRun(tomorrowAfternoon.toISOString(), now, undefined, false)).toBe(
      `Next run tomorrow at ${expected12}`,
    );
  });
});
