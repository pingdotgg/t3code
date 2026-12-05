import { assert, describe, it } from "@effect/vitest";

import { buildBaseRefChoices, filterBaseRefChoices } from "./diffQueries.ts";

describe("filterBaseRefChoices", () => {
  it("finds a branch when a Greek search prefix ends in sigma", () => {
    const choices = buildBaseRefChoices(
      [{ name: "κόσμος", remoteName: null }],
      [{ name: "origin/main", remoteName: "origin" }],
    );
    assert.deepStrictEqual(
      filterBaseRefChoices(choices, "ΚΌΣ").map((choice) => choice.label),
      ["κόσμος"],
    );
  });
});
