import { describe, expect, it } from "vite-plus/test";

import { resolveY3ConnectEntry, scopedPairingCode, stripScopedPairingCode } from "./y3ConnectEntry";

const origin = "https://connect.example.test";

describe("Y3 Connect browser entry", () => {
  it.each([
    ["/e/office", "home", "office"],
    ["/e/office/", "home", "office"],
    ["/e/office/pair", "pair", "office"],
    ["/e/studio/connect-agent", "connect-agent", "studio"],
  ])("resolves %s without making it a router base path", (path, kind, routeId) => {
    expect(resolveY3ConnectEntry(origin, path)).toEqual({
      kind,
      baseUrl: `${origin}/e/${routeId}`,
    });
  });

  it.each([
    "/e",
    "/e//pair",
    "/e/OFFICE/pair",
    "/%65/office/pair",
    "/e/../pair",
    "/e/office/%2f",
    "/e/office/unknown",
  ])("does not fall back to the root host for %s", (path) =>
    expect(resolveY3ConnectEntry(origin, path)).toEqual({ kind: "invalid" }),
  );

  it("keeps legacy root and environment-ID app routes separate", () => {
    for (const path of ["/", "/pair", "/connect-agent", "/env-1/thread-1"]) {
      expect(resolveY3ConnectEntry(origin, path)).toEqual({ kind: "unscoped" });
    }
  });

  it("reads and removes the scoped pairing secret without changing its route", () => {
    const url = new URL("/e/office/pair?code=one-use&host=ignored", origin);
    expect(scopedPairingCode(url)).toBe("one-use");
    expect(stripScopedPairingCode(url).href).toBe(`${origin}/e/office/pair?host=ignored`);
    const fragment = new URL("/e/office/pair#token=one-use", origin);
    expect(scopedPairingCode(fragment)).toBe("one-use");
    expect(stripScopedPairingCode(fragment).href).toBe(`${origin}/e/office/pair`);
  });
});
