import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { hasCloudPublicConfig, resolveCloudPublicConfig } from "../features/cloud/publicConfig";
import {
  clearRiparianMobileProfile,
  createRiparianRelayTokenProvider,
  setRiparianMobileProfile,
} from "./riparianAuth";

vi.mock("expo-constants", () => ({
  default: {
    expoConfig: {
      extra: {},
    },
  },
}));

afterEach(async () => {
  await clearRiparianMobileProfile();
  vi.unstubAllGlobals();
});

describe("riparianAuth mobile seam", () => {
  it("routes mobile cloud config to the custom relay URL in riparian mode without Clerk keys", () => {
    setRiparianMobileProfile({
      mode: "riparian",
      authBaseUrl: "http://192.168.1.20:8081/",
      relayUrl: "http://192.168.1.20:8787/",
      sessionToken: "sess-123",
      accountId: "user-1",
    });

    expect(resolveCloudPublicConfig()).toMatchObject({
      clerk: {
        publishableKey: null,
        jwtTemplate: "riparian",
      },
      relay: {
        url: "http://192.168.1.20:8787",
      },
    });
    expect(hasCloudPublicConfig()).toBe(true);
  });

  it("fetches and caches short-lived relay tokens from /api/v1/auth/relay-token", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          token: "jwt-relay-token",
          expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const provider = createRiparianRelayTokenProvider({
      authBaseUrl: "http://10.0.0.2:8081",
      sessionToken: "sess-abc",
    });

    expect(await provider()).toBe("jwt-relay-token");
    expect(await provider()).toBe("jwt-relay-token");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("http://10.0.0.2:8081/api/v1/auth/relay-token", {
      method: "GET",
      headers: { Authorization: "Bearer sess-abc" },
    });
  });
});
