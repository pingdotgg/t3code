import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_SIDEBAR_ROW_LAYOUT,
  FORK_BOT_DEFAULT_STORED_LAYOUT,
  type SidebarRowLayout,
  forkBotStoredLayout,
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
  it("defaults to one line, with the asks right after the name", () => {
    expect(ids(resolveSidebarRowLayout({}, FORK_BOT_DEFAULT_STORED_LAYOUT))).toEqual({
      top: ["botIcon", "title", "botAsks", "botOwed", "spacer", "time"],
      middle: [],
      bottom: [],
      hidden: [
        "botStatus",
        "botNextRun",
        "botGroup",
        "agents",
        "projectName",
        "branch",
        "pullRequest",
        "botHubReport",
      ],
    });
  });

  it("saves an edit and reads it back, and saves the default as nothing", () => {
    const layout = resolveSidebarRowLayout({}, FORK_BOT_DEFAULT_STORED_LAYOUT);
    expect(storedSidebarRowLayout(layout, FORK_BOT_DEFAULT_STORED_LAYOUT)).toEqual({});
    const compact = moveSidebarRowToken(
      moveSidebarRowToken(layout, "botStatus", "middle", 0),
      "botNextRun",
      "bottom",
      0,
    );
    const saved = storedSidebarRowLayout(compact, FORK_BOT_DEFAULT_STORED_LAYOUT);
    expect(resolveSidebarRowLayout(saved, FORK_BOT_DEFAULT_STORED_LAYOUT)).toEqual(compact);
  });

  it("puts owed right after the asks in a layout saved before owed existed", () => {
    const saved = { top: ["botIcon", "title", "botAsks", "spacer", "time"], hidden: ["botStatus"] };
    expect(
      ids(resolveSidebarRowLayout(forkBotStoredLayout(saved), FORK_BOT_DEFAULT_STORED_LAYOUT)).top,
    ).toEqual(["botIcon", "title", "botAsks", "botOwed", "spacer", "time"]);
    const placed = { top: ["title"], hidden: ["botOwed", "botAsks"] };
    expect(forkBotStoredLayout(placed)).toBe(placed);
  });

  it("leaves the thread rows' layout without bot items", () => {
    const all = Object.values(ids(DEFAULT_SIDEBAR_ROW_LAYOUT)).flat();
    expect(all.filter((id) => id.startsWith("bot"))).toEqual([]);
  });
});
