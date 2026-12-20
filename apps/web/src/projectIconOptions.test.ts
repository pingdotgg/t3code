import { expect, it } from "vite-plus/test";

import { filterProjectIconNames } from "./projectIconOptions";

it("keeps an exact icon name that sorts past the result limit", () => {
  const matches = filterProjectIconNames("x");

  expect(matches[0]).toBe("x");
  expect(matches).toHaveLength(60);
  expect(new Set(matches).size).toBe(60);
});
