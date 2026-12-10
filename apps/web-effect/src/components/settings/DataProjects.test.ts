import { expect, it } from "vite-plus/test";

import { isValidProjectMonogram } from "./DataProjects.ts";

it.each(["ಕ್ಷಕ್ಷ", "ਕ੍ਸਕ੍ਸ", "ක්‍ෂක්‍ෂ"])(
  "a two-conjunct monogram is valid, as apps/web (#50730): %s",
  (text) => {
    expect(isValidProjectMonogram(text)).toBe(true);
  },
);

it("a monogram with three letters or edge whitespace is not", () => {
  expect(isValidProjectMonogram("ABC")).toBe(false);
  expect(isValidProjectMonogram(" AB")).toBe(false);
});
