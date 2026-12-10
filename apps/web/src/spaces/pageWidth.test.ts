import { describe, expect, it } from "vite-plus/test";

import { withPageWidth } from "./pageWidth";

describe("withPageWidth", () => {
  it("puts the page first and keeps one entry per page", () => {
    expect(withPageWidth(["a", "b"], "b", true)).toEqual(["b", "a"]);
    expect(withPageWidth(["a", "b"], "c", true)).toEqual(["c", "a", "b"]);
  });

  it("removes the page when switched off", () => {
    expect(withPageWidth(["a", "b"], "a", false)).toEqual(["b"]);
    expect(withPageWidth(["a"], "z", false)).toEqual(["a"]);
  });

  it("keeps the 200 most recent pages", () => {
    const ids = Array.from({ length: 200 }, (_, index) => `p${index}`);
    const next = withPageWidth(ids, "new", true);
    expect(next).toHaveLength(200);
    expect(next[0]).toBe("new");
    expect(next).not.toContain("p199");
  });
});
