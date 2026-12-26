import { describe, expect, it } from "@effect/vitest";

import { rpcSocketUrl } from "../authorization/remote.ts";
import { resolveAssetUrl } from "../state/assetUrlMinter.ts";
import { environmentBasePathPrefix, environmentEndpointUrl } from "./endpoint.ts";

describe("proxy base-path URL helpers", () => {
  it("preserves root behavior for direct environment origins", () => {
    expect(environmentBasePathPrefix("https://box.tailnet.ts.net/")).toBe("");
    expect(environmentEndpointUrl("https://box.tailnet.ts.net/", "/oauth/token")).toBe(
      "https://box.tailnet.ts.net/oauth/token",
    );
    expect(rpcSocketUrl("wss://box.tailnet.ts.net/").toString()).toBe(
      "wss://box.tailnet.ts.net/ws",
    );
    expect(resolveAssetUrl("https://box.tailnet.ts.net/", "/api/assets/abc/file.png")).toBe(
      "https://box.tailnet.ts.net/api/assets/abc/file.png",
    );
  });

  it("preserves Hub reverse-proxy base paths for HTTP, WebSocket, and asset URLs", () => {
    const httpBase = "https://hub.tailnet.ts.net/api/t4/proxy/env-gpu-1";
    const wsBase = "wss://hub.tailnet.ts.net/api/t4/proxy/env-gpu-1";

    expect(environmentBasePathPrefix(httpBase)).toBe("/api/t4/proxy/env-gpu-1");
    expect(environmentEndpointUrl(httpBase, "/.well-known/t3/environment")).toBe(
      "https://hub.tailnet.ts.net/api/t4/proxy/env-gpu-1/.well-known/t3/environment",
    );
    expect(environmentEndpointUrl(httpBase, "/oauth/token")).toBe(
      "https://hub.tailnet.ts.net/api/t4/proxy/env-gpu-1/oauth/token",
    );
    expect(rpcSocketUrl(wsBase).toString()).toBe(
      "wss://hub.tailnet.ts.net/api/t4/proxy/env-gpu-1/ws",
    );
    expect(resolveAssetUrl(httpBase, "/api/assets/token-1/preview.png")).toBe(
      "https://hub.tailnet.ts.net/api/t4/proxy/env-gpu-1/api/assets/token-1/preview.png",
    );
  });
});
