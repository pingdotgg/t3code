import { describe, expect, it } from "vite-plus/test";

import {
  resizeBrowserViewportFromRail,
  resolveResponsiveBrowserViewportSize,
  resolveHiddenBrowserViewportFitScale,
} from "./browserViewportLayout";

describe("resolveBrowserViewportLayout", () => {
  it("keeps the grabbed rail under the pointer across centered layout boundaries", () => {
    const available = { width: 1120, height: 818 };
    expect(
      resizeBrowserViewportFromRail(
        { width: 1120, height: 818 },
        { x: -100, y: -50 },
        available,
        1,
        "southeast",
      ),
    ).toEqual({ width: 920, height: 718 });
    expect(
      resizeBrowserViewportFromRail(
        { width: 800, height: 600 },
        { x: 300, y: 0 },
        { width: 1200, height: 800 },
        1,
        "east",
      ),
    ).toEqual({ width: 1300, height: 600 });
    expect(
      resizeBrowserViewportFromRail(
        { width: 560, height: 409 },
        { x: -100, y: 0 },
        available,
        2,
        "east",
      ),
    ).toEqual({ width: 460, height: 409 });
  });

  it.each([
    { hidden: { width: 1440, height: 900 }, window: { width: 1840, height: 1016 }, scale: 1 },
    { hidden: { width: 3440, height: 1440 }, window: { width: 1720, height: 1016 }, scale: 0.5 },
  ])(
    "fits a $hidden.width x $hidden.height hidden guest in a $window.width x $window.height window",
    ({ hidden, window, scale }) => {
      expect(resolveHiddenBrowserViewportFitScale(hidden, window)).toBe(scale);
    },
  );

  it.each([
    {
      container: { width: 1920, height: 1080 },
      zoom: 0.25,
      expected: { width: 3840, height: 2086 },
    },
    {
      container: { width: 1280, height: 800 },
      zoom: 0.25,
      expected: { width: 3727, height: 2225 },
    },
    {
      container: { width: 2560, height: 1440 },
      zoom: 0.5,
      expected: { width: 3840, height: 2104 },
    },
  ])("fits a responsive viewport proportionally at $zoom zoom", ({ container, zoom, expected }) => {
    expect(resolveResponsiveBrowserViewportSize(container, zoom)).toEqual(expected);
  });
});
