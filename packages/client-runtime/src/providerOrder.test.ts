import { expect, it } from "vite-plus/test";

import { heldProviderOrder, moveProviderOrder, settleProviderOrder } from "./providerOrder.ts";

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

it("holds an undone move until its own save lands, whatever older saves do", () => {
  const saved = ["codex", "claudeAgent"];
  const first = { order: ["claudeAgent", "codex"], saved: false };
  const undo = { order: saved, saved: false };

  // The undo equals the saved order and the first move's echo arrives: neither releases it.
  expect(heldProviderOrder(undo, saved)).toEqual(saved);
  expect(heldProviderOrder(undo, first.order)).toEqual(saved);
  expect(settleProviderOrder(undo, first, true)).toBe(undo);
  expect(settleProviderOrder(undo, first, false)).toBe(undo);

  const landed = settleProviderOrder(undo, undo, true);
  expect(heldProviderOrder(landed, first.order)).toEqual(saved);
  expect(heldProviderOrder(landed, saved)).toBeNull();
  expect(settleProviderOrder(undo, undo, false)).toBeNull();
});
