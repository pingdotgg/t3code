import { describe, expect, it } from "vite-plus/test";

import {
  deriveWsBaseUrl,
  environmentEndpointUrl,
  normalizeHttpBaseUrl,
  resolveEnvironmentUrl,
} from "./endpoint.ts";

describe("advertised endpoint helpers", () => {
  it("normalizes HTTP and WebSocket base URLs", () => {
    expect(normalizeHttpBaseUrl("https://example.com/path?x=1#hash")).toBe("https://example.com/");
    expect(normalizeHttpBaseUrl("wss://example.com/socket")).toBe("https://example.com/");
    expect(deriveWsBaseUrl("https://example.com/api")).toBe("wss://example.com/");
    expect(deriveWsBaseUrl("http://127.0.0.1:3773")).toBe("ws://127.0.0.1:3773/");
  });

  it("keeps the path where another environment forwards this one", () => {
    const forwarded = "https://home.example.com/peers/env-pc/";
    expect(normalizeHttpBaseUrl("https://home.example.com/peers/env-pc/pair#token=x")).toBe(
      forwarded,
    );
    expect(deriveWsBaseUrl(forwarded)).toBe("wss://home.example.com/peers/env-pc/");
    expect(environmentEndpointUrl(forwarded, "/oauth/token")).toBe(
      "https://home.example.com/peers/env-pc/oauth/token",
    );
    expect(environmentEndpointUrl("https://example.com/", "/oauth/token")).toBe(
      "https://example.com/oauth/token",
    );
    expect(resolveEnvironmentUrl(forwarded, "/api/assets/a.png?sig=1").href).toBe(
      "https://home.example.com/peers/env-pc/api/assets/a.png?sig=1",
    );
    // A URL the environment gave in full is taken as it is.
    expect(resolveEnvironmentUrl(forwarded, "https://cdn.example.com/a.png").href).toBe(
      "https://cdn.example.com/a.png",
    );
  });
});
