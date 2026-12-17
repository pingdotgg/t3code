import { describe, expect, it } from "vite-plus/test";

import {
  countViewedFiles,
  isFileViewed,
  revertFileViewedOverlay,
  settleFileViewedOverlay,
  toFileViewedStates,
} from "./pullRequestFilesViewed.logic";
const NOTHING_PENDING: ReadonlySet<string> = new Set();
const NOTHING_ANSWERED: ReadonlySet<string> = new Set();

const states = toFileViewedStates({
  files: [
    { path: "a.ts", state: "viewed" },
    { path: "b.ts", state: "unviewed" },
    { path: "c.ts", state: "dismissed" },
  ],
  truncated: false,
});

describe("isFileViewed", () => {
  it("shows the press ahead of the host's answer", () => {
    const overlay = new Map([
      ["a.ts", false],
      ["b.ts", true],
      ["unloaded.ts", true],
    ]);
    expect(isFileViewed("b.ts", states, overlay)).toBe(true);
    expect(isFileViewed("a.ts", states, overlay)).toBe(false);
    expect(countViewedFiles(states, overlay)).toBe(2);
  });
});

describe("settleFileViewedOverlay", () => {
  it("drops a press the host has caught up on", () => {
    const settled = settleFileViewedOverlay(
      new Map([["a.ts", true]]),
      states,
      NOTHING_PENDING,
      NOTHING_ANSWERED,
    );
    expect(settled.size).toBe(0);
  });

  it("keeps a press the host cannot have heard yet", () => {
    const overlay = new Map([["a.ts", false]]);
    const settled = settleFileViewedOverlay(overlay, states, new Set(["a.ts"]), NOTHING_ANSWERED);
    expect(settled).toBe(overlay);
    expect(settled.get("a.ts")).toBe(false);
  });

  it("settles only answered paths without changing the previous overlay", () => {
    const overlay = new Map([
      ["a.ts", false],
      ["b.ts", true],
    ]);
    const settled = settleFileViewedOverlay(overlay, states, new Set(["b.ts"]), new Set(["a.ts"]));
    expect([...settled]).toEqual([["b.ts", true]]);
    expect(overlay.size).toBe(2);
  });
});

describe("revertFileViewedOverlay", () => {
  const batch = [
    { path: "a.ts", viewed: true },
    { path: "b.ts", viewed: false },
  ];
  const both = new Set(["a.ts", "b.ts"]);

  it("puts the checkbox back to the host's answer for everything the request answers for", () => {
    const overlay = new Map([
      ["a.ts", true],
      ["b.ts", false],
    ]);
    expect(revertFileViewedOverlay(overlay, batch, both).size).toBe(0);
  });
});
