import { expect, it } from "vite-plus/test";

import { makeStrayMacMouseMoveCheck } from "./StrayMacMouseMove.ts";

const mouse = (type: "mouseDown" | "mouseMove", globalX: number, globalY: number) => ({
  type,
  globalX,
  globalY,
});

it("drops the move macOS invents after a press, and only that one", () => {
  const isStray = makeStrayMacMouseMoveCheck(() => ({ x: 171, y: -1054 }));
  expect(isStray(mouse("mouseDown", 170, -1054))).toBe(false);
  expect(isStray(mouse("mouseMove", 410, -154))).toBe(true);
  expect(isStray(mouse("mouseMove", 171, -1054))).toBe(false);
});

it.each([
  ["leaves the pressed control in one event", { x: 170, y: -1020 }],
  ["is reported after the cursor moved on", { x: 410, y: -154 }],
])("keeps a real drag that %s", (_, cursor) => {
  const isStray = makeStrayMacMouseMoveCheck(() => cursor);
  isStray(mouse("mouseDown", 170, -1054));
  expect(isStray(mouse("mouseMove", 170, -1020))).toBe(false);
});
