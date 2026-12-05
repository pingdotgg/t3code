import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { afterEach, expect, it, vi } from "vite-plus/test";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({
    APP_VARIANT: process.env.APP_VARIANT,
    HALO_IOS_BUILD_NUMBER: process.env.HALO_IOS_BUILD_NUMBER,
  }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined, iosBuildNumber?: string) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  vi.stubEnv("HALO_IOS_BUILD_NUMBER", iosBuildNumber);
  return (await import("./app.config.ts")).default;
}

it.each(["prod", ""])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "com.columbuslabs.halo", "halo"],
  ["development", "com.columbuslabs.halo.dev", "halo-dev"],
  ["preview", "com.columbuslabs.halo.preview", "halo-preview"],
  ["production", "com.columbuslabs.halo", "halo"],
])("sets Halo's native identity for APP_VARIANT=%j", async (value, identifier, scheme) => {
  const config = await loadConfig(value);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
  expect(config.scheme).toBe(scheme);

  const host = new URL(DEFAULT_HOSTED_APP_URL).host;
  expect(config.ios?.associatedDomains).toContain("applinks:clerk.t3.codes");
  expect(config.ios?.associatedDomains).toContain("webcredentials:clerk.t3.codes");
  expect(config.ios?.associatedDomains).not.toContain(`applinks:${host}`);
  expect(config.android?.intentFilters?.flatMap((filter) => filter.data) ?? []).not.toContainEqual(
    expect.objectContaining({ host }),
  );
});

it("never pulls upstream OTA updates into Halo", async () => {
  const config = await loadConfig("production");
  expect(config.updates?.enabled).toBe(false);
  expect(config.updates?.url).toBeUndefined();
});

it("keeps the production iOS branding and signing identity", async () => {
  const config = await loadConfig("production");
  expect(config).toMatchObject({
    name: "Halo",
    slug: "halo",
    icon: "./assets/halo/icon.png",
    ios: {
      appleTeamId: "78PXX669LQ",
      icon: {
        light: "./assets/halo/icon.png",
        dark: "./assets/halo/icon.png",
        tinted: "./assets/halo/ios-tinted.png",
      },
      entitlements: {
        "keychain-access-groups": ["$(AppIdentifierPrefix)com.columbuslabs.halo"],
      },
    },
  });
  expect(config.plugins).toContainEqual([
    "expo-splash-screen",
    expect.objectContaining({
      image: "./assets/halo/splash.png",
      dark: expect.objectContaining({ image: "./assets/halo/splash.png" }),
    }),
  ]);
});

it("passes the TestFlight build number to Expo's iOS config", async () => {
  const config = await loadConfig("production", "42");
  expect(config.ios?.buildNumber).toBe("42");
});

it.each(["", "0", "1.2"])("rejects an invalid TestFlight build number %j", async (value) => {
  await expect(loadConfig("production", value)).rejects.toThrow(
    "HALO_IOS_BUILD_NUMBER must be a positive integer.",
  );
});
