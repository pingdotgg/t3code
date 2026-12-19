import { assert, describe, it } from "@effect/vitest";

import { comboboxContains } from "./comboboxFilter.ts";

describe("comboboxContains", () => {
  it("matches accents written as a separate mark in the label or the query", () => {
    const labels = ["Résumé", "Café", "Other"];
    const matching = (query: string) => labels.filter((label) => comboboxContains(label, query));
    assert.deepStrictEqual(matching("résumé"), ["Résumé"]);
    assert.deepStrictEqual(matching("resume"), ["Résumé"]);
    assert.deepStrictEqual(matching("café"), ["Café"]);
    assert.deepStrictEqual(matching("oth"), ["Other"]);
  });
});
