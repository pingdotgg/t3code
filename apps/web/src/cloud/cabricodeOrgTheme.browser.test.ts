import type { CabriCodeOrgWorkspaceDefaults } from "@t3tools/contracts/cabricodeCloud";
import { createVividThemeColors } from "@t3tools/shared/themeColors";
import { expect, it, vi } from "vite-plus/test";

async function setup() {
  localStorage.clear();
  vi.resetModules();
  const [state, adoption, theme, palette] = await Promise.all([
    import("./cabricodeOrgDefaultsState"),
    import("./cabricodeOrgTheme"),
    import("../hooks/useTheme"),
    import("../themePalette"),
  ]);
  const stop = adoption.startOrgThemeAdoption();
  return { ...state, ...theme, ...palette, [Symbol.dispose]: stop };
}

const stored = (orgId: string, themeLocked: boolean): string =>
  JSON.stringify({
    orgId,
    organizationName: orgId,
    themes: [
      {
        themeId: "brand",
        label: "Brand",
        definition: {
          appearance: "dark",
          colors: createVividThemeColors("dark", "#101014", "#cc3300"),
        },
      },
    ],
    defaultThemeId: "brand",
    defaultThemeSetAt: "2026-12-01T10:00:00.000Z",
    themeLocked,
    defaultAppearance: null,
    defaultAppearanceSetAt: null,
    defaultSidebarRowLayout: null,
    defaultSidebarRowLayoutSetAt: null,
    recommendedModels: [],
    hiddenModels: [],
    defaultProvider: null,
    defaultModel: null,
  } satisfies Record<keyof CabriCodeOrgWorkspaceDefaults, unknown>);

it("enforces a locked theme over every choice, and gives the choice back with the organization", async () => {
  using app = await setup();
  app.setTheme("ocean");

  app.storeOrgDefaults(stored("acme", true));
  app.setTheme("grove");

  expect(app.getThemeSnapshot().theme).toBe("org:acme:brand");
  expect(app.getThemeDefinition("org:acme:brand")?.label).toBe("Brand");

  app.storeOrgDefaults(null);

  expect(app.getThemeSnapshot().theme).toBe("grove");
  expect(app.getThemeDefinition("org:acme:brand")).toBeNull();
});

it("suggests a default once, and removes the last organization's theme on a switch", async () => {
  using app = await setup();

  app.storeOrgDefaults(stored("acme", false));
  expect(app.getThemeSnapshot().theme).toBe("org:acme:brand");

  app.setTheme("ocean");
  app.storeOrgDefaults(null);
  app.storeOrgDefaults(stored("acme", false));
  expect(app.getThemeSnapshot().theme).toBe("ocean");

  app.setTheme("org:acme:brand");
  app.storeOrgDefaults(stored("globex", false));
  expect(app.getThemeSnapshot().theme).toBe("org:globex:brand");
  expect(app.getThemeDefinition("org:acme:brand")).toBeNull();
});
