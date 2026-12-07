import type { EnvironmentTheme } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const publishedThemes = vi.hoisted(() => ({
  atom: null as unknown as import("effect/reactivity").Atom.Writable<ReadonlyArray<EnvironmentTheme> | null>,
  locked: null as unknown as import("effect/reactivity").Atom.Writable<string | null>,
  lockedThemes: null as unknown as import("effect/reactivity").Atom.Writable<
    ReadonlyArray<EnvironmentTheme>
  >,
}));
vi.mock(import("../state/server"), async () => {
  const { Atom } = await import("effect/reactivity");
  publishedThemes.atom = Atom.make<ReadonlyArray<EnvironmentTheme> | null>([]);
  publishedThemes.locked = Atom.make<string | null>(null);
  publishedThemes.lockedThemes = Atom.make<ReadonlyArray<EnvironmentTheme>>([]);
  return {
    themeServerEnvironmentThemesAtom: publishedThemes.atom,
    lockedDefaultThemeAtom: publishedThemes.locked,
    lockedThemeEnvironmentThemesAtom: publishedThemes.lockedThemes,
  } as never;
});
const refreshTheme = vi.hoisted(() => vi.fn());
vi.mock(import("./useTheme"), () => ({ refreshTheme }) as never);

import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  CUSTOM_THEMES_STORAGE_KEY,
  getThemeDefinition,
  invalidateCustomThemes,
  publishedThemeDefinitions,
} from "../themePalette";

const NIGHTFALL_THEME = {
  id: "nightfall",
  name: "Nightfall",
  appearance: "dark",
  canvas: "#1a1b26",
  accent: "#7aa2f7",
} as const;

afterEach(() => {
  appAtomRegistry.set(publishedThemes.atom, []);
  appAtomRegistry.set(publishedThemes.locked, null);
  appAtomRegistry.set(publishedThemes.lockedThemes, []);
  vi.unstubAllGlobals();
  invalidateCustomThemes();
});

describe("environment themes", () => {
  it("keeps seeds, partial palettes, and usable alternate appearances", () => {
    const theme = { name: "Shared", appearance: "dark" } as const;
    const definitions = publishedThemeDefinitions([
      NIGHTFALL_THEME,
      {
        ...theme,
        id: "partial",
        colors: { canvas: "not-a-color", text: "#ffffff", futureRole: "#ffffff" },
      },
      {
        ...theme,
        id: "light-variant",
        colors: { canvas: "not-a-color" },
        variants: { light: { canvas: "#eff1f5" } },
      },
    ]);

    expect(definitions.map((definition) => definition.id)).toEqual([
      "nightfall",
      "partial",
      "light-variant",
    ]);
  });

  // Routes without the old root sync component (/connect, prompt-link landings) never saw them.
  it("resolves published themes without a React subscriber mounted", () => {
    appAtomRegistry.set(publishedThemes.atom, [NIGHTFALL_THEME]);
    expect(getThemeDefinition("nightfall")?.label).toBe("Nightfall");

    appAtomRegistry.set(publishedThemes.atom, [{ ...NIGHTFALL_THEME, name: "Nightfall 2" }]);
    expect(getThemeDefinition("nightfall")?.label).toBe("Nightfall 2");
  });

  it("resolves a locked palette from the policy's environment, not a same-id custom theme", () => {
    const custom = { id: "nightfall", label: "Mine", appearance: "dark", colors: {} };
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) =>
          key === CUSTOM_THEMES_STORAGE_KEY ? JSON.stringify([custom]) : null,
      },
    });
    invalidateCustomThemes();
    expect(getThemeDefinition("nightfall")?.label).toBe("Mine");

    appAtomRegistry.set(publishedThemes.locked, "nightfall");
    appAtomRegistry.set(publishedThemes.lockedThemes, [NIGHTFALL_THEME]);
    expect(getThemeDefinition("nightfall")?.label).toBe("Nightfall");
  });
});
