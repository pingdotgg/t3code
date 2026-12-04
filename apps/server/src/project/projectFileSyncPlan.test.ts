import { describe, expect, it } from "@effect/vitest";
import { planFileSync, portableSyncPath } from "./projectFileSyncPlan.ts";

describe("project file sync", () => {
  it.each([
    [undefined, "a", null, "push"],
    [undefined, null, "b", "pull"],
    [undefined, "a", "b", "conflict"],
    ["a", null, "a", "push"],
    ["a", "a", null, "pull"],
    ["a", "b", "c", "conflict"],
    ["a", "b", "b", "equal"],
    ["a", "skipped", null, "skip"],
    ["a", null, "skipped", "skip"],
  ] as const)("compares base %s with local %s and remote %s", (base, local, remote, expected) => {
    expect(planFileSync(base, local, remote)).toBe(expected);
  });

  it.each([
    "../secret",
    "/etc/passwd",
    "a/../../b",
    ".git/config",
    ".GIT/config",
    "a\\b",
    "C:/x",
    "a/CON.txt",
    "a/x.",
    "a/x ",
    "a//b",
    ".t3/userdata/statev2.sqlite",
  ])("rejects unsafe or nonportable path %s", (path) => {
    expect(portableSyncPath(path)).toBe(false);
  });

  it("accepts portable nested files", () => {
    expect(portableSyncPath("src/hello world.ts")).toBe(true);
  });
});
