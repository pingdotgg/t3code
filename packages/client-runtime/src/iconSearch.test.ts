import { expect, it } from "vite-plus/test";

import { searchIconNames } from "./iconSearch.ts";

it("keeps an exact icon name that sorts past the result limit", () => {
  const names = [...Array.from({ length: 70 }, (_, index) => `box-${index}-x`), "x"];

  const matches = searchIconNames(names, " X ");

  expect(matches?.[0]).toBe("x");
  expect(matches).toHaveLength(60);
  expect(new Set(matches).size).toBe(60);
});
