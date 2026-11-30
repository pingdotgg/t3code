import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_SIDEBAR_ROW_LAYOUT,
  FORK_BOT_DEFAULT_STORED_LAYOUT,
  type SidebarRowLayout,
  moveSidebarRowToken,
  resolveSidebarRowLayout,
  storedSidebarRowLayout,
} from "./threadRowLayout.ts";

const ids = (layout: SidebarRowLayout) => ({
  top: layout.top.map((token) => token.id),
  middle: layout.middle.map((token) => token.id),
  bottom: layout.bottom.map((token) => token.id),
  hidden: layout.hidden.map((token) => token.id),
});

describe("bot row layout", () => {
  it("defaults to name and asks on top, the status line, then schedule, group, and provider", () => {
    expect(ids(resolveSidebarRowLayout({}, FORK_BOT_DEFAULT_STORED_LAYOUT))).toEqual({
      top: ["botIcon", "title", "spacer", "botAsks", "time"],
      middle: ["botStatus"],
      bottom: ["botNextRun", "spacer", "botGroup", "agents"],
      hidden: ["projectName", "branch", "pullRequest", "botHubReport"],
    });
  });

  it("saves an edit and reads it back, and saves the default as nothing", () => {
    const layout = resolveSidebarRowLayout({}, FORK_BOT_DEFAULT_STORED_LAYOUT);
    expect(storedSidebarRowLayout(layout, FORK_BOT_DEFAULT_STORED_LAYOUT)).toEqual({});
    const compact = moveSidebarRowToken(
      moveSidebarRowToken(layout, "botStatus", "hidden", 0),
      "botNextRun",
      "hidden",
      0,
    );
    const saved = storedSidebarRowLayout(compact, FORK_BOT_DEFAULT_STORED_LAYOUT);
    expect(resolveSidebarRowLayout(saved, FORK_BOT_DEFAULT_STORED_LAYOUT)).toEqual(compact);
  });

  it("leaves the thread rows' layout without bot items", () => {
    const all = Object.values(ids(DEFAULT_SIDEBAR_ROW_LAYOUT)).flat();
    expect(all.filter((id) => id.startsWith("bot"))).toEqual([]);
  });
});
