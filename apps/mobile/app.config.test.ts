import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { afterEach, expect, it, vi } from "vite-plus/test";

import appleAppSiteAssociation from "../web/public/.well-known/apple-app-site-association.json";
import assetLinks from "../web/public/.well-known/assetlinks.json";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({
    APP_VARIANT: process.env.APP_VARIANT,
    T3CODE_IOS_PERSONAL_TEAM: process.env.T3CODE_IOS_PERSONAL_TEAM,
    T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID: process.env.T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID,
  }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(
  variant: string | undefined,
  personalTeam?: { readonly enabled?: string; readonly bundleId?: string },
) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  vi.stubEnv("T3CODE_IOS_PERSONAL_TEAM", personalTeam?.enabled);
  vi.stubEnv("T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID", personalTeam?.bundleId);
  return (await import("./app.config.ts")).default;
}

type PluginEntry = NonNullable<Awaited<ReturnType<typeof loadConfig>>["plugins"]>[number];

function pluginOptions(plugins: readonly PluginEntry[] | undefined, name: string) {
  const entry = plugins?.find((plugin) => Array.isArray(plugin) && plugin[0] === name);
  return Array.isArray(entry) ? (entry[1] as Record<string, unknown>) : undefined;
}

it.each(["prod"])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "com.t3tools.t3code"],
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
  ["development", "com.t3tools.t3code.dev"],
  ["preview", "com.t3tools.t3code.preview"],
  ["production", "com.t3tools.t3code"],
] as const)(
  "derives every iOS identity from the %s bundle identifier",
  async (value, identifier) => {
    const config = await loadConfig(value);
    expect(config.ios?.bundleIdentifier).toBe(identifier);
    expect(config.ios?.entitlements?.["keychain-access-groups"]).toEqual([
      `$(AppIdentifierPrefix)${identifier}`,
    ]);
    expect(pluginOptions(config.plugins, "expo-widgets")).toMatchObject({
      bundleIdentifier: `${identifier}.widgets`,
      groupIdentifier: `group.${identifier}`,
    });
    expect(pluginOptions(config.plugins, "expo-sharing")?.ios).toMatchObject({
      enabled: true,
      extensionBundleIdentifier: `${identifier}.sharing`,
      appGroupId: `group.${identifier}`,
    });
    expect(pluginOptions(config.plugins, "@clerk/expo")?.appleSignIn).toBe(true);
    expect(config.plugins).toContain("./plugins/withShareExtensionDisplayName.cjs");
    expect(config.plugins).not.toContain("./plugins/withoutIosPersonalTeamCapabilities.cjs");
    expect(config.extra?.iosPersonalTeamBuild).toBe(false);
  },
);

it.each(["development", "preview", "production"] as const)(
  "uses the personal-team bundle identifier for the %s keychain group and drops team-only capabilities",
  async (value) => {
    const identifier = "com.example.t3code";
    const config = await loadConfig(value, { enabled: "1", bundleId: ` ${identifier} ` });
    expect(config.ios?.bundleIdentifier).toBe(identifier);
    expect(config.ios?.entitlements?.["keychain-access-groups"]).toEqual([
      `$(AppIdentifierPrefix)${identifier}`,
    ]);
    // Extension targets are not built, and sharing stays disabled with a matching identity.
    expect(pluginOptions(config.plugins, "expo-widgets")).toBeUndefined();
    expect(pluginOptions(config.plugins, "expo-sharing")?.ios).toMatchObject({
      enabled: false,
      extensionBundleIdentifier: `${identifier}.sharing`,
      appGroupId: `group.${identifier}`,
    });
    expect(pluginOptions(config.plugins, "@clerk/expo")?.appleSignIn).toBe(false);
    expect(config.plugins).not.toContain("./plugins/withShareExtensionDisplayName.cjs");
    expect(config.plugins).toContain("./plugins/withoutIosPersonalTeamCapabilities.cjs");
    expect(config.extra?.iosPersonalTeamBuild).toBe(true);
    // Android identity is unaffected by the iOS Personal Team override.
    expect(config.android?.package).not.toBe(identifier);
  },
);

it.each([undefined, "", "not-reverse-dns"])(
  "rejects T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID=%j for personal-team builds",
  async (bundleId) => {
    await expect(loadConfig("production", { enabled: "1", bundleId })).rejects.toThrow(
      "T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID must be a reverse-DNS identifier",
    );
  },
);
