import { describe, expect, it } from "vite-plus/test";

import {
  folderMultilineRowLayout,
  insertSidebarRowSpacer,
  MOBILE_DEFAULT_STORED_LAYOUT,
  moveSidebarRowToken,
  newestAgentSidebarRowLayout,
  resolveSidebarRowLayout,
  resolveSidebarRowLines,
  setSidebarRowLineKept,
  setSidebarRowTokenForm,
  SIDEBAR_ROW_ITEMS,
  storedSidebarRowLayout,
  withoutSidebarRowItem,
  type SidebarRowLayout,
} from "./threadRowLayout.ts";

const ids = (tokens: ReadonlyArray<{ id: string }> | null) => tokens?.map((token) => token.id);
const LINES = ["top", "middle", "bottom", "hidden"] as const;
const VISIBLE_LINES = ["top", "middle", "bottom"] as const;

describe("stored thread row layouts", () => {
  it.each([
    {
      name: "unknown ids, junk, and bad forms",
      stored: { top: ["", ":", "bogus", "branch:bogus"] },
    },
  ])("tolerates $name and fills in what it never mentions", ({ stored }) => {
    const layout = resolveSidebarRowLayout(stored);
    const placed = LINES.flatMap((line) => layout[line]).filter((token) => token.id !== "spacer");
    expect(placed.map((token) => token.id).toSorted()).toEqual(
      SIDEBAR_ROW_ITEMS.map((item) => item.id)
        .filter((id) => id !== "spacer")
        .toSorted(),
    );
    expect(layout.hidden.map((token) => token.id)).not.toContain("title");
    expect(layout.keepLines).toEqual([]);
    expect(resolveSidebarRowLayout(storedSidebarRowLayout(layout))).toEqual(layout);
  });
});

// Mulberry32: seeded, so a failure reproduces from its iteration.
function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe.each([
  { name: "web", defaults: undefined },
  { name: "mobile", defaults: MOBILE_DEFAULT_STORED_LAYOUT },
])("$name layout edits", ({ defaults }) => {
  it("keep every item once, the title visible, and survive a save after any edit sequence", () => {
    const next = random(42);
    const pick = <T>(values: ReadonlyArray<T>) => values[Math.floor(next() * values.length)]!;
    for (let run = 0; run < 60; run++) {
      let layout: SidebarRowLayout = resolveSidebarRowLayout({}, defaults);
      for (let step = 0; step < 20; step++) {
        const keys = LINES.flatMap((line) => layout[line].map((token) => token.key));
        const index = pick([0, 1, 3, Number.POSITIVE_INFINITY]);
        layout = pick([
          () => moveSidebarRowToken(layout, pick(keys), pick(LINES), index),
          () => setSidebarRowTokenForm(layout, pick(keys), pick(["wide", "compact"] as const)),
          () => {
            // Both settings screens toggle both lines together.
            const kept = next() < 0.5;
            return setSidebarRowLineKept(
              setSidebarRowLineKept(layout, "middle", kept),
              "bottom",
              kept,
            );
          },
          () => insertSidebarRowSpacer(layout, pick(VISIBLE_LINES), index).layout,
          () => withoutSidebarRowItem(layout, pick(SIDEBAR_ROW_ITEMS).id),
        ])();
        const tokens = LINES.flatMap((line) => layout[line]);
        const keysAfter = tokens.map((token) => token.key);
        expect(new Set(keysAfter).size, `run ${run} step ${step}`).toBe(keysAfter.length);
        expect(tokens.filter((token) => token.id !== "spacer")).toHaveLength(
          SIDEBAR_ROW_ITEMS.length - 1,
        );
        expect(ids(layout.hidden)).not.toContain("title");
        expect(ids(layout.hidden)).not.toContain("spacer");
        const saved = storedSidebarRowLayout(layout, defaults);
        const reloaded = resolveSidebarRowLayout(saved, defaults);
        expect(storedSidebarRowLayout(reloaded, defaults), `run ${run} step ${step}`).toEqual(
          saved,
        );
      }
    }
  });
});

it("takes the newest agent set across servers, and none older than a local edit", () => {
  const config = (setAt: string) => ({
    settings: { defaultSidebarRowLayout: { top: [setAt] }, defaultSidebarRowLayoutSetAt: setAt },
  });
  const configs = ["2026-11-27", "2026-11-29", "2026-11-28"].map(config);
  expect(newestAgentSidebarRowLayout(configs, "")).toEqual({
    layout: { top: ["2026-11-29"] },
    setAt: "2026-11-29",
  });
  expect(newestAgentSidebarRowLayout(configs, "2026-11-29")).toBeNull();
  expect(newestAgentSidebarRowLayout([config("")], "")).toBeNull();
});

describe("folderMultilineRowLayout", () => {
  it("collapses mobile defaults to a single-line title row and a metadata row", () => {
    const mobile = withoutSidebarRowItem(
      resolveSidebarRowLayout({}, MOBILE_DEFAULT_STORED_LAYOUT),
      "terminals",
    );
    const folder = folderMultilineRowLayout(mobile);
    expect(ids(folder.top)).toEqual(["title", "time"]);
    expect(folder.top[0]?.form).toBe("truncate");
    expect(folder.middle).toEqual([]);
    expect(ids(folder.bottom)).toEqual(["environment", "spacer", "pullRequest", "agents"]);
    expect(folder.keepLines).toEqual(["bottom"]);
    expect(ids(folder.hidden)).toContain("projectIcon");
    expect(ids(folder.hidden)).toContain("projectName");
    expect(folderMultilineRowLayout(mobile)).toBe(folder);
  });

  it("merges non-title lines, strips project/time items and stray spacers, and respects Fit mode", () => {
    const custom = resolveSidebarRowLayout({
      top: ["projectIcon", "projectName", "spacer", "branch:wide", "spacer", "time"],
      middle: ["title:wrap", "subagents"],
      bottom: ["spacer", "environment:compact", "spacer", "spacer", "pullRequest", "spacer"],
      hidden: ["terminals", "issues", "agents"],
      keep: [],
    });
    const folder = folderMultilineRowLayout(custom);
    expect(ids(folder.top)).toEqual(["title", "subagents", "time"]);
    expect(folder.top[0]?.form).toBe("truncate");
    expect(folder.middle).toEqual([]);
    expect(ids(folder.bottom)).toEqual([
      "branch",
      "spacer",
      "environment",
      "spacer",
      "pullRequest",
    ]);
    expect(folder.keepLines).toEqual([]);
  });

  it("preserves a spacer separating title-line siblings from trailing time and drops a lone trailing spacer", () => {
    const spaced = resolveSidebarRowLayout({
      top: ["projectIcon", "title:wrap", "subagents", "spacer", "time"],
      bottom: ["branch:wide"],
      hidden: ["projectName", "environment", "terminals", "pullRequest", "issues", "agents"],
      keep: [],
    });
    const folder = folderMultilineRowLayout(spaced);
    expect(ids(folder.top)).toEqual(["title", "subagents", "spacer", "time"]);
    expect(ids(folder.bottom)).toEqual(["branch"]);

    const loneTitleSpaced = resolveSidebarRowLayout({
      top: ["projectIcon", "title:wrap", "spacer", "projectName", "time"],
      bottom: ["branch:wide"],
      hidden: ["environment", "terminals", "pullRequest", "issues", "agents", "subagents"],
      keep: [],
    });
    expect(ids(folderMultilineRowLayout(loneTitleSpaced).top)).toEqual(["title", "time"]);
  });

  it("integrates with resolveSidebarRowLines for Fit, Same-height, and empty-bottom layouts", () => {
    const base = withoutSidebarRowItem(
      resolveSidebarRowLayout({}, MOBILE_DEFAULT_STORED_LAYOUT),
      "terminals",
    );
    const sameHeight = folderMultilineRowLayout(base);
    const sameHeightLines = resolveSidebarRowLines({
      lines: sameHeight,
      titleLine: "top",
      keepLines: sameHeight.keepLines,
      hasContent: (token) => token.id === "title" || token.id === "time" || token.id === "agents",
    });
    expect(ids(sameHeightLines.bottom)).toEqual(["environment", "spacer", "pullRequest", "agents"]);

    const fit = folderMultilineRowLayout({ ...base, keepLines: [] });
    const fitLines = resolveSidebarRowLines({
      lines: fit,
      titleLine: "top",
      keepLines: fit.keepLines,
      hasContent: (token) => token.id === "title" || token.id === "time" || token.id === "agents",
    });
    expect(fitLines.bottom).toBeNull();
    expect(ids(fitLines.top)).toEqual(["title", "time", "agents"]);

    const emptyBottom = folderMultilineRowLayout(
      resolveSidebarRowLayout({
        top: ["projectIcon", "title:truncate", "time"],
        middle: [],
        bottom: [],
        hidden: [
          "projectName",
          "environment",
          "branch",
          "terminals",
          "pullRequest",
          "issues",
          "agents",
          "subagents",
        ],
        keep: ["middle", "bottom"],
      }),
    );
    expect(
      resolveSidebarRowLines({
        lines: emptyBottom,
        titleLine: "top",
        keepLines: emptyBottom.keepLines,
        hasContent: (token) => token.id === "title" || token.id === "time",
      }).bottom,
    ).toBeNull();
  });

  it("keeps time in the trailing top slot even when hidden in card layout", () => {
    const hiddenTime = resolveSidebarRowLayout({
      top: ["projectIcon", "title:truncate"],
      bottom: ["branch:wide"],
      hidden: ["time"],
      keep: [],
    });
    const folder = folderMultilineRowLayout(hiddenTime);
    expect(ids(folder.top)).toEqual(["title", "time"]);
    expect(ids(folder.hidden)).not.toContain("time");
  });
});
