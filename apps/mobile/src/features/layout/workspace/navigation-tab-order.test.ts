import { describe, expect, it } from "vite-plus/test";
import {
  BOTTOM_ROW_TABS,
  overflowNavigationTabs,
  selectedNavigationTab,
  visibleNavigationTabs,
} from "./navigation-tab-order";

describe("navigation tab order", () => {
  it("puts only the bottom-row destinations in the bar", () => {
    expect(visibleNavigationTabs()).toEqual(["threads", "messaging", "bots"]);
    expect(BOTTOM_ROW_TABS).toEqual(["threads", "messaging", "bots"]);
  });

  it("keeps pull requests, issues and usage on the More page, all of them", () => {
    expect(overflowNavigationTabs()).toEqual(["pullRequests", "issues", "usage"]);
  });

  it("honours a hidden tab and the saved order within the bottom row", () => {
    expect(visibleNavigationTabs(["bots", "threads"], ["messaging"])).toEqual(["bots", "threads"]);
    expect(overflowNavigationTabs(undefined, ["issues"])).toEqual(["pullRequests", "usage"]);
  });

  it("highlights More while a page outside the bottom row is open", () => {
    expect(selectedNavigationTab(undefined, "pullRequests", false)).toBe("settings");
    expect(selectedNavigationTab(undefined, "bots", false)).toBe("bots");
    expect(selectedNavigationTab(undefined, "threads", true)).toBe("settings");
  });
});
