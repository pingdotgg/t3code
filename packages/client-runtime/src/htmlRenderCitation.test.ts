import { expect, it } from "vite-plus/test";

import { htmlRenderCiteTop } from "./htmlRenderCitation.ts";

const screen = { top: 0, height: 874 };

it.each([
  ["a page scrolled past its top", { top: -1000, height: 2000 }, { top: 1200, bottom: 1220 }],
  ["the bottom edge of the screen", { top: 100, height: 2000 }, { top: 690, bottom: 710 }],
  ["the end of a page", { top: -1207, height: 1500 }, { top: 1420, bottom: 1442 }],
])("keeps Cite on screen and off the selection at %s", (_name, frame, selection) => {
  const top = frame.top + htmlRenderCiteTop({ selection, screen, frame });
  expect(top).toBeGreaterThan(130);
  expect(top).toBeLessThan(700);
  const gapAbove = frame.top + selection.top - (top + 40);
  const gapBelow = top - (frame.top + selection.bottom);
  expect(Math.max(gapAbove, gapBelow)).toBeGreaterThanOrEqual(24);
});

it("keeps Cite on screen for a selection several screens long", () => {
  const frame = { top: -600, height: 2000 };
  const top =
    frame.top + htmlRenderCiteTop({ selection: { top: 100, bottom: 1900 }, screen, frame });
  expect(top).toBeGreaterThan(130);
  expect(top).toBeLessThan(700);
});

it.each([100, 760])("keeps Cite inside a short page at the screen's edge (%i)", (frameTop) => {
  const top = htmlRenderCiteTop({
    selection: { top: 10, bottom: 30 },
    screen,
    frame: { top: frameTop, height: 80 },
  });
  expect(top).toBeGreaterThanOrEqual(0);
  expect(top).toBeLessThanOrEqual(40);
});
