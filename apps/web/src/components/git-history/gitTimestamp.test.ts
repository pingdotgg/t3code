import { describe, expect, it } from "vite-plus/test";
import {
  formatGitCommitTimestamp,
  formatGitCommitTimestampTooltip,
  formatGitExactSecondTimestamp,
} from "./gitTimestamp";

describe("gitTimestamp", () => {
  it("formats tabular YYYY-MM-DD HH:mm in 24-hour and 12-hour modes", () => {
    const sample = new Date(2026, 2, 7, 22, 5, 9).toISOString();
    expect(
      formatGitCommitTimestamp(sample, {
        timestampFormat: "24-hour",
        smartDate: false,
      }),
    ).toBe("2026-03-07 22:05");
    expect(
      formatGitCommitTimestamp(sample, {
        timestampFormat: "12-hour",
        smartDate: false,
      }),
    ).toBe("2026-03-07 10:05 PM");
  });

  it("formats GoLand smart dates for Today and Yesterday and falls back to YYYY-MM-DD HH:mm", () => {
    const now = new Date(2026, 5, 15, 18, 30, 0).getTime();
    const todayIso = new Date(2026, 5, 15, 9, 15, 42).toISOString();
    const yesterdayIso = new Date(2026, 5, 14, 23, 55, 12).toISOString();
    const olderIso = new Date(2026, 5, 10, 8, 4, 0).toISOString();

    expect(
      formatGitCommitTimestamp(todayIso, {
        timestampFormat: "24-hour",
        smartDate: true,
        nowMs: now,
      }),
    ).toBe("Today 09:15");
    expect(
      formatGitCommitTimestamp(yesterdayIso, {
        timestampFormat: "24-hour",
        smartDate: true,
        nowMs: now,
      }),
    ).toBe("Yesterday 23:55");
    expect(
      formatGitCommitTimestamp(olderIso, {
        timestampFormat: "24-hour",
        smartDate: true,
        nowMs: now,
      }),
    ).toBe("2026-06-10 08:04");
  });

  it("formats exact second-precision timestamps and Author/Committer tooltips", () => {
    const authoredAt = new Date(2026, 0, 2, 8, 9, 10).toISOString();
    const committedAt = new Date(2026, 0, 2, 14, 30, 45).toISOString();
    expect(formatGitExactSecondTimestamp(authoredAt, "24-hour")).toBe("2026-01-02 08:09:10");

    const tooltip = formatGitCommitTimestampTooltip(
      {
        author: "Ada Lovelace",
        authorEmail: "ada@example.test",
        authoredAt,
        committer: "Grace Hopper",
        committerEmail: "grace@example.test",
        committedAt,
      },
      "24-hour",
    );
    expect(tooltip).toContain("Ada Lovelace <ada@example.test> · 2026-01-02 08:09:10");
    expect(tooltip).toContain("Grace Hopper <grace@example.test> · 2026-01-02 14:30:45");
  });
});
