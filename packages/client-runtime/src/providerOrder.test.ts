import { expect, it } from "vite-plus/test";

import { moveProviderOrder } from "./providerOrder.ts";

it("moves a listed provider while unlisted providers keep their slots", () => {
  const order = ["codex", "claudeAgent", "opencode", "antigravity"];

  const first = moveProviderOrder(order, ["claudeAgent", "opencode", "antigravity"], 2, 1);
  expect(first).toEqual(["codex", "claudeAgent", "antigravity", "opencode"]);
  expect(moveProviderOrder(first, ["claudeAgent", "antigravity", "opencode"], 1, 0)).toEqual([
    "codex",
    "antigravity",
    "claudeAgent",
    "opencode",
  ]);
  expect(moveProviderOrder(order, ["claudeAgent", "opencode"], 0, -1)).toEqual(order);
});
