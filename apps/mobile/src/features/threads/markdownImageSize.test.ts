import { expect, it } from "vite-plus/test";

import { resolveSvgImageSize } from "./markdownImageSize";

it("derives the missing SVG dimension from the viewBox aspect ratio", () => {
  expect(resolveSvgImageSize({ width: "48", viewBox: "0 0 24 24" })).toEqual({
    width: 48,
    height: 48,
  });
  expect(resolveSvgImageSize({ height: "100", viewBox: "0 0 200 50" })).toEqual({
    width: 400,
    height: 100,
  });
});
