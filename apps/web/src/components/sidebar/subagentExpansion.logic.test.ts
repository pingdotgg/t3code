import { describe, expect, it } from "vite-plus/test";

import {
  expandedSubagentKeys,
  subagentExpansionContext,
  toggledSubagentOverrides,
} from "./subagentExpansion.logic";

type Overrides = ReadonlyMap<string, true | string>;

function press(
  overrides: Overrides,
  forced: ReadonlySet<string>,
  context: string | null,
  key: string,
) {
  const expanded = expandedSubagentKeys(overrides, forced, context);
  return toggledSubagentOverrides(overrides, expanded, forced, context, key);
}

describe("subagent expansion", () => {
  const none: Overrides = new Map();

  it("opens branches the user opened and the forced ones", () => {
    const overrides: Overrides = new Map([["manual", true]]);
    expect(
      [...expandedSubagentKeys(overrides, new Set(["route-parent"]), "route")].toSorted(),
    ).toEqual(["manual", "route-parent"]);
  });

  it("keeps the route's context alone when no filter reveals anything", () => {
    expect(subagentExpansionContext("route", null)).toBe("route");
    expect(subagentExpansionContext(null, null)).toBeNull();
  });

  it("lets the user collapse a branch a filter opened, until the filter changes", () => {
    const forced = new Set(["parent"]);
    const blocked = subagentExpansionContext(null, "blocked:");
    const collapsed = press(none, forced, blocked, "parent");
    expect(expandedSubagentKeys(collapsed, forced, blocked).has("parent")).toBe(false);
    const waiting = subagentExpansionContext(null, "waiting:");
    expect(expandedSubagentKeys(collapsed, forced, waiting).has("parent")).toBe(true);
    const reopened = press(collapsed, forced, blocked, "parent");
    expect(expandedSubagentKeys(reopened, forced, blocked).has("parent")).toBe(true);
  });

  it("collapses a branch that is both on the route and revealed by a filter", () => {
    const forced = new Set(["parent"]);
    const context = subagentExpansionContext("route", "blocked:");
    const collapsed = press(none, forced, context, "parent");
    expect(expandedSubagentKeys(collapsed, forced, context).has("parent")).toBe(false);
  });

  it("forgets a manual open when the user closes a branch nothing forces open", () => {
    const opened = press(none, new Set(), null, "free");
    expect(opened.get("free")).toBe(true);
    expect(press(opened, new Set(), null, "free").has("free")).toBe(false);
  });
});
