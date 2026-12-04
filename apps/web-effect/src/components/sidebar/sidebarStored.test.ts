import { assert, describe, it } from "@effect/vitest";

import { minWidthOf } from "./sidebarStored.ts";

describe("sidebar width", () => {
  it("keeps room for rem-sized content at a larger interface font", () => {
    assert.strictEqual(minWidthOf(222, 20), 260);
    assert.strictEqual(minWidthOf(222, 12), 222);
    assert.strictEqual(minWidthOf(0, 16), 208);
  });
});
