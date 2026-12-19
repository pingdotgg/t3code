import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { previewThreadGroupDifferences, previewThreads } from "./threadRowPreviewThreads.ts";
import {
  editMobileRowLayout,
  insertSidebarRowSpacer,
  MOBILE_DEFAULT_STORED_LAYOUT,
  mobileRowEditorLayout,
  mobileThreadRowLayouts,
  moveSidebarRowToken,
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

it("inherits mobile rows, keeps an override through compact mode and resets only the chosen layout", () => {
  const samples = previewThreads({
    environmentId: EnvironmentId.make("local"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    now: 0,
    random: null,
  });
  const outline = {
    heading: null,
    color: undefined,
    differences: previewThreadGroupDifferences(samples, false)!,
  };
  const now = "2026-12-01T00:00:00Z";
  const preferences = {
    threadRowLayout: {
      top: ["title:wrap"],
      bottom: ["spacer", "time"],
      hidden: ["projectIcon", "environment", "agents", "pullRequest"],
    },
    threadRowLayoutSetAt: now,
  };
  const regular = mobileThreadRowLayouts(preferences.threadRowLayout, null, true);
  expect(regular.layoutFor(outline)).toBe(regular.rowLayout);
  expect(ids(regular.rowLayout.bottom)).toEqual(["spacer", "time"]);
  const patch = editMobileRowLayout(
    preferences,
    true,
    (layout) => moveSidebarRowToken(layout, "time", "top", 1),
    now,
  );
  expect(patch).not.toHaveProperty("threadRowLayoutSetAt");
  const saved = { ...preferences, ...patch };
  const rows = mobileThreadRowLayouts(saved.threadRowLayout, saved.groupedThreadRowLayout, true);
  expect(ids(rows.layoutFor(outline).top)).toEqual(["title", "time"]);
  expect(rows.layoutFor(undefined)).toEqual(regular.rowLayout);
  const compact = mobileThreadRowLayouts(
    saved.threadRowLayout,
    saved.groupedThreadRowLayout,
    false,
  );
  expect(compact.layoutFor(outline)).toBe(outline.differences.layout);
  const reset = editMobileRowLayout(saved, true, null, now);
  expect(mobileRowEditorLayout({ ...saved, ...reset }, true)).toEqual(
    mobileRowEditorLayout(preferences, false),
  );
  const clearRegular = editMobileRowLayout(saved, false, null, now);
  expect(mobileRowEditorLayout({ ...saved, ...clearRegular }, true)).toEqual(
    mobileRowEditorLayout(saved, true),
  );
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
