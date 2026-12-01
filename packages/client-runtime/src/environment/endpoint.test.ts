import { describe, expect, it } from "vite-plus/test";

import { deriveWsBaseUrl, environmentEndpointUrl, normalizeHttpBaseUrl } from "./endpoint.ts";

describe("advertised endpoint helpers", () => {
  it("normalizes HTTP and WebSocket base URLs", () => {
    expect(normalizeHttpBaseUrl("https://example.com/path?x=1#hash")).toBe("https://example.com/");
    expect(normalizeHttpBaseUrl("wss://example.com/socket")).toBe("https://example.com/");
    expect(deriveWsBaseUrl("https://example.com/api")).toBe("wss://example.com/");
    expect(deriveWsBaseUrl("http://127.0.0.1:3773")).toBe("ws://127.0.0.1:3773/");
  });
});

describe("environmentEndpointUrl", () => {
  it.each(["/api/auth/session", "/pair", "/connect-agent", "/.well-known/t3/environment"])(
    "joins %s beneath a scoped base and clears the base query and fragment",
    (route) => {
      expect(environmentEndpointUrl("https://example.com/e/mac-studio/?x=1#hash", route)).toBe(
        `https://example.com/e/mac-studio${route}`,
      );
    },
  );

  it("uses the original socket protocol and never duplicates the socket path", () => {
    expect(environmentEndpointUrl("wss://example.com/e/mac-studio/ws", "ws")).toBe(
      "wss://example.com/e/mac-studio/ws",
    );
    expect(environmentEndpointUrl("wss://example.com/threads/123", "/ws")).toBe(
      "wss://example.com/ws",
    );
  });

  it("rejects invalid bases and path traversal instead of leaving the selected host scope", () => {
    expect(() => environmentEndpointUrl("https://example.com/e/%61bc", "/ws")).toThrow(
      /Y3 Connect/,
    );
    for (const path of ["//ws", "/../ws", "/%2e%2e/ws", "/..\\ws"]) {
      expect(() => environmentEndpointUrl("https://example.com/e/mac-studio", path)).toThrow(
        /Y3 Connect/,
      );
    }
  });
});
