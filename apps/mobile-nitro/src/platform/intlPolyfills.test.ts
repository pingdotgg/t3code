import { expect, it } from "vite-plus/test";

import "./intlPolyfills.ts";

it("keeps plural answers apart for rules that differ", () => {
  const ask = (rules: Intl.PluralRules) => [1, 2].map((count) => rules.select(count));
  expect(ask(new Intl.PluralRules("en"))).toEqual(["one", "other"]);
  expect(ask(new Intl.PluralRules("en", { type: "ordinal" }))).toEqual(["one", "two"]);
  expect(ask(new Intl.PluralRules("ru"))).toEqual(["one", "few"]);
  expect(new Intl.PluralRules("en", { minimumFractionDigits: 1 }).select(1)).toBe("other");
});
