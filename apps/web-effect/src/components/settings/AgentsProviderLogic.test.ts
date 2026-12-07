import { assert, describe, it } from "@effect/vitest";

import { filterModelEntries } from "./AgentsProviderLogic.ts";

describe("filterModelEntries", () => {
  it("finds an accented model name however the accent was written", () => {
    const models = [
      { name: "Modèle rapide", slug: "fast" },
      { name: "Other", slug: "other" },
    ];
    assert.deepStrictEqual(
      filterModelEntries(models, "Modèle").map((entry) => entry.slug),
      ["fast"],
    );
  });
});
