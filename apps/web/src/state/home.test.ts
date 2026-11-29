import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveHomeEnvironmentId } from "./home";

const id = (value: string) => EnvironmentId.make(value);
const withHome = { homeWorkspaceRoot: "/home" };
const withoutHome = {};

describe("resolveHomeEnvironmentId", () => {
  it("prefers the primary when it offers Home", () => {
    const configs = new Map([
      [id("other"), withHome],
      [id("primary"), withHome],
    ]);
    expect(resolveHomeEnvironmentId(id("primary"), configs)).toBe("primary");
  });

  it("falls back to the first environment that offers Home", () => {
    const configs = new Map([
      [id("primary"), withoutHome],
      [id("cloud"), withoutHome],
      [id("mini-pc"), withHome],
      [id("later"), withHome],
    ]);
    expect(resolveHomeEnvironmentId(id("primary"), configs)).toBe("mini-pc");
    expect(resolveHomeEnvironmentId(null, configs)).toBe("mini-pc");
  });

  it("is null when no environment offers Home", () => {
    expect(
      resolveHomeEnvironmentId(id("primary"), new Map([[id("primary"), withoutHome]])),
    ).toBeNull();
    expect(resolveHomeEnvironmentId(null, new Map())).toBeNull();
  });
});
