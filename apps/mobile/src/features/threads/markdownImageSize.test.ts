import { expect, it } from "vite-plus/test";

import { resolveSvgImageSize } from "./markdownImageSize";

it("reads SVG pixel lengths written in exponent notation", () => {
  expect(resolveSvgImageSize({ width: "2e2px", height: "5E1", viewBox: "0 0 100 100" })).toEqual({
    width: 200,
    height: 50,
  });
});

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

it("reads SVG pixel lengths with a leading plus or decimal point", () => {
  expect(resolveSvgImageSize({ width: "+200px", height: "80px", viewBox: "0 0 100 100" })).toEqual({
    width: 200,
    height: 80,
  });
  expect(resolveSvgImageSize({ width: ".5e2px", height: "80px", viewBox: "0 0 100 100" })).toEqual({
    width: 50,
    height: 80,
  });
});
