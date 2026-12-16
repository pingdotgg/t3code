import { describe, expect, it } from "vite-plus/test";

import {
  insertSidebarRowSpacer,
  MOBILE_DEFAULT_STORED_LAYOUT,
  moveSidebarRowToken,
  resolveFolderSidebarRowLayout,
  newestAgentSidebarRowLayout,
  resolveSidebarRowLayout,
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

describe("resolveFolderSidebarRowLayout", () => {
  it("hides project tokens from mobile's default layout while preserving title wrap, bottom items, and keepLines", () => {
    const mobileDefault = withoutSidebarRowItem(
      resolveSidebarRowLayout({}, MOBILE_DEFAULT_STORED_LAYOUT),
      "terminals",
    );
    const folderLayout = resolveFolderSidebarRowLayout(mobileDefault);
    expect(ids(folderLayout.top)).toEqual(["title", "time"]);
    expect(folderLayout.top[0]?.form).toBe("wrap");
    expect(ids(folderLayout.middle)).toEqual([]);
    expect(ids(folderLayout.bottom)).toEqual(["environment", "spacer", "pullRequest", "agents"]);
    expect(ids(folderLayout.hidden)).toContain("projectIcon");
    expect(ids(folderLayout.hidden)).toContain("projectName");
    expect(folderLayout.keepLines).toEqual(["middle", "bottom"]);
  });

  it("promotes the middle line when removing project tokens leaves only time and spacer on top", () => {
    const webDefault = resolveSidebarRowLayout({});
    const folderLayout = resolveFolderSidebarRowLayout(webDefault);
    expect(ids(folderLayout.top)).toEqual(["title", "time"]);
    expect(ids(folderLayout.middle)).toEqual([]);
    expect(ids(folderLayout.bottom)).toEqual([
      "environment",
      "spacer",
      "terminals",
      "subagents",
      "pullRequest",
      "issues",
      "agents",
    ]);
    expect(ids(folderLayout.hidden)).toContain("projectIcon");
    expect(ids(folderLayout.hidden)).toContain("projectName");
  });

  it("preserves custom three-line layouts and removes trailing spacers left by removed project items", () => {
    const custom = resolveSidebarRowLayout(
      {
        top: ["title:truncate", "spacer", "projectIcon"],
        middle: ["branch:compact"],
        bottom: ["projectName", "spacer", "agents", "time"],
        hidden: ["environment:wide", "pullRequest", "terminals", "subagents", "issues"],
        keep: [],
      },
      MOBILE_DEFAULT_STORED_LAYOUT,
    );
    const folderLayout = resolveFolderSidebarRowLayout(custom);
    expect(ids(folderLayout.top)).toEqual(["title"]);
    expect(folderLayout.top[0]?.form).toBe("truncate");
    expect(ids(folderLayout.middle)).toEqual(["branch"]);
    expect(folderLayout.middle[0]?.form).toBe("compact");
    expect(ids(folderLayout.bottom)).toEqual(["spacer", "agents", "time"]);
    expect(folderLayout.keepLines).toEqual([]);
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
