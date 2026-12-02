import { describe, expect, it } from "vite-plus/test";

import { pullRequestLinkContextMenuItems } from "./pullRequestLinkContextMenu";

describe("pullRequestLinkContextMenuItems", () => {
  it("adds row filters after the link actions, separated once", () => {
    const items = pullRequestLinkContextMenuItems("Open on GitHub", [
      { label: "Only show acme/app", apply: () => {} },
      { label: "Only show bug", apply: () => {} },
    ]);
    expect(items.map((item) => [item.id, item.separatorBefore ?? false])).toEqual([
      ["copy-link", false],
      ["open-external", false],
      ["filter:0", true],
      ["filter:1", false],
    ]);
  });

  it("keeps only the link actions without filters", () => {
    expect(pullRequestLinkContextMenuItems("Open on GitHub").map((item) => item.id)).toEqual([
      "copy-link",
      "open-external",
    ]);
  });
});
