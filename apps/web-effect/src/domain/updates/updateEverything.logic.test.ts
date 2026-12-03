import { assert, describe, it } from "@effect/vitest";

import { resolveFleetTargetVersion } from "./updateEverything.logic.ts";

describe("resolveFleetTargetVersion", () => {
  it("moves servers to a newer release on this app's track only", () => {
    const offered = "0.1.14-nightly.20261201.5550";
    assert.strictEqual(
      resolveFleetTargetVersion(offered, "0.1.14-nightly.20261201.5564"),
      "0.1.14-nightly.20261201.5564",
    );
    assert.strictEqual(resolveFleetTargetVersion(offered, "0.1.14-nightly.20261201.5530"), offered);
    assert.strictEqual(resolveFleetTargetVersion(offered, "0.1.15"), offered);
    assert.strictEqual(resolveFleetTargetVersion(offered, null), offered);
  });
});
