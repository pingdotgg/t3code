import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { hasCloudPublicConfig, resolveCloudPublicConfig } from "./publicConfig.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("hasCloudPublicConfig", () => {
  it("defaults to the hosted OpenConnect relay when relay URL is not configured", () => {
    vi.stubEnv("VITE_T3CODE_RELAY_URL", "");

    expect(resolveCloudPublicConfig().relayUrl).toBe("https://relay.mvneves.dev");
    expect(hasCloudPublicConfig()).toBe(true);
  });

  it("returns false when relay URL is explicitly opted out with none", () => {
    vi.stubEnv("VITE_T3CODE_RELAY_URL", "none");

    expect(resolveCloudPublicConfig().relayUrl).toBeNull();
    expect(hasCloudPublicConfig()).toBe(false);
  });

  it("rejects an insecure relay URL", () => {
    vi.stubEnv("VITE_T3CODE_RELAY_URL", "http://relay.example.test");

    expect(hasCloudPublicConfig()).toBe(false);
  });

  describe("with a valid HTTPS relay URL", () => {
    beforeEach(() => {
      vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://relay.example.test");
    });

    it.each([
      "https://example.com",
      "https://nightly.app.example.com:443",
      "https://custom-selfhosted.internal",
      "http://localhost:3773",
      "https://machine.example.ts.net",
    ])("enables OpenConnect without a domain lock on %s", (origin) => {
      vi.stubGlobal("window", { location: new URL(origin) });

      expect(hasCloudPublicConfig()).toBe(true);
    });

    it("enables OpenConnect in the Electron shell", () => {
      vi.stubGlobal("window", { location: new URL("file:///app/index.html"), desktopBridge: {} });

      expect(hasCloudPublicConfig()).toBe(true);
    });

    it("defaults cliOAuthClientId to t3-cli and allows override", () => {
      expect(resolveCloudPublicConfig().cliOAuthClientId).toBe("t3-cli");

      vi.stubEnv("VITE_OPENCONNECT_CLI_CLIENT_ID", "custom-cli-id");
      expect(resolveCloudPublicConfig().cliOAuthClientId).toBe("custom-cli-id");
    });
  });
});
