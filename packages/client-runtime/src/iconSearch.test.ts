import { expect, it } from "vite-plus/test";

import { searchIconNames } from "./iconSearch.ts";

it("keeps an exact icon name that sorts past the result limit", () => {
  const names = [...Array.from({ length: 70 }, (_, index) => `box-${index}-x`), "x"];

  const matches = searchIconNames(names, " X ");

  expect(matches?.[0]).toBe("x");
  expect(matches).toHaveLength(60);
  expect(new Set(matches).size).toBe(60);
});

it("finds grid icons when the dimension separator is omitted", () => {
  const names = ["grid-2x-2", "grid-3x-3", "grid-2x-3"];

  expect(searchIconNames(names, "2x2")).toEqual(["grid-2x-2"]);
  expect(searchIconNames(names, "3x3")).toEqual(["grid-3x-3"]);
  expect(searchIconNames(names, "grid 2x2")).toEqual(["grid-2x-2"]);
});

it("normalizes each adjacent dimension separator", () => {
  const names = ["grid-12x-34", "grid-2x-2x-2"];

  expect(searchIconNames(names, "12x34")).toEqual(["grid-12x-34"]);
  expect(searchIconNames(names, "2x2x2")).toEqual(["grid-2x-2x-2"]);
});
