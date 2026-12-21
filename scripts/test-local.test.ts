import { describe, expect, it } from "@effect/vitest";

import { defaultConcurrency, testsForChanges } from "./test-local.ts";

describe("test:local", () => {
  const tree: Record<string, ReadonlyArray<string>> = {
    "apps/server/src": ["a.ts", "a.test.ts", "ab.test.ts", "b.ts", "c.tsx", "c.browser.test.tsx"],
    "apps/web/src": ["d.test.ts"],
  };
  const exists = (file: string) => !file.endsWith("gone.ts");
  const siblings = (dir: string) => tree[dir] ?? [];

  it("selects changed tests and the tests beside changed sources, not look-alikes", () => {
    expect(
      testsForChanges(
        [
          "apps/server/src/a.ts",
          "apps/server/src/c.tsx",
          "apps/web/src/d.test.ts",
          "apps/server/src/b.ts",
          "README.md",
        ],
        exists,
        siblings,
      ),
    ).toEqual([
      "apps/server/src/a.test.ts",
      "apps/server/src/c.browser.test.tsx",
      "apps/web/src/d.test.ts",
    ]);
  });

  it("skips deleted files and vendored reference repos", () => {
    expect(
      testsForChanges(["apps/server/src/gone.ts", ".repos/x/y.test.ts"], exists, siblings),
    ).toEqual([]);
  });

  it("runs half the cores, between 1 and 8", () => {
    expect([1, 2, 7, 14, 32].map(defaultConcurrency)).toEqual([1, 1, 3, 7, 8]);
  });
});
