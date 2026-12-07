import { describe, expect, it } from "vite-plus/test";

import { formatScheduledTaskLastRun } from "./scheduledTaskPresentation";

describe("formatScheduledTaskLastRun", () => {
  it("shows the last observed outcome without inventing a timestamp", () => {
    expect(formatScheduledTaskLastRun({ lastRunStatus: "never", lastRunAt: null }, "en-US")).toBe(
      "Never run",
    );
    expect(formatScheduledTaskLastRun({ lastRunStatus: "running", lastRunAt: null }, "en-US")).toBe(
      "Last run: Running",
    );
    expect(
      formatScheduledTaskLastRun({ lastRunStatus: "failed", lastRunAt: "invalid" }, "en-US"),
    ).toBe("Last run: Failed");
  });

  it("shows a dated completion when an actual run timestamp is available", () => {
    const lastRunAt = new Date(2026, 10, 3, 10, 0, 0).toISOString();
    expect(
      formatScheduledTaskLastRun({ lastRunStatus: "succeeded", lastRunAt }, "en-US"),
    ).toContain("Last run: Succeeded");
  });
});
