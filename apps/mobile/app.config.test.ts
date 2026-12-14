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

// TruCode ships to TestFlight and Play internal testing under Truly Free's own identity.
it.each([
  [undefined, "TruCode", "com.trulyfree.trucode"],
  ["production", "TruCode", "com.trulyfree.trucode"],
  ["preview", "TruCode Preview", "com.trulyfree.trucode.preview"],
  ["development", "TruCode Dev", "com.trulyfree.trucode.dev"],
])("resolves only TruCode identity for APP_VARIANT=%j", async (value, name, identifier) => {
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

  // Builds run in TruSphere: no upstream Expo owner or EAS project, and no OTA updates.
  expect(config.owner).toBeUndefined();
  expect(config.extra?.eas?.projectId).toBeUndefined();
  expect(config.updates).toEqual({ enabled: false });

  const resolved = JSON.stringify(config);
  for (const upstream of ["t3tools", "pingdotgg", "ARK85ZXQ4Z", "u.expo.dev", "d763fcb8"]) {
    expect(resolved).not.toContain(upstream);
  }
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
])("registers the TruCode scheme beside upstream's for APP_VARIANT=%j", async (value, schemes) => {
  const config = await loadConfig(value);
  expect(config.scheme).toEqual(schemes);
  expect(config.extra?.truCode?.scheme).toBe(schemes[1]);
});
