import { expect, it } from "vite-plus/test";

import { draftHeadingFits } from "./draft-heading-fit";

it("fits against the measured heading height instead of a fixed text-size threshold", () => {
  expect(draftHeadingFits(230, 180)).toBe(true);
  expect(draftHeadingFits(180, 180)).toBe(true);
  expect(draftHeadingFits(179, 180)).toBe(false);
  expect(draftHeadingFits(230, 270)).toBe(false);
  expect(draftHeadingFits(280, 270)).toBe(true);
});

it("allows the first layout to measure the heading", () => {
  expect(draftHeadingFits(230, null)).toBe(true);
});
