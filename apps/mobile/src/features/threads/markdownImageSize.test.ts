import { expect, it } from "vite-plus/test";

import { resolveSvgImageSize } from "./markdownImageSize";

it("reads SVG pixel lengths written in exponent notation", () => {
  expect(resolveSvgImageSize({ width: "2e2px", height: "5E1", viewBox: "0 0 100 100" })).toEqual({
    width: 200,
    height: 50,
  });
});
