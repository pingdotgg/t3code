import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { afterEach, expect, it, vi } from "vite-plus/test";

import appleAppSiteAssociation from "../web/public/.well-known/apple-app-site-association.json";
import assetLinks from "../web/public/.well-known/assetlinks.json";

// Keep config parsing independent of local env files and build credentials.
// app.config.ts copies this into process.env, where an undefined value becomes the string "undefined".
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () =>
    Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => key === "APP_VARIANT" || key.startsWith("T3CODE_MOBILE_"),
      ),
    ),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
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

it("signs and ships a fork under its own Apple team and Expo project", async () => {
  vi.stubEnv("T3CODE_MOBILE_IOS_BUNDLE_ID", "com.example.fork");
  vi.stubEnv("T3CODE_MOBILE_APPLE_TEAM_ID", "TEAM123456");
  vi.stubEnv("T3CODE_MOBILE_APP_NAME", "Fork");
  vi.stubEnv("T3CODE_MOBILE_EAS_OWNER", "someone");
  vi.stubEnv("T3CODE_MOBILE_EAS_SLUG", "fork");
  vi.stubEnv("T3CODE_MOBILE_EAS_PROJECT_ID", "11111111-2222-3333-4444-555555555555");
  const config = await loadConfig("production");
  expect(config.name).toBe("Fork");
  expect(config.owner).toBe("someone");
  expect(config.slug).toBe("fork");
  expect(config.ios?.bundleIdentifier).toBe("com.example.fork");
  expect(config.ios?.appleTeamId).toBe("TEAM123456");
  expect(config.updates?.url).toBe("https://u.expo.dev/11111111-2222-3333-4444-555555555555");
  expect(config.extra?.eas?.projectId).toBe("11111111-2222-3333-4444-555555555555");
});

it("rejects a malformed fork bundle identifier", async () => {
  vi.stubEnv("T3CODE_MOBILE_IOS_BUNDLE_ID", "not a bundle id");
  await expect(loadConfig("production")).rejects.toThrow("T3CODE_MOBILE_IOS_BUNDLE_ID");
});
