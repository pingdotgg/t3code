import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  BUILT_IN_THEME_IDS,
  CUE_DARK_THEME_ID,
  CUE_LIGHT_THEME_ID,
} from "@t3tools/shared/themePalettes";

import {
  DEFAULT_THEME_PREFERENCE,
  getThemeColorsForMode,
  getThemeDefinition,
  getThemeModes,
  installCustomTheme,
  isKnownThemePreference,
  isReservedThemeId,
  parseThemeFile,
  resolveThemeAppearance,
  T3_CHAT_THEME,
  THEME_COLOR_ROLES,
  THEME_FILE_VERSION,
  themeAllowsSidebarArtwork,
  themeColorToHex,
  toCanonicalThemeColor,
  CUE_THEME,
} from "./themePalette";

function asHex(value: string): string {
  const hex = themeColorToHex(value);
  if (!hex) throw new Error(`Expected a theme color, received ${value}`);
  return hex.slice(0, 7);
}

function contrastRatio(first: string, second: string): number {
  const luminance = (value: string) =>
    [1, 3, 5]
      .map((offset) => Number.parseInt(asHex(value).slice(offset, offset + 2), 16) / 255)
      .map((channel) => (channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4))
      .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index]!, 0);
  const lighter = Math.max(luminance(first), luminance(second));
  const darker = Math.min(luminance(first), luminance(second));
  return (lighter + 0.05) / (darker + 0.05);
}

function memoryStorage(entries: Record<string, string> = {}): Storage {
  const store = new Map(Object.entries(entries));
  return {
    clear: () => store.clear(),
    getItem: (key) => store.get(key) ?? null,
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
    removeItem: (key) => void store.delete(key),
    setItem: (key, value) => void store.set(key, value),
  };
}

async function loadThemeHook(entries: Record<string, string> = {}) {
  vi.stubGlobal("window", { localStorage: memoryStorage(entries) });
  return import("./hooks/useTheme");
}

afterEach(() => {
  vi.resetModules();
  vi.unstubAllGlobals();
});

describe("Cue theme", () => {
  it("is a built-in with a reserved id, alongside the upstream library", () => {
    expect(getThemeDefinition(CUE_THEME.id)).toBe(CUE_THEME);
    expect(CUE_THEME.label).toBe("Cue");
    expect(isKnownThemePreference(CUE_THEME.id)).toBe(true);
    expect(isReservedThemeId(CUE_THEME.id)).toBe(true);
    // Mobile renders BUILT_IN_THEME_IDS, which this theme stays out of.
    expect(BUILT_IN_THEME_IDS).not.toContain(CUE_THEME.id);
    for (const id of BUILT_IN_THEME_IDS) expect(getThemeDefinition(id)?.id).toBe(id);

    expect(() => installCustomTheme({ ...CUE_THEME, label: "Mine" })).toThrow(
      'The theme id "cue" is reserved.',
    );
    expect(() =>
      parseThemeFile({
        version: THEME_FILE_VERSION,
        id: CUE_THEME.id,
        name: "Impostor",
        appearance: "light",
        colors: { canvas: "#ffffff" },
      }),
    ).toThrow('The theme id "cue" is reserved.');
  });

  it("is the default for a fresh install and follows the OS appearance", async () => {
    expect(DEFAULT_THEME_PREFERENCE).toBe(CUE_THEME.id);

    const fresh = await loadThemeHook();
    const theme = fresh.readThemePreference();
    expect(theme).toBe(CUE_THEME.id);
    const mode = fresh.readAppearanceModePreference(theme);
    expect(mode).toBe("system");
    expect(resolveThemeAppearance(theme, true, true, mode)).toBe("dark");
    expect(resolveThemeAppearance(theme, false, true, mode)).toBe("light");
  });

  it("replaces a preference that no longer resolves", async () => {
    const hook = await loadThemeHook({ "t3code:theme": "removed-custom-theme" });
    expect(hook.readThemePreference()).toBe(CUE_THEME.id);
  });

  it("keeps explicit choices, including the stock look and upstream themes", async () => {
    for (const stored of ["system", "light", "dark", T3_CHAT_THEME.id]) {
      vi.resetModules();
      const hook = await loadThemeHook({ "t3code:theme": stored });
      expect(hook.readThemePreference()).toBe(stored);
    }
    vi.resetModules();
    const pinned = await loadThemeHook({
      "t3code:theme": CUE_THEME.id,
      "t3code:theme-appearance-mode": "dark",
    });
    expect(pinned.readAppearanceModePreference(CUE_THEME.id)).toBe("dark");
  });

  it("defines every role in canonical OKLCH for light and dark", () => {
    expect(getThemeModes(CUE_THEME)).toEqual(["light", "dark"]);
    for (const mode of ["light", "dark"] as const) {
      const colors = getThemeColorsForMode(CUE_THEME, mode)!;
      expect(Object.keys(colors).toSorted()).toEqual([...THEME_COLOR_ROLES].toSorted());
      for (const value of Object.values(colors)) {
        expect(toCanonicalThemeColor(value)).toBe(value);
      }
    }
    // No artwork is drawn for this palette; the sidebar uses the pill fallback.
    expect(themeAllowsSidebarArtwork(CUE_THEME.id)).toBe(false);
  });

  it("keeps the Warm Linen Glass & Botanical Jade light and Velvet Charcoal Glass & Sage Jade dark surfaces", () => {
    const light = CUE_THEME.colors;
    const dark = CUE_THEME.variants!.dark!;
    const expectations = [
      [
        light,
        {
          canvas: "#f3f0e9",
          sidebar: "#e7e2d9",
          surface: "#faf8f4",
          sidebarRowHover: "#ded9cf",
          sidebarRowSelected: "#faf8f4",
          codeBackground: "#f3f0e9",
          border: "#e3ded4",
          input: "#d6d0c5",
          text: "#18201c",
          mutedForeground: "#55615a",
          messageAction: "#17604c",
          messageSurface: "#dfe8e1",
        },
      ],
      [
        dark,
        {
          canvas: "#1c1e22",
          sidebar: "#131417",
          surface: "#24262b",
          surfaceRaised: "#292b31",
          surfaceOverlay: "#2e3038",
          border: "#2d3036",
          muted: "#2a2c32",
          sidebarBorder: "#23252a",
          sidebarRowHover: "#202227",
          sidebarRowSelected: "#243430",
          codeBackground: "#15161a",
          text: "#ebeef4",
          messageAction: "#74b8a1",
          sidebarMutedForeground: "#9aa0ac",
        },
      ],
    ] as const;
    for (const [colors, expected] of expectations) {
      for (const [role, value] of Object.entries(expected)) {
        expect(asHex(colors[role as keyof typeof colors])).toBe(value);
      }
    }
    // No pure white or black anywhere, in either mode.
    for (const value of [...Object.values(light), ...Object.values(dark)]) {
      expect(["#ffffff", "#000000"]).not.toContain(asHex(value));
    }
    // Hover and selected rows stay visibly distinct in both modes.
    expect(light.sidebarRowSelected).not.toBe(light.sidebarRowHover);
    expect(dark.sidebarRowSelected).not.toBe(dark.sidebarRowHover);
    expect(dark.sidebarRowActive).toBe(dark.sidebarRowSelected);
  });

  it("passes the contrast floors upstream holds its built-in palettes to", () => {
    const palettes = [
      ["light", CUE_THEME.colors],
      ["dark", CUE_THEME.variants!.dark!],
    ] as const;
    for (const [mode, colors] of palettes) {
      expect(contrastRatio(colors.text, colors.canvas)).toBeGreaterThanOrEqual(7);
      const pairs = [
        ["textMuted", "canvas"],
        ["accentForeground", "accent"],
        ["toolbarControlForeground", "toolbarControl"],
        ["messageForeground", "messageSurface"],
        ["messageActionForeground", "messageAction"],
        ["messageActionForeground", "messageActionHover"],
        ["mutedForeground", "muted"],
        ["placeholder", "surfaceRaised"],
        ["secondaryForeground", "secondary"],
        ["accentSurfaceForeground", "accentSurface"],
        ["sidebarForeground", "sidebar"],
        ["sidebarMutedForeground", "sidebar"],
        ["sidebarMutedForeground", "sidebarRowSelected"],
        ["sidebarForeground", "sidebarRowSelected"],
        ["codeForeground", "codeBackground"],
        ["errorForeground", "errorSurface"],
        ["warningForeground", "warningSurface"],
        ["updateForeground", "updateSurface"],
      ] as const;
      for (const [foreground, background] of pairs) {
        // The light placeholder is that palette's softest tone, kept above 3:1.
        const floor = mode === "light" && foreground === "placeholder" ? 3 : 4.5;
        expect(
          contrastRatio(colors[foreground], colors[background]),
          `${mode} ${foreground} on ${background}`,
        ).toBeGreaterThanOrEqual(floor);
      }
    }
  });

  it("folds the old Cue Light and Cue Dark choices into Cue", async () => {
    for (const stored of [CUE_LIGHT_THEME_ID, CUE_DARK_THEME_ID]) {
      vi.resetModules();
      const hook = await loadThemeHook({ "t3code:theme": stored });
      expect(hook.readThemePreference()).toBe(CUE_THEME.id);
      expect(getThemeDefinition(stored)?.id).toBe(CUE_THEME.id);
      expect(isReservedThemeId(stored)).toBe(true);
    }
  });
});
