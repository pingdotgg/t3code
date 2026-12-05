import { expect, it } from "vite-plus/test";

import "./intlPolyfills.ts";

it("keeps plural answers apart for rules that differ", () => {
  const counts = [0, 1, 2, 5, 21];
  const ask = (rules: Intl.PluralRules) => counts.map((count) => rules.select(count));
  expect(ask(new Intl.PluralRules("en"))).toEqual(["other", "one", "other", "other", "other"]);
  expect(ask(new Intl.PluralRules("en", { type: "ordinal" }))).toEqual([
    "other",
    "one",
    "two",
    "other",
    "one",
  ]);
  expect(ask(new Intl.PluralRules("ru"))).toEqual(["many", "one", "few", "many", "one"]);
  expect(new Intl.PluralRules("en", { minimumFractionDigits: 1 }).select(1)).toBe("other");
  expect(new Intl.PluralRules("en").select(1)).toBe("one");
});
