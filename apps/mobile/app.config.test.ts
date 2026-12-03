import { afterEach, expect, it, vi } from "vite-plus/test";

import eas from "./eas.json";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () =>
    Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) =>
          key === "APP_VARIANT" ||
          key === "T3CODE_DISTRIBUTION" ||
          key.startsWith("T3CODE_WEB_") ||
          key.startsWith("T3CODE_MOBILE_") ||
          key.startsWith("T3CODE_IOS_PERSONAL_TEAM"),
      ),
    ),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

it("uses the fork router in native associations and the link settings sent to JavaScript", async () => {
  vi.stubEnv("T3CODE_WEB_ROUTER_URL", "https://fork.example.test");
  vi.stubEnv("T3CODE_WEB_LATEST_DOMAIN", "stable.fork.example.test");
  vi.stubEnv("T3CODE_WEB_NIGHTLY_DOMAIN", "nightly.fork.example.test");
  vi.stubEnv("T3CODE_MOBILE_CLERK_DOMAIN", "accounts.fork.example.test");
  const config = await loadConfig("production");
  expect(config.ios?.associatedDomains).toEqual([
    "applinks:accounts.fork.example.test",
    "webcredentials:accounts.fork.example.test",
    "applinks:fork.example.test",
  ]);
  expect(config.android?.intentFilters?.[0]?.data).toEqual([
    { scheme: "https", host: "fork.example.test", pathPrefix: "/threads/" },
  ]);
  expect(config.extra).toMatchObject({
    hostedAppUrl: "https://fork.example.test",
    hostedAppOrigins: [
      "https://fork.example.test",
      "https://stable.fork.example.test",
      "https://nightly.fork.example.test",
      // Accepted for pasted links only; generation uses hostedAppUrl.
      "https://app.t3.codes",
      "https://latest.app.t3.codes",
      "https://nightly.app.t3.codes",
    ],
  });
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
  [undefined, "io.github.ymsaki.t3codejp", "t3codejp"],
  ["production", "io.github.ymsaki.t3codejp", "t3codejp"],
  ["development", "io.github.ymsaki.t3codejp.dev", "t3codejp-dev"],
  ["preview", "io.github.ymsaki.t3codejp.preview", "t3codejp-preview"],
])(
  "isolates the fork's %s app and disables OTA without a fork project",
  async (appVariant, id, scheme) => {
    const config = await loadConfig(appVariant);
    expect(config.ios?.bundleIdentifier).toBe(id);
    expect(config.ios?.appleTeamId).toBeUndefined();
    expect(config.ios?.associatedDomains).toEqual([]);
    expect(config.android?.package).toBe(id);
    expect(config.android?.intentFilters).toEqual([]);
    expect(config.scheme).toBe(scheme);
    expect(config.owner).toBeUndefined();
    expect(config.updates).toMatchObject({ enabled: false });
    expect(config.updates?.url).toBeUndefined();
    expect(config.extra?.eas.projectId).toBeUndefined();
    expect(config.extra?.hostedAppUrl).toBe("");
  },
);

it.each(["fork-android", "fork-ios"] as const)(
  "binds %s to the fork's EAS project",
  async (profile) => {
    const projectId = "11223344-aabb-4cdd-8eff-123456789abc";
    for (const [key, value] of Object.entries(eas.build[profile].env)) vi.stubEnv(key, value);
    vi.stubEnv("T3CODE_MOBILE_EAS_OWNER", "fork-publisher");
    vi.stubEnv("T3CODE_MOBILE_EAS_PROJECT_ID", projectId);
    vi.stubEnv("T3CODE_MOBILE_APPLE_TEAM_ID", "FORKTEAM12");
    const config = await loadConfig("production");
    expect(config.owner).toBe("fork-publisher");
    expect(config.extra?.eas.projectId).toBe(projectId);
    expect(config.updates).toMatchObject({ enabled: true, url: `https://u.expo.dev/${projectId}` });
    expect(config.runtimeVersion).toEqual({ policy: "fingerprint" });
    expect(config.ios?.appleTeamId).toBe("FORKTEAM12");
  },
);

it.each([
  ["pingdotgg", "11223344-aabb-4cdd-8eff-123456789abc", "own Expo account and EAS project"],
  ["fork-publisher", "d763fcb8-d37c-41ea-a773-b54a0ab4a454", "own Expo account and EAS project"],
  [undefined, undefined, "OTA updates require a fork EAS project"],
])("rejects an incomplete or upstream fork OTA configuration", async (owner, project, error) => {
  vi.stubEnv("T3CODE_MOBILE_EAS_OWNER", owner);
  vi.stubEnv("T3CODE_MOBILE_EAS_PROJECT_ID", project);
  vi.stubEnv("T3CODE_MOBILE_UPDATES_ENABLED", "1");
  await expect(loadConfig("production")).rejects.toThrow(error);
});
