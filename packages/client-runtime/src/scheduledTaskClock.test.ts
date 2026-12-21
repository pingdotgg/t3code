import { describe, expect, it } from "vitest";

import { presentScheduledTaskClock, presentScheduledTaskService } from "./scheduledTaskClock.ts";

const trogon = {
  kind: "trogon",
  owner: "mac",
  connection: "connected",
  unconfirmedTimers: 0,
  unboundTasks: 0,
} as const;

describe("presentScheduledTaskClock", () => {
  it("is quiet for the local clock and a synced scheduler", () => {
    expect(presentScheduledTaskClock({ kind: "local" }).tone).toBe("ok");
    const synced = presentScheduledTaskClock(trogon);
    expect(synced.tone).toBe("ok");
    expect(synced.summary).toBe("Clock: Trogon (mac) · connected");
    expect(presentScheduledTaskService({ ...trogon, connection: "connecting" }).tone).toBe(
      "neutral",
    );
    expect(presentScheduledTaskService(trogon).tone).toBe("neutral");
    expect(
      presentScheduledTaskService({ ...trogon, lastSyncedAt: "2026-12-15T03:00:00Z" }).tone,
    ).toBe("ok");
    expect(presentScheduledTaskService(trogon).configurationAvailable).toBe(false);
  });

  it("warns, with a reason, when timers are missing or the scheduler is unreachable", () => {
    const missing = presentScheduledTaskClock({ ...trogon, unboundTasks: 2 });
    expect(missing.tone).toBe("warning");
    expect(missing.issues).toEqual(["2 enabled tasks have no scheduler timer and will not run."]);
    const down = presentScheduledTaskClock({
      ...trogon,
      connection: "retrying",
      lastError: "Could not connect to the scheduler.",
      unconfirmedTimers: 1,
    });
    expect(down.summary).toBe("Clock: Trogon (mac) · retrying");
    expect(down.issues).toEqual([
      "Cannot reach the scheduler. Retrying every few seconds.",
      "1 timer is not confirmed by the scheduler yet.",
    ]);
  });
});
