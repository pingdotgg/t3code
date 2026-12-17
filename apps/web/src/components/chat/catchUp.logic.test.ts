import { describe, expect, it } from "vite-plus/test";

import { catchUpText, summarizeCatchUp } from "./catchUp.logic";

const file = (path: string, additions: number, deletions: number) => ({
  path,
  additions,
  deletions,
});

describe("summarizeCatchUp", () => {
  it("counts only checkpoints and check messages after the visit", () => {
    const summary = summarizeCatchUp({
      sinceMs: 100,
      checkpoints: [
        { completedAtMs: 50, files: [file("old.ts", 9, 9)] },
        { completedAtMs: 150, files: [file("a.ts", 3, 1), file("b.ts", 10, 0)] },
        { completedAtMs: 200, files: [file("a.ts", 2, 2)] },
      ],
      messages: [
        { id: "turn-check:r1", createdAtMs: 60 },
        { id: "turn-check:r2", createdAtMs: 160 },
        { id: "m1", createdAtMs: 170 },
      ],
      pending: false,
    });
    expect(summary).toEqual({
      fileCount: 2,
      additions: 15,
      deletions: 3,
      topPaths: ["b.ts", "a.ts"],
      checkFailures: 1,
      pending: false,
    });
  });

  it("is null when nothing changed", () => {
    expect(
      summarizeCatchUp({ sinceMs: 100, checkpoints: [], messages: [], pending: false }),
    ).toBeNull();
  });

  it("reports a pending request alone", () => {
    expect(
      summarizeCatchUp({ sinceMs: 100, checkpoints: [], messages: [], pending: true })?.pending,
    ).toBe(true);
  });
});

describe("catchUpText", () => {
  const summary = {
    fileCount: 3,
    additions: 42,
    deletions: 7,
    topPaths: ["src/a.ts", "src/b.ts"],
    checkFailures: 0,
    pending: false,
  };

  it("says what finished and where", () => {
    expect(catchUpText(summary, "Fix login")).toBe(
      "Biscuit: Fix login finished · 3 files (+42 −7) · src/a.ts, src/b.ts",
    );
  });

  it("says a pending thread needs you", () => {
    expect(catchUpText({ ...summary, pending: true }, "Fix login")).toBe("Fix login needs you");
  });

  it("drops the file part when nothing changed", () => {
    expect(catchUpText({ ...summary, fileCount: 0, topPaths: [] }, "Fix login")).toBe(
      "Biscuit: Fix login finished",
    );
  });
});
