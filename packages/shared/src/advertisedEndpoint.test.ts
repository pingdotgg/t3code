import { describe, expect, it } from "vite-plus/test";

import {
  createAdvertisedEndpoint,
  type CreateAdvertisedEndpointInput,
  normalizeHttpBaseUrl,
} from "./advertisedEndpoint.ts";

describe("normalizeHttpBaseUrl", () => {
  it.each([
    "/",
    "/pair?code=xyz",
    "/threads/123",
    "/api/auth/session",
    "/ws",
    "/connect-agent",
    "/.well-known/t3/environment",
  ])("preserves a scope while stripping the route %s", (route) => {
    expect(normalizeHttpBaseUrl(`wss://example.com/e/mac-studio${route}`)).toBe(
      "https://example.com/e/mac-studio",
    );
    expect(normalizeHttpBaseUrl(`wss://example.com${route}`)).toBe("https://example.com/");
  });

  it.each(["/e/INVALID_UPPER/pair", "/e/%61bc/pair", "/e/a/b", "/e/../pair"])(
    "rejects invalid scoped endpoint input %s",
    (path) =>
      expect(() => normalizeHttpBaseUrl(`https://example.com${path}`)).toThrow(/Y3 Connect/),
  );

  it("rejects non-http(s) schemes", () => {
    expect(() => normalizeHttpBaseUrl("ftp://example.com")).toThrow(/HTTP or HTTPS/);
  });
});

describe("createAdvertisedEndpoint", () => {
  const input = {
    id: "e1",
    label: "Local",
    provider: { id: "desktop-core", label: "Desktop", kind: "core", isAddon: false },
    reachability: "loopback",
    source: "desktop-core",
  } satisfies Omit<CreateAdvertisedEndpointInput, "httpBaseUrl">;

  it("marks plain-http endpoints as mixed-content blocked for hosted apps", () => {
    const endpoint = createAdvertisedEndpoint({
      ...input,
      httpBaseUrl: "http://192.168.1.10:8317",
    });
    expect(endpoint.compatibility.hostedHttpsApp).toBe("mixed-content-blocked");
    expect(endpoint.compatibility.desktopApp).toBe("compatible");
    expect(endpoint.wsBaseUrl).toBe("ws://192.168.1.10:8317/");
  });

  it("advertises a scoped HTTP base and a complete scoped socket address", () => {
    expect(
      createAdvertisedEndpoint({ ...input, httpBaseUrl: "https://example.com/e/win-desktop/" }),
    ).toMatchObject({
      httpBaseUrl: "https://example.com/e/win-desktop",
      wsBaseUrl: "wss://example.com/e/win-desktop/ws",
    });
  });

  it("leaves https endpoints as unknown by default", () => {
    expect(
      createAdvertisedEndpoint({ ...input, httpBaseUrl: "https://example.com" }).compatibility
        .hostedHttpsApp,
    ).toBe("unknown");
  });

  it("uses an explicit hosted-https compatibility flag as given", () => {
    expect(
      createAdvertisedEndpoint({
        ...input,
        httpBaseUrl: "https://example.com",
        hostedHttpsCompatibility: "compatible",
      }).compatibility.hostedHttpsApp,
    ).toBe("compatible");
    expect(
      createAdvertisedEndpoint({
        ...input,
        httpBaseUrl: "https://example.com",
        hostedHttpsCompatibility: "mixed-content-blocked",
      }).compatibility.hostedHttpsApp,
    ).toBe("mixed-content-blocked");
  });
});
