import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { afterEach, expect, it, vi } from "vite-plus/test";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({ APP_VARIANT: process.env.APP_VARIANT }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined, env: Record<string, string> = {}) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  vi.stubEnv("TRUCODE_APP_VERSION", undefined);
  vi.stubEnv("TRUCODE_BUILD_NUMBER", undefined);
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  return (await import("./app.config.ts")).default;
}

function pluginOptions(config: Awaited<ReturnType<typeof loadConfig>>, name: string) {
  const entry = config.plugins?.find((plugin) => Array.isArray(plugin) && plugin[0] === name);
  return (entry as [string, Record<string, any>] | undefined)?.[1];
}

it.each(["prod"])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

// The phone app shows as The Hub but keeps the store ids it shipped with as TruHub, which
// TruSphere's release workflow checks and the stores cannot change.
it.each([
  [undefined, "The Hub", "com.trulyfree.truhub"],
  ["production", "The Hub", "com.trulyfree.truhub"],
  ["preview", "The Hub Preview", "com.trulyfree.truhub.preview"],
  ["development", "The Hub Dev", "com.trulyfree.truhub.dev"],
])("resolves only The Hub identity for APP_VARIANT=%j", async (value, name, identifier) => {
  const config = await loadConfig(value);
  expect(config.name).toBe(name);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.ios?.appleTeamId).toBe("KB5THR54XV");
  expect(config.android?.package).toBe(identifier);
  expect(config.ios?.entitlements?.["keychain-access-groups"]).toEqual([
    `$(AppIdentifierPrefix)${identifier}`,
  ]);
  expect(pluginOptions(config, "expo-widgets")).toMatchObject({
    bundleIdentifier: `${identifier}.widgets`,
    groupIdentifier: `group.${identifier}`,
  });
  expect(pluginOptions(config, "expo-sharing")?.ios).toMatchObject({
    extensionBundleIdentifier: `${identifier}.sharing`,
    appGroupId: `group.${identifier}`,
  });

  // Builds run in TruSphere: no upstream Expo owner or EAS project, and no OTA updates. A
  // placeholder project id stays because expo-observe throws at import without one, which leaves
  // a blank screen (the app never registers).
  expect(config.owner).toBeUndefined();
  expect(config.extra?.eas?.projectId).toBe("00000000-0000-4000-8000-000000000000");
  expect(config.updates).toEqual({ enabled: false });

  const resolved = JSON.stringify(config);
  for (const stale of [
    "t3tools",
    "pingdotgg",
    "ARK85ZXQ4Z",
    "u.expo.dev",
    "d763fcb8",
    "com.trulyfree.trucode",
    "com.trulyfree.thehub",
  ]) {
    expect(resolved).not.toContain(stale);
  }
  // The former name survives only in ids: the bundle ids, URL schemes and asset folder.
  expect(resolved.replace(/com\.trulyfree\.truhub[\w.]*|assets\/truhub\//g, "")).not.toMatch(
    /truhub/i,
  );
});

it.each([
  ["production", "production"],
  ["preview", "preview"],
])("uses the TruHub icons for APP_VARIANT=%j", async (value, tile) => {
  const config = await loadConfig(value);
  expect(config.icon).toBe(`./assets/truhub/${tile}-ios-1024.png`);
  expect(config.ios?.icon).toBe(`./assets/truhub/${tile}-ios-1024.png`);
  expect(config.android?.adaptiveIcon).toMatchObject({
    foregroundImage: "./assets/truhub/android-foreground.png",
    backgroundImage: `./assets/truhub/${tile}-android-background.png`,
    monochromeImage: "./assets/truhub/android-monochrome.png",
  });
  expect(JSON.stringify(config)).not.toMatch(/assets\/(prod|nightly)\//);
});

it("keeps copied thread links on the hosted app's host", async () => {
  const config = await loadConfig("production");
  const host = new URL(DEFAULT_HOSTED_APP_URL).host;
  expect(config.ios?.associatedDomains).toContain(`applinks:${host}`);
  expect(config.android?.intentFilters?.[0]?.data).toEqual([
    { scheme: "https", host, pathPrefix: "/threads/" },
  ]);
});

it("takes the version and build number from TruSphere's release env", async () => {
  const config = await loadConfig("production", {
    TRUCODE_APP_VERSION: "1.4.2",
    TRUCODE_BUILD_NUMBER: "57",
  });
  expect(config.version).toBe("1.4.2");
  expect(config.ios?.buildNumber).toBe("57");
  expect(config.android?.versionCode).toBe(57);
});

it.each([
  ["TRUCODE_APP_VERSION", "1.4"],
  ["TRUCODE_BUILD_NUMBER", "0"],
  ["TRUCODE_BUILD_NUMBER", "12a"],
])("rejects %s=%j", async (name, value) => {
  await expect(loadConfig("production", { [name]: value })).rejects.toThrow(name);
});

it.each([
  ["development", ["t3code-dev", "trucode-dev"]],
  ["preview", ["t3code-preview", "trucode-preview"]],
  ["production", ["t3code", "trucode"]],
])(
  "registers the fork's trucode scheme beside upstream's for APP_VARIANT=%j",
  async (value, schemes) => {
    const config = await loadConfig(value);
    expect(config.scheme).toEqual(schemes);
    expect(config.extra?.truCode?.scheme).toBe(schemes[1]);
  },
);

// The OS-facing copy names The Hub, never upstream or the former name.
it("brands permission prompts and widget descriptions", async () => {
  const config = await loadConfig("production");
  const upstreamName = ["T3", "Code"].join(" ");
  expect(JSON.stringify(config)).not.toContain(upstreamName);
  expect(config.ios?.infoPlist?.NSLocalNetworkUsageDescription).toBe(
    "Allow The Hub to connect to The Hub servers on your local network or tailnet.",
  );
});
