import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { afterEach, expect, it, vi } from "vite-plus/test";

import appleAppSiteAssociation from "../web/public/.well-known/apple-app-site-association.json";
import assetLinks from "../web/public/.well-known/assetlinks.json";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => {
    const env: Record<string, string> = {};
    for (const key of [
      "APP_VARIANT",
      "MNCODE_IOS_BUNDLE_ID",
      "MNCODE_APPLE_TEAM_ID",
      "MNCODE_MOBILE_UPDATES_URL",
      "T3CODE_MOBILE_UPDATES_ENABLED",
      "T3CODE_IOS_PERSONAL_TEAM",
      "T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID",
    ]) {
      const value = process.env[key];
      if (value !== undefined) {
        env[key] = value;
      }
    }
    return env;
  },
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(
  variant: string | undefined,
  extraEnv: Readonly<Record<string, string | undefined>> = {},
) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  for (const [key, value] of Object.entries(extraEnv)) {
    vi.stubEnv(key, value);
  }
  return (await import("./app.config.ts")).default;
}

it.each(["prod", ""])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "com.t3tools.t3code"],
  ["development", "com.t3tools.t3code.dev"],
  ["preview", "com.t3tools.t3code.preview"],
  ["production", "com.t3tools.t3code"],
])("keeps the iOS and Android identifiers for APP_VARIANT=%j", async (value, identifier) => {
  const config = await loadConfig(value);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
  // Copied thread links open this app only while app.t3.codes lists it.
  const host = new URL(DEFAULT_HOSTED_APP_URL).host;
  expect(config.ios?.associatedDomains).toContain(`applinks:${host}`);
  expect(appleAppSiteAssociation.applinks.details[0]?.appIDs).toContain(
    `${config.ios?.appleTeamId}.${identifier}`,
  );
  expect(config.android?.intentFilters?.[0]?.data).toEqual([
    { scheme: "https", host, pathPrefix: "/threads/" },
  ]);
  expect(assetLinks.map((link) => link.target.package_name)).toContain(identifier);
});

it.each([
  [undefined, "mncode", ["t3code", "mncode"]],
  ["development", "mncode Dev", ["t3code-dev", "mncode-dev"]],
  ["preview", "mncode Preview", ["t3code-preview", "mncode-preview"]],
  ["production", "mncode", ["t3code", "mncode"]],
])("brands APP_VARIANT=%j as %s and registers both schemes", async (value, name, schemes) => {
  const config = await loadConfig(value);
  expect(config.name).toBe(name);
  expect(config.scheme).toEqual(schemes);
  expect(config.updates?.enabled).toBe(false);
  expect(config.updates?.url).toBeUndefined();
});

it("supports MNCODE_IOS_BUNDLE_ID, MNCODE_APPLE_TEAM_ID, and explicit OTA opt-in", async () => {
  const config = await loadConfig("production", {
    MNCODE_IOS_BUNDLE_ID: "com.mneves.mncode",
    MNCODE_APPLE_TEAM_ID: "TEAM123456",
    MNCODE_MOBILE_UPDATES_URL: "https://u.expo.dev/custom-mncode-project",
  });
  expect(config.ios?.bundleIdentifier).toBe("com.mneves.mncode");
  expect(config.ios?.appleTeamId).toBe("TEAM123456");
  expect(config.ios?.entitlements?.["keychain-access-groups"]).toEqual([
    "$(AppIdentifierPrefix)com.t3tools.t3code",
    "$(AppIdentifierPrefix)com.mneves.mncode",
  ]);
  expect(config.updates?.enabled).toBe(true);
  expect(config.updates?.url).toBe("https://u.expo.dev/custom-mncode-project");
});

it("never points a fork build at the upstream OTA feed, even with the legacy opt-in flag", async () => {
  const config = await loadConfig("production", { T3CODE_MOBILE_UPDATES_ENABLED: "1" });
  expect(config.updates?.enabled).toBe(false);
  expect(config.updates?.url).toBeUndefined();
});

it("keeps the existing keychain group first for Personal Team builds", async () => {
  const config = await loadConfig("development", {
    T3CODE_IOS_PERSONAL_TEAM: "1",
    T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID: "com.example.mncode.dev",
  });
  expect(config.ios?.bundleIdentifier).toBe("com.example.mncode.dev");
  expect(config.ios?.entitlements?.["keychain-access-groups"]).toEqual([
    "$(AppIdentifierPrefix)com.t3tools.t3code.dev",
    "$(AppIdentifierPrefix)com.example.mncode.dev",
  ]);
});
