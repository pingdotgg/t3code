import { afterEach, expect, it, vi } from "vite-plus/test";

let repoEnv: Record<string, string> = {};

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({ ...repoEnv, APP_VARIANT: process.env.APP_VARIANT }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined, env: Record<string, string> = {}) {
  repoEnv = env;
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  return (await import("./app.config.ts")).default;
}

it.each(["prod"])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it("builds under CabriCode's own identifiers", async () => {
  const config = await loadConfig(undefined);
  expect(config.scheme).toBe("cabricode");
  expect(config.ios?.bundleIdentifier).toBe("com.cabricode.mobile");
  expect(config.android?.package).toBe("com.cabricode.mobile");
});

it("reaches no publisher's services until its environment names them", async () => {
  const unconfigured = await loadConfig(undefined);
  expect(unconfigured.updates).toMatchObject({ enabled: false });
  expect(unconfigured.updates?.url).toBeUndefined();
  expect(unconfigured.owner).toBeUndefined();
  expect(unconfigured.ios?.appleTeamId).toBeUndefined();
  expect(unconfigured.ios?.associatedDomains).toBeUndefined();
  expect(unconfigured.android?.intentFilters).toBeUndefined();

  const configured = await loadConfig(undefined, {
    T3CODE_EAS_PROJECT_ID: "project-1",
    T3CODE_HOSTED_APP_URL: "https://app.example.com",
  });
  expect(configured.updates).toMatchObject({
    enabled: true,
    url: "https://u.expo.dev/project-1",
  });
  expect(configured.ios?.associatedDomains).toEqual(["applinks:app.example.com"]);
  expect(configured.android?.intentFilters?.[0]?.data).toEqual([
    { scheme: "https", host: "app.example.com", pathPrefix: "/threads/" },
  ]);
});
