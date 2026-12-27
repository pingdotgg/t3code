import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { hasCloudPublicConfig, resolveCloudPublicConfig } from "./publicConfig.ts";

const RELAY_URL = "https://cloud.example.test";

beforeEach(() => {
  vi.stubEnv("VITE_HTTP_URL", "");
  vi.stubEnv("VITE_WS_URL", "");
  vi.stubEnv("VITE_HOSTED_APP_CHANNEL", "");
  vi.stubEnv("VITE_HOSTED_APP_URL", "https://app.example.test");
  vi.stubEnv("VITE_T3CODE_RELAY_URL", RELAY_URL);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("hasCloudPublicConfig", () => {
  it("uses the desktop build's cloud only when the frontend has none", () => {
    const desktopBridge = {
      connectConfig: { relayUrl: "https://desktop.example.test" },
      cloudAuth: {},
    };
    vi.stubGlobal("window", { desktopBridge });
    expect(resolveCloudPublicConfig().relayUrl).toBe(RELAY_URL);

    vi.stubEnv("VITE_T3CODE_RELAY_URL", "");
    expect(resolveCloudPublicConfig().relayUrl).toBe("https://desktop.example.test");
    expect(hasCloudPublicConfig()).toBe(true);

    vi.stubGlobal("window", { desktopBridge: { ...desktopBridge, connectConfig: null } });
    expect(hasCloudPublicConfig()).toBe(false);
  });

  it.each([
    ["https://code.example.test/settings", "https://code.example.test"],
    ["http://code.example.test/settings", null],
  ])("takes the cloud from the page's own origin: %s", (href, relayUrl) => {
    vi.stubEnv("VITE_T3CODE_RELAY_URL", "same-origin");
    vi.stubEnv("VITE_HOSTED_APP_URL", "");
    vi.stubGlobal("window", { location: new URL(href) });
    expect(resolveCloudPublicConfig().relayUrl).toBe(relayUrl);
    expect(hasCloudPublicConfig()).toBe(relayUrl !== null);
  });

  it("rejects an insecure relay URL", () => {
    vi.stubEnv("VITE_T3CODE_RELAY_URL", "http://cloud.example.test");
    expect(hasCloudPublicConfig()).toBe(false);
  });

  it.each([
    ["https://app.example.test/settings", true],
    ["http://localhost:3773/", false],
    ["https://machine.example.ts.net/", false],
  ])("in a browser, is limited to the hosted app: %s", (href, enabled) => {
    vi.stubGlobal("window", { location: new URL(href) });
    expect(hasCloudPublicConfig()).toBe(enabled);
  });

  it("needs a desktop shell that can sign in", () => {
    vi.stubGlobal("window", { desktopBridge: {} });
    expect(hasCloudPublicConfig()).toBe(false);
  });
});
