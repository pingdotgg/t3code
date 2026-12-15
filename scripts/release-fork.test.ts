import { describe, expect, it } from "vite-plus/test";

import { nextVersion } from "./release-fork.ts";

describe("nextVersion", () => {
  it("is null with nothing new", () => {
    expect(nextVersion("1.0.0", [])).toBeNull();
  });

  it("bumps the patch for fixes", () => {
    expect(nextVersion("1.0.0", ["fix(web): x"])).toBe("1.0.1");
  });

  it("bumps the minor for any feature", () => {
    expect(nextVersion("1.0.3", ["fix: a", "feat(web): b"])).toBe("1.1.0");
  });

  it("ignores its own release commits", () => {
    expect(nextVersion("1.1.0", ["chore(release): v1.1.0"])).toBeNull();
  });
});
