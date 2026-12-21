import { assert, describe, it } from "@effect/vitest";

import { buildBaseRefChoices, filterBaseRefChoices } from "./diffQueries.ts";

describe("buildBaseRefChoices", () => {
  it("pairs local branches preferring origin and keeps unpaired remotes in order", () => {
    const ref = (name: string, remoteName: string | null = null) => ({ name, remoteName });
    const choices = buildBaseRefChoices(
      [ref("main"), ref("feature/foo"), ref("local-only")],
      [
        ref("upstream/main", "upstream"),
        ref("origin/main", "origin"),
        ref("fork/feature/foo", "fork"),
        ref("upstream/feature/foo", "upstream"),
        ref("origin/release/v1", "origin"),
      ],
    );
    assert.deepStrictEqual(
      choices.map(({ id, local, remote }) => [id, local, remote]),
      [
        ["local:main", "main", "origin/main"],
        ["local:feature/foo", "feature/foo", "fork/feature/foo"],
        ["local:local-only", "local-only", null],
        ["remote:upstream/main", null, "upstream/main"],
        ["remote:upstream/feature/foo", null, "upstream/feature/foo"],
        ["remote:origin/release/v1", null, "origin/release/v1"],
      ],
    );
  });
});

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

  it("finds a branch typed with a decomposed accent", () => {
    const choices = buildBaseRefChoices(
      [{ name: "fix/caf\u00e9", remoteName: null }],
      [{ name: "origin/main", remoteName: "origin" }],
    );
    assert.deepStrictEqual(
      filterBaseRefChoices(choices, "cafe\u0301").map((choice) => choice.label),
      ["fix/caf\u00e9"],
    );
  });
});
