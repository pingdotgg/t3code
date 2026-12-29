import { describe, expect, it } from "vite-plus/test";

import { rpcSocketUrl } from "../authorization/remote.ts";
import { makeEnvironmentHttpApiUrlBuilder } from "../rpc/http.ts";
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
});

describe("environment URLs", () => {
  it.each([
    { base: "https://host.example", root: "https://host.example" },
    { base: "https://host.example/", root: "https://host.example" },
    { base: "https://relay.example/tunnel/e/r1/", root: "https://relay.example/tunnel/e/r1" },
    { base: "https://relay.example/tunnel/e/r1", root: "https://relay.example/tunnel/e/r1" },
  ])("keeps every path of $base under it", ({ base, root }) => {
    expect(environmentEndpointUrl(base, "/oauth/token")).toBe(`${root}/oauth/token`);
    expect(resolveEnvironmentUrl(base, "/api/assets/a?v=1").href).toBe(`${root}/api/assets/a?v=1`);
    expect(resolveEnvironmentUrl(base, "http://127.0.0.1:1/a").href).toBe("http://127.0.0.1:1/a");
    // The request and its DPoP proof both come from this builder's base.
    expect(makeEnvironmentHttpApiUrlBuilder(base).auth.token()).toBe(`${root}/oauth/token`);
    const socket = `${root.replace("https:", "wss:")}/ws`;
    expect(rpcSocketUrl(base.replace("https:", "wss:")).href).toBe(socket);
    expect(rpcSocketUrl(socket).href).toBe(socket);
  });
});
