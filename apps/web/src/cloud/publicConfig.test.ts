import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { hasCloudPublicConfig, resolveCloudPublicConfig } from "./publicConfig.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("hasCloudPublicConfig", () => {
  it("reports T3 Connect as not configured even when env and the desktop bridge provide it", () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "pk_test_example");
    vi.stubEnv("VITE_CLERK_JWT_TEMPLATE", "t3-relay");
    vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://relay.example.test");
    vi.stubGlobal("window", {
      location: new URL("https://example.com"),
      desktopBridge: {
        connectConfig: {
          clerkPublishableKey: "pk_test_example",
          clerkJwtTemplate: "t3-relay",
          relayUrl: "https://relay.example.test",
        },
      },
    });

    expect(resolveCloudPublicConfig()).toMatchObject({
      clerkPublishableKey: null,
      clerkJwtTemplate: null,
      relayUrl: null,
    });
    expect(hasCloudPublicConfig()).toBe(false);
  });
});
