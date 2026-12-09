// @effect-diagnostics globalDate:off -- Fixed local calendar dates are the subject under test.
import { describe, expect, it } from "vite-plus/test";

import {
  FIELD,
  RECORD,
  adoRefsIn,
  countPorcelain,
  parseLeftRightCount,
  parseLog,
  parseWorktrees,
  workingDaysBack,
} from "./gitSignals.logic.ts";

describe("workingDaysBack", () => {
  it("counts back over weekends to local midnight", () => {
    // Wednesday 2 Dec 2026, mid-afternoon: two working days back is Monday.
    expect(workingDaysBack(new Date(2026, 11, 2, 15, 30), 2)).toEqual(new Date(2026, 10, 30));
    // Monday 7 Dec: back to Thursday 3 Dec.
    expect(workingDaysBack(new Date(2026, 11, 7, 9), 2)).toEqual(new Date(2026, 11, 3));
    // Sunday 6 Dec: Thursday too.
    expect(workingDaysBack(new Date(2026, 11, 6, 9), 2)).toEqual(new Date(2026, 11, 3));
  });
});

describe("parseLog", () => {
  it("reads records with multi-line bodies and skips noise", () => {
    const text =
      `abc1234${FIELD}2026-12-01T10:00:00+05:30${FIELD}Fix focus AB#12${FIELD}Line one\nLine two\n${RECORD}\n` +
      `def5678${FIELD}2026-12-02T10:00:00+05:30${FIELD}Tidy${FIELD}${RECORD}\n`;
    expect(parseLog(text)).toEqual([
      {
        sha: "abc1234",
        authoredAt: "2026-12-01T10:00:00+05:30",
        subject: "Fix focus AB#12",
        body: "Line one\nLine two",
      },
      { sha: "def5678", authoredAt: "2026-12-02T10:00:00+05:30", subject: "Tidy", body: "" },
    ]);
    expect(parseLog("")).toEqual([]);
  });
});

describe("adoRefsIn", () => {
  it("finds AB# and bare # numbers once each, in order", () => {
    expect(adoRefsIn("AB#1234 fixes #77, see ab#1234 and (#5)")).toEqual(["5", "77", "1234"]);
  });

  it("ignores a # inside a word or an HTML entity", () => {
    expect(adoRefsIn("C#9 and it&#39;s issue#4")).toEqual([]);
  });
});

describe("parseLeftRightCount", () => {
  it("reads behind then ahead, or nothing", () => {
    expect(parseLeftRightCount("3\t5\n")).toEqual({ behind: 3, ahead: 5 });
    expect(parseLeftRightCount("fatal: no upstream")).toBeNull();
  });
});

describe("countPorcelain", () => {
  it("counts listed files", () => {
    expect(countPorcelain(" M a.ts\n?? b.ts\n\n")).toBe(2);
    expect(countPorcelain("")).toBe(0);
  });
});

describe("parseWorktrees", () => {
  it("reads paths and branches, detached without one", () => {
    const text =
      "worktree /repo\nHEAD abc\nbranch refs/heads/main\n\nworktree /repo-wt\nHEAD def\ndetached\n";
    expect(parseWorktrees(text)).toEqual([
      { path: "/repo", branch: "main" },
      { path: "/repo-wt", branch: null },
    ]);
  });
});
