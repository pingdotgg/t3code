import { describe, expect, it } from "vite-plus/test";

import { betaTag, betaVersion, nextVersion } from "./release-fork.ts";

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

describe("betaVersion", () => {
  it("starts at 1 and continues past tags already used that day", () => {
    expect(betaVersion("1.4.0", "20261216", [])).toBe("1.4.0-nightly.20261216.1");
    expect(
      betaVersion("1.4.0", "20261216", [
        "v1.4.0-nightly.20261216.1",
        "v1.4.0-nightly.20261216.2",
        "v1.4.0-nightly.20261215.9",
        "",
      ]),
    ).toBe("1.4.0-nightly.20261216.3");
  });

  it("uses a tag stable releases never match", () => {
    expect(betaTag("1.4.0-nightly.20261216.1")).toBe("v1.4.0-nightly.20261216.1");
    expect(betaTag("1.4.0-nightly.20261216.1").startsWith("biscuit-v")).toBe(false);
  });
});
