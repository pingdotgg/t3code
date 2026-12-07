import { assert, describe, it } from "@effect/vitest";

import { filterModelEntries, shownCheckedAt } from "./AgentsProviderLogic.ts";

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

describe("shownCheckedAt", () => {
  const environment = (checkedAt: ReadonlyArray<string>) => ({
    providers: checkedAt.map((stamp) => ({ checkedAt: stamp })),
  });
  const stamp = {
    refreshedAt: "2026-12-07T10:05:00.000Z",
    serverCheckedAt: "2026-12-07T10:00:00.000Z",
  };

  it("shows a manual refresh while the server's newest check stays the one it saw", () => {
    assert.strictEqual(
      shownCheckedAt(environment(["2026-12-07T09:00:00.000Z", "2026-12-07T10:00:00.000Z"]), stamp),
      "2026-12-07T10:05:00.000Z",
    );
    assert.strictEqual(
      shownCheckedAt(environment(["2026-12-07T10:06:00.000Z"]), stamp),
      "2026-12-07T10:06:00.000Z",
    );
    assert.isNull(shownCheckedAt(environment([]), stamp));
  });
});
