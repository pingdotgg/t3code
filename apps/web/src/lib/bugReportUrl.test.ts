import { describe, expect, it } from "vite-plus/test";

import { buildBugReportUrl } from "./bugReportUrl.ts";

describe("buildBugReportUrl", () => {
  it("drops the oldest log lines until the URL fits", () => {
    const logs = Array.from({ length: 40 }, (_, index) => `${index} ${"x".repeat(300)}`);
    const result = buildBugReportUrl({ title: "t", version: "1.0.0", environment: "web", logs });
    expect(result.url.length).toBeLessThanOrEqual(7_000);
    expect(result.logs.at(-1)).toBe(logs.at(-1));
    expect(result.logs.length).toBeLessThan(40);
    expect(new URL(result.url).searchParams.get("template")).toBe("bug_report.yml");
  });
});
