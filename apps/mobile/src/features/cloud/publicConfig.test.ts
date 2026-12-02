import { describe, expect, it, vi } from "vite-plus/test";

import {
  hasCloudPublicConfig,
  resolveCloudPublicConfig,
  resolveCloudRedirectUri,
  resolveCloudUrlScheme,
} from "./publicConfig";

const mockConstants = vi.hoisted(() => ({
  expoConfig: {
    scheme: ["t3code-dev", "mncode-dev"] as string | string[] | undefined,
    extra: {} as Record<string, unknown>,
  },
}));

vi.mock("expo-constants", () => ({
  default: mockConstants,
}));

describe("resolveCloudPublicConfig", () => {
  it("rejects an insecure relay URL", () => {
    expect(
      resolveCloudPublicConfig({
        relay: { url: "http://relay.example.test" },
      }),
    ).toEqual({
      relay: {
        url: null,
      },
      observability: {
        tracesUrl: null,
        tracesDataset: null,
        tracesToken: null,
      },
    });
  });

  it("defaults to the hosted OpenConnect relay when unconfigured and allows opting out with none or null", () => {
    mockConstants.expoConfig.extra = {
      relay: { url: "https://relay.example.test" },
    };
    expect(resolveCloudPublicConfig().relay.url).toBe("https://relay.example.test");
    expect(hasCloudPublicConfig()).toBe(true);

    mockConstants.expoConfig.extra = {};
    expect(resolveCloudPublicConfig().relay.url).toBe("https://relay.mvneves.dev");
    expect(hasCloudPublicConfig()).toBe(true);

    mockConstants.expoConfig.extra = {
      relay: { url: "none" },
    };
    expect(resolveCloudPublicConfig().relay.url).toBeNull();
    expect(hasCloudPublicConfig()).toBe(false);

    mockConstants.expoConfig.extra = {
      relay: { url: null },
    };
    expect(resolveCloudPublicConfig().relay.url).toBeNull();
    expect(hasCloudPublicConfig()).toBe(false);
  });
});

describe("resolveCloudUrlScheme & resolveCloudRedirectUri", () => {
  it.each([
    { scheme: ["t3code-dev", "mncode-dev"], expected: "t3code-dev" },
    { scheme: ["t3code-preview", "mncode-preview"], expected: "t3code-preview" },
    { scheme: ["t3code", "mncode"], expected: "t3code" },
    { scheme: ["mncode-dev", "t3code-dev"], expected: "mncode-dev" },
    { scheme: "mncode", expected: "mncode" },
  ])("resolves parameterized scheme $expected", ({ scheme, expected }) => {
    expect(resolveCloudUrlScheme({ scheme })).toBe(expected);
    expect(resolveCloudRedirectUri({ scheme })).toBe(`${expected}://auth/callback`);
  });

  it.each([
    { appVariant: "development", expected: "t3code-dev" },
    { appVariant: "preview", expected: "t3code-preview" },
    { appVariant: "production", expected: "t3code" },
    { appVariant: undefined, expected: "t3code" },
  ])(
    "falls back by APP_VARIANT ($appVariant -> $expected) when scheme is omitted",
    ({ appVariant, expected }) => {
      expect(resolveCloudUrlScheme({ scheme: undefined, extra: { appVariant } })).toBe(expected);
      expect(resolveCloudRedirectUri({ scheme: undefined, extra: { appVariant } })).toBe(
        `${expected}://auth/callback`,
      );
    },
  );
});
