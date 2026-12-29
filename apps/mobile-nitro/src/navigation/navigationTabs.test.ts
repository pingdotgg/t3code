import { describe, expect, it } from "@effect/vitest";

import {
  DEFAULT_NAVIGATION_TAB_CAPACITY,
  enabledNavigationTabs,
  NAVIGATION_TAB_ORDER,
  overflowNavigationTabs,
  resolveHiddenNavigationTabs,
  resolveNavigationTabOrder,
  toggleNavigationTabVisibility,
  unavailableNavigationTabs,
  visibleNavigationTabs,
} from "./navigationTabs.ts";

describe("navigationTabs", () => {
  it("defaults to Chats, Messaging, Bots in the bar and the rest in Settings overflow", () => {
    expect(resolveNavigationTabOrder(undefined)).toEqual(NAVIGATION_TAB_ORDER);
    expect(visibleNavigationTabs(undefined, undefined, DEFAULT_NAVIGATION_TAB_CAPACITY)).toEqual([
      "threads",
      "messaging",
      "bots",
    ]);
    expect(overflowNavigationTabs(undefined, undefined, DEFAULT_NAVIGATION_TAB_CAPACITY)).toEqual([
      "pullRequests",
      "usage",
      "issues",
    ]);
  });

  it("leaves Ping and Bots out until the person has them", () => {
    expect(visibleNavigationTabs([], unavailableNavigationTabs([], []))).toEqual([
      "threads",
      "pullRequests",
      "usage",
    ]);
    expect(visibleNavigationTabs([], unavailableNavigationTabs(["usage"], ["messaging"]))).toEqual([
      "threads",
      "messaging",
      "pullRequests",
    ]);
  });

  it("completes partial or unknown saved orders without duplicates", () => {
    expect(resolveNavigationTabOrder(["issues", "unknown", "threads", "issues"])).toEqual([
      "issues",
      "threads",
      "messaging",
      "bots",
      "pullRequests",
      "usage",
    ]);
  });

  it("toggles visibility and promotes overflow tabs into the bar", () => {
    const hidden = toggleNavigationTabVisibility([], "bots");
    expect(resolveHiddenNavigationTabs(hidden)).toEqual(["bots"]);
    expect(enabledNavigationTabs(NAVIGATION_TAB_ORDER, hidden)).toEqual([
      "threads",
      "messaging",
      "pullRequests",
      "usage",
      "issues",
    ]);
    expect(visibleNavigationTabs(NAVIGATION_TAB_ORDER, hidden)).toEqual([
      "threads",
      "messaging",
      "pullRequests",
    ]);
    expect(overflowNavigationTabs(NAVIGATION_TAB_ORDER, hidden)).toEqual(["usage", "issues"]);
    expect(toggleNavigationTabVisibility(hidden, "bots")).toEqual([]);
  });
});
