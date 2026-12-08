import { expect, it, vi } from "vite-plus/test";
import { createPhoneInteraction } from "./phoneInteraction.ts";

it("keeps a captured screen gesture separate from orbit and ends it once on cancellation", () => {
  const touch = vi.fn();
  const orbit = vi.fn();
  const screenPoint = vi
    .fn()
    .mockReturnValueOnce({ x: 0.2, y: 0.3 })
    .mockReturnValueOnce({ x: 1, y: 0.6 });
  const input = createPhoneInteraction({ screenPoint, touch, orbit, zoomBy: vi.fn() });
  expect(input.begin(1, { x: 0.4, y: 0.3 })).toBe(true);
  expect(input.begin(2, { x: 0.2, y: 0.2 })).toBe(false);
  input.move(2, { x: 0.8, y: 0.8 });
  input.move(1, { x: 1.3, y: 0.6 });
  input.end(2);
  input.end();
  input.end(1);
  expect(touch.mock.calls).toEqual([
    ["begin", { x: 0.2, y: 0.3 }],
    ["move", { x: 1, y: 0.6 }],
    ["end", { x: 1, y: 0.6 }],
  ]);
  expect(orbit).not.toHaveBeenCalled();
  expect(screenPoint.mock.calls[1]?.[1]).toBe(true);
});
