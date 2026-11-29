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
    const tomorrowAfternoon = new Date(2026, 10, 4, 15, 7, 0).toISOString();
    expect(formatNextScheduledTaskRun(tomorrowAfternoon, now, undefined, true)).toMatch(
      /^Next run tomorrow at 15[:.]07$/,
    );
    expect(formatNextScheduledTaskRun(tomorrowAfternoon, now, undefined, false)).toMatch(
      /^Next run tomorrow at 3[:.]07\s?(?:pm|p\.m\.)$/i,
    );
  });
});
