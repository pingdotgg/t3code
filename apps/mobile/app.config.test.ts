import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { afterEach, expect, it, vi } from "vite-plus/test";

import appleAppSiteAssociation from "../web/public/.well-known/apple-app-site-association.json";
import assetLinks from "../web/public/.well-known/assetlinks.json";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({ APP_VARIANT: process.env.APP_VARIANT }),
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

it("shares one combined camera permission string across expo-camera and expo-image-picker", async () => {
  const config = await loadConfig("production");
  const plugins = config.plugins ?? [];
  const findPluginOptions = (name: string): Record<string, unknown> | undefined => {
    const entry = plugins.find((plugin) => Array.isArray(plugin) && plugin[0] === name);
    return Array.isArray(entry) && typeof entry[1] === "object" && entry[1] !== null
      ? (entry[1] as Record<string, unknown>)
      : undefined;
  };

  const camera = findPluginOptions("expo-camera");
  const imagePicker = findPluginOptions("expo-image-picker");

  expect(typeof camera?.cameraPermission).toBe("string");
  expect(camera?.cameraPermission).toContain("QR");
  expect(camera?.cameraPermission).toContain("photos");
  expect(imagePicker?.cameraPermission).toBe(camera?.cameraPermission);
  expect(imagePicker?.photosPermission).toBe(false);
  expect(imagePicker?.microphonePermission).toEqual(expect.stringMatching(/\S/));
});
