import { describe, expect, it } from "vite-plus/test";

import { shouldFadeThreadRow } from "./thread-row-emphasis";

describe("shouldFadeThreadRow", () => {
  it("recedes background work", () => {
    expect(shouldFadeThreadRow({ status: "working", selected: false })).toBe(true);
    expect(shouldFadeThreadRow({ status: "waiting", selected: false })).toBe(true);
    expect(shouldFadeThreadRow({ status: "background", selected: false })).toBe(true);
  });
});
