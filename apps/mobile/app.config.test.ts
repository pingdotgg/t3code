// @effect-diagnostics nodeBuiltinImport:off - read the strings packaged in the widget extension.
import * as NodeFS from "node:fs";
import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { afterEach, expect, it, vi } from "vite-plus/test";

import appleAppSiteAssociation from "../web/public/.well-known/apple-app-site-association.json";
import assetLinks from "../web/public/.well-known/assetlinks.json";
import gtConfig from "./gt.config.json";
import turkish from "./locales/tr.json";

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

it("lists every GT catalog language as an iOS localization", async () => {
  const config = await loadConfig("production");
  const localizations: Array<string> = config.ios?.infoPlist?.CFBundleLocalizations;
  expect(localizations).toHaveLength(gtConfig.locales.length + 1);
  expect(localizations).toEqual(expect.arrayContaining(["en", "tr", "pt-BR", "zh-Hans"]));
  // Apple identifies Chinese localizations by script, so GT's Simplified "zh" must be "zh-Hans".
  expect(localizations).not.toContain("zh");
});

it("registers Turkish system strings and translates the generated widget configuration title", async () => {
  const config = await loadConfig("production");
  expect(config.locales?.tr).toBe("./locales/tr.json");
  const widgetsPlugin = config.plugins?.find(
    (plugin) => Array.isArray(plugin) && plugin[0] === "expo-widgets",
  );
  if (!Array.isArray(widgetsPlugin)) throw new Error("Missing expo-widgets plugin");
  const { widgets } = widgetsPlugin[1] as {
    widgets: Array<{
      name: string;
      displayName: string;
      ios?: { configuration?: { title: string } };
    }>;
  };
  const usage = widgets.find((widget) => widget.name === "SubscriptionUsage");
  expect(usage).toBeDefined();
  if (!usage?.ios?.configuration) throw new Error("Missing iOS usage widget configuration");
  const gallery = NodeFS.readFileSync(
    new URL("./locales/widgets/tr.lproj/Localizable.strings", import.meta.url),
    "utf8",
  );
  expect(gallery).toContain(
    `"${usage.displayName}" = "${turkish.android.subscription_usage_display_name}";`,
  );
  // Expo appends this suffix when it generates the App Intent's localized title.
  expect(gallery).toContain(
    `"${usage.ios.configuration.title} Configuration" = "Abonelik kullanımı ayarları";`,
  );
});
