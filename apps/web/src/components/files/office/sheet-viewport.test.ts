import { expect, it } from "vite-plus/test";
import { cachedViewport, retainCachedViewport } from "./sheet-viewport";

it.each([
  { x: 150, y: 400, expected: { x: 150, y: 400 } },
  { x: 50, y: 100, expected: { x: 100, y: 300 } },
  { x: 500, y: 1000, expected: { x: 300, y: 700 } },
])("keeps a viewport at ($x, $y) inside the cached bitmap", ({ x, y, expected }) => {
  expect(
    cachedViewport({ x: 100, y: 300, width: 800, height: 1000 }, { x, y, width: 600, height: 600 }),
  ).toEqual(expected);
});

it.each([
  { cachedX: 0, incomingX: 1000, currentX: 0, expected: true },
  { cachedX: 0, incomingX: 1000, currentX: 1000, expected: false },
  { cachedX: 0, incomingX: 1000, currentX: 2000, expected: false },
])(
  "retains useful cached cells when a distant frame arrives at $currentX",
  ({ cachedX, incomingX, currentX, expected }) => {
    const size = { y: 0, width: 800, height: 800 };
    expect(
      retainCachedViewport(
        { ...size, x: cachedX },
        { ...size, x: incomingX },
        { ...size, x: currentX, width: 400, height: 400 },
      ),
    ).toBe(expected);
  },
);
