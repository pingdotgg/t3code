import { expect, it } from "vite-plus/test";

import { isInSideChatPane } from "./sideChatPane";

it("counts a target inside a side chat's portaled menu layer as part of that pane", () => {
  const targetIn = (tagged: boolean) => {
    const layer = document.createElement("div");
    layer.dataset.composerDrawerLayer = "true";
    if (tagged) layer.dataset.sideChatPaneLayer = "true";
    const target = document.createElement("input");
    layer.append(target);
    return target;
  };

  expect(isInSideChatPane(targetIn(true))).toBe(true);
  expect(isInSideChatPane(targetIn(false))).toBe(false);
});
