import * as NodeModule from "node:module";
import { describe, expect, it } from "vite-plus/test";

import { localPreviewLinking, localPreviewUrlForDevice, loopbackUrlForDevice } from "./browserTabs";

const { getStateFromPath } = NodeModule.createRequire(
  NodeModule.createRequire(import.meta.url).resolve("@react-navigation/native/package.json"),
)("@react-navigation/core") as {
  readonly getStateFromPath: typeof import("@react-navigation/native").getStateFromPath;
};

describe("loopbackUrlForDevice", () => {
  it("opens only the environment's loopback pages on this device", () => {
    expect(loopbackUrlForDevice("http://localhost:5173/app?x=1")).toBe(
      "http://localhost:5173/app?x=1",
    );
    expect(loopbackUrlForDevice("http://127.0.0.1:3000/")).toBe("http://127.0.0.1:3000/");
    expect(loopbackUrlForDevice("http://[::1]:3000/")).toBe("http://[::1]:3000/");
    // The unspecified address would name the phone's own interfaces.
    expect(loopbackUrlForDevice("http://0.0.0.0:3000/")).toBe("http://localhost:3000/");
    expect(loopbackUrlForDevice("http://[::]:3000/")).toBe("http://localhost:3000/");
    expect(loopbackUrlForDevice("https://example.com/")).toBeNull();
    expect(loopbackUrlForDevice("http://192.168.1.5:3000/")).toBeNull();
    expect(loopbackUrlForDevice("file:///tmp/a.html")).toBeNull();
    expect(loopbackUrlForDevice("")).toBeNull();
  });
});

describe("localPreviewUrlForDevice", () => {
  it("loads http and https addresses and nothing else", () => {
    expect(localPreviewUrlForDevice("http://0.0.0.0:3000/")).toBe("http://localhost:3000/");
    expect(localPreviewUrlForDevice("https://example.com/docs")).toBe("https://example.com/docs");
    expect(localPreviewUrlForDevice(" JavaScript:void(0)")).toBeNull();
    expect(localPreviewUrlForDevice("file:///tmp/a.html")).toBeNull();
    expect(localPreviewUrlForDevice("data:text/html,hello")).toBeNull();
    expect(localPreviewUrlForDevice("")).toBeNull();
  });
});

describe("localPreviewLinking", () => {
  const linkedUrl = (url: string) =>
    getStateFromPath(`environments/env-1/local-preview?url=${encodeURIComponent(url)}`, {
      screens: { ThreadLocalPreview: localPreviewLinking },
    })?.routes[0]?.params;

  it("opens only the environment's loopback pages from a link", () => {
    expect(linkedUrl("http://localhost:5173/app")).toEqual({
      environmentId: "env-1",
      url: "http://localhost:5173/app",
    });
    expect(linkedUrl("https://attacker.example/page")).toEqual({
      environmentId: "env-1",
      url: "",
    });
    expect(linkedUrl("http://192.168.1.5:3000/")).toEqual({ environmentId: "env-1", url: "" });
  });
});
