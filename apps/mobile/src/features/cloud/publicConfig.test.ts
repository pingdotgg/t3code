import { describe, expect, it, vi } from "vite-plus/test";

import { hasCloudPublicConfig, resolveCloudPublicConfig } from "./publicConfig";

vi.mock("expo-constants", () => ({
  default: {
    expoConfig: {
      extra: {},
    },
  },
}));

describe("resolveCloudPublicConfig", () => {
  it("returns no cloud configuration for an unconfigured build", () => {
    expect(resolveCloudPublicConfig({})).toEqual({
      clerk: {
        publishableKey: null,
      },
      spacetime: {
        url: null,
        database: null,
      },
      observability: {
        tracesUrl: null,
        tracesDataset: null,
        tracesToken: null,
      },
    });
  });

  it("normalizes statically injected cloud configuration", () => {
    expect(
      resolveCloudPublicConfig({
        clerk: { publishableKey: "  pk_test_example  " },
        spacetime: { url: " ws://127.0.0.1:3000 ", database: " t3-relay " },
        observability: {
          tracesUrl: " https://api.axiom.co/v1/traces ",
          tracesDataset: " mobile-traces ",
          tracesToken: " public-ingest-token ",
        },
      }),
    ).toEqual({
      clerk: {
        publishableKey: "pk_test_example",
      },
      spacetime: {
        url: "ws://127.0.0.1:3000",
        database: "t3-relay",
      },
      observability: {
        tracesUrl: "https://api.axiom.co/v1/traces",
        tracesDataset: "mobile-traces",
        tracesToken: "public-ingest-token",
      },
    });
  });

  it("needs Clerk and Spacetime for T3 Connect", () => {
    expect(hasCloudPublicConfig(resolveCloudPublicConfig({}))).toBe(false);
    expect(
      hasCloudPublicConfig(resolveCloudPublicConfig({ clerk: { publishableKey: "pk_test" } })),
    ).toBe(false);
    expect(
      hasCloudPublicConfig(
        resolveCloudPublicConfig({
          clerk: { publishableKey: "pk_test" },
          spacetime: { url: "wss://spacetime.example.test" },
        }),
      ),
    ).toBe(true);
  });
});
