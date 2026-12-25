import { describe, expect, it } from "vite-plus/test";

import {
  createAdvertisedEndpoint,
  type CreateAdvertisedEndpointInput,
} from "./advertisedEndpoint.ts";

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

  it("strips credentials from the saved base URLs", () => {
    const endpoint = createAdvertisedEndpoint({
      ...input,
      httpBaseUrl: "https://user:secret@example.com:8317/path?token=1",
    });
    expect(endpoint.httpBaseUrl).toBe("https://example.com:8317/");
    expect(endpoint.wsBaseUrl).toBe("wss://example.com:8317/");
  });
});
