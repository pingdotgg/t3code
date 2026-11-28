import { describe, expect, it } from "@effect/vitest";

import { forkUpdateRefusal, isForkVersion } from "./forkRelease.ts";

describe("forkRelease", () => {
  it("recognises fork versions with and without build metadata", () => {
    expect(isForkVersion("0.1.13-gils.214")).toBe(true);
    expect(isForkVersion("0.1.13-gils.214+g1a2b3c4")).toBe(true);
    expect(isForkVersion("0.1.13")).toBe(false);
    expect(isForkVersion("0.1.14-nightly.20261201.10")).toBe(false);
  });

  it("refuses to move a fork server to an upstream release", () => {
    expect(
      forkUpdateRefusal({ currentVersion: "0.1.13-gils.214+g1a2b3c4", targetVersion: "0.1.14" }),
    ).toContain("tools/server-runtime/ship.sh");
  });

  it("lets a fork server move to another fork build", () => {
    expect(
      forkUpdateRefusal({
        currentVersion: "0.1.13-gils.214+g1a2b3c4",
        targetVersion: " 0.1.13-gils.220+g9f8e7d6 ",
      }),
    ).toBeUndefined();
  });

  it("leaves upstream servers alone", () => {
    expect(
      forkUpdateRefusal({ currentVersion: "0.1.13", targetVersion: "0.1.14" }),
    ).toBeUndefined();
  });
});
