// @effect-diagnostics nodeBuiltinImport:off - reads the stylesheet the calm contrast checks guard.
import { describe, expect, it, vi } from "vite-plus/test";
import { converter } from "culori/fn";
import * as NodeFS from "node:fs";
import { BUILT_IN_THEMES } from "@t3tools/shared/themePalettes";

import { CONTEXT_CHIP_ACCENTS, contextChipColorVariable } from "./lib/contextChipAccents";
import { appAtomRegistry } from "./rpc/atomRegistry";

import {
  applyThemeColorPreview,
  applyThemePalette,
  applyThemePalettePreview,
  CALM_STATUS_VARIABLES,
  CALM_DONE_UNREAD_VARIABLE,
  calmStatusVariables,
  canonicalThemePreference,
  contextChipVariables,
  getThemeDefinition,
  getThemeColorsForMode,
  getThemeModes,
  getThemePreviewAppearance,
  getThemePreviewKind,
  getThemePreviewSidebarArtwork,
  getCustomThemes,
  getStandardPaintedThemeColors,
  diffToolVariables,
  getStandardThemeColors,
  getStoredCustomThemeCollection,
  invalidateCustomThemes,
  installCustomTheme,
  parseThemeFile,
  parseThemeHalves,
  publishedThemeDefinitions,
  removeCustomTheme,
  replaceCustomThemeCollection,
  resolveDesktopTheme,
  resolveThemeAppearance,
  serializeThemeFile,
  T3_CHAT_THEME,
  GROVE_THEME,
  updateCustomTheme,
  updateThemeColorFamily,
  CUSTOM_THEMES_STORAGE_KEY,
  createVividThemeColors,
  getDefaultThemeColors,
  themeColorToHex,
  toCanonicalThemeColor,
  THEME_FILE_VERSION,
  DEFAULT_APPEARANCE_SCHEDULE,
  msUntilNextScheduleBoundary,
  parseAppearanceSchedule,
  scheduledAppearanceAt,
  standardThemeForMode,
  THEME_PREVIEW_ID,
  themeColorContrast,
} from "./themePalette";

function asHex(value: string): string {
  const hex = themeColorToHex(value);
  if (!hex) throw new Error(`Expected a theme color, received ${value}`);
  return hex.slice(0, 7);
}

function canonical(value: string): string {
  const color = toCanonicalThemeColor(value);
  if (!color) throw new Error(`Expected a theme color, received ${value}`);
  return color;
}

const contrastRatio = themeColorContrast;

describe("theme files", () => {
  it("gives non-Latin theme names distinct stable ids", () => {
    const file = {
      version: THEME_FILE_VERSION,
      appearance: "dark",
      colors: { canvas: "#101820" },
    };
    const night = parseThemeFile({ ...file, name: "夜" });
    expect(parseThemeFile({ ...file, name: "朝" }).id).not.toBe(night.id);
    expect(parseThemeFile({ ...file, name: " 夜 " }).id).toBe(night.id);
  });

  it("keeps built-in and standard search pairs readable and distinct from inline code", () => {
    const toOklab = converter("oklab");
    const distance = (first: string, second: string) => {
      const a = toOklab(first)!;
      const b = toOklab(second)!;
      return Math.hypot(a.l - b.l, a.a - b.a, a.b - b.b);
    };
    const palettes = [
      getStandardThemeColors("light"),
      getStandardThemeColors("dark"),
      ...BUILT_IN_THEMES.flatMap((theme) => [theme.colors, ...Object.values(theme.variants ?? {})]),
    ];
    for (const colors of palettes) {
      expect(
        contrastRatio(colors.searchMatchForeground, colors.searchMatchBackground),
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(colors.searchMatchActiveForeground, colors.searchMatchActiveBackground),
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        distance(colors.searchMatchBackground, colors.searchMatchActiveBackground),
      ).toBeGreaterThan(0.14);
      for (const background of [colors.muted, colors.messageSurface, colors.codeBackground]) {
        expect(distance(colors.searchMatchBackground, background)).toBeGreaterThan(0.08);
        expect(distance(colors.searchMatchActiveBackground, background)).toBeGreaterThan(0.08);
      }
    }
  });

  it("derives an imported palette from top-level canvas and accent like a published theme", () => {
    const theme = parseThemeFile({
      version: THEME_FILE_VERSION,
      name: "Teal",
      appearance: "dark",
      canvas: "#0b1a1e",
      accent: "#f08a2c",
      colors: { sidebar: "#0f2126" },
    });

    expect(theme.colors.canvas).toBe(canonical("#0b1a1e"));
    expect(theme.colors.accent).toBe(canonical("#f08a2c"));
    expect(theme.colors.sidebar).toBe(canonical("#0f2126"));
  });

  it("round-trips custom search colours and fills them in for older theme files", () => {
    const legacy = parseThemeFile({
      version: THEME_FILE_VERSION,
      name: "Legacy",
      appearance: "dark",
      colors: { canvas: "#101010" },
    });
    expect(legacy.colors.searchMatchBackground).toBe(
      getDefaultThemeColors("dark").searchMatchBackground,
    );
    const theme = parseThemeFile({
      version: THEME_FILE_VERSION,
      name: "Search",
      appearance: "dark",
      colors: {
        searchMatchBackground: "#224466",
        searchMatchForeground: "#ffffff",
        searchMatchActiveBackground: "#aaddff",
        searchMatchActiveForeground: "#112233",
      },
      variants: { light: { searchMatchBackground: "#ddeeff", searchMatchForeground: "#112233" } },
    });
    const restored = parseThemeFile(JSON.parse(serializeThemeFile(theme)));
    expect(restored.colors).toEqual(theme.colors);
    expect(restored.variants).toEqual(theme.variants);
  });

  it("round-trips status roles through a theme file and drops invalid entries", () => {
    const theme = parseThemeFile({
      version: THEME_FILE_VERSION,
      name: "Roles",
      appearance: "dark",
      colors: { canvas: "#101010" },
      statusRoles: {
        dark: { attentionForeground: "#ffaa00", alarmSurface: "not a color", bogus: "#ffffff" },
        light: { calmForeground: "nope" },
        sepia: { calmForeground: "#ffffff" },
      },
    });
    expect(Object.keys(theme.statusRoles ?? {})).toEqual(["dark"]);
    expect(Object.keys(theme.statusRoles?.dark ?? {})).toEqual(["attentionForeground"]);
    expect(parseThemeFile(JSON.parse(serializeThemeFile(theme))).statusRoles).toEqual(
      theme.statusRoles,
    );
  });

  it("round-trips diff and tool roles through a theme file and drops invalid entries", () => {
    const theme = parseThemeFile({
      version: THEME_FILE_VERSION,
      name: "Signals",
      appearance: "dark",
      colors: { canvas: "#101010" },
      diffToolRoles: {
        dark: {
          diffAdded: "#33cc66",
          diffHunkSurface: "not a color",
          toolErrorSurface: "#ff0000",
          bogus: "#ffffff",
        },
        sepia: { diffAdded: "#ffffff" },
      },
    });
    expect(Object.keys(theme.diffToolRoles ?? {})).toEqual(["dark"]);
    expect(Object.keys(theme.diffToolRoles?.dark ?? {})).toEqual(["diffAdded"]);
    expect(parseThemeFile(JSON.parse(serializeThemeFile(theme))).diffToolRoles).toEqual(
      theme.diffToolRoles,
    );
    expect(
      "diffToolRoles" in
        parseThemeFile({
          version: THEME_FILE_VERSION,
          name: "Plain",
          appearance: "dark",
          colors: { canvas: "#101010" },
        }),
    ).toBe(false);
  });

  it("emits no row surface variables for a theme that leaves them derived", () => {
    const colors = getStandardThemeColors("light");
    const derived = diffToolVariables(colors, undefined, "light");
    const explicit = diffToolVariables(
      colors,
      {
        diffAdded: "#116611",
        diffRemoved: "#991111",
        diffHunk: "#555555",
        toolRunning: "#1a3f99",
        toolSuccess: "#116611",
        toolError: "#991111",
        diffAddedSurface: "#e6ffe6",
        diffRemovedSurface: "#ffe6e6",
        diffHunkSurface: "#f0f0f0",
      },
      "light",
    );
    expect(explicit["--diff-role-added"]).toBe("#116611");
    expect(explicit["--diff-role-added-surface"]).toBe("#e6ffe6");
    expect(Object.keys(derived).filter((name) => name.endsWith("-surface"))).toEqual([]);
    expect(derived).toMatchInlineSnapshot(`
      {
        "--diff-role-added": "#047857",
        "--diff-role-hunk": "#68686a",
        "--diff-role-removed": "#b91c1c",
        "--tool-role-error": "oklch(0.509494 0.208583 28.513)",
        "--tool-role-running": "#1d4ed8",
        "--tool-role-success": "#047857",
      }
    `);
  });

  it("keeps a theme without status roles free of the field", () => {
    const theme = parseThemeFile({
      version: THEME_FILE_VERSION,
      name: "Plain",
      appearance: "dark",
      colors: { canvas: "#101010" },
    });
    expect("statusRoles" in theme).toBe(false);
  });

  it.each(["searchMatchBackground", "searchMatchActiveBackground"] as const)(
    "editing %s derives readable text without changing the other match or warning colours",
    (role) => {
      const original = getDefaultThemeColors("dark");
      const foreground =
        role === "searchMatchBackground" ? "searchMatchForeground" : "searchMatchActiveForeground";
      for (const value of ["#ffffff", "#000000", "#33669980"]) {
        const updated = updateThemeColorFamily("dark", original, role, value);
        expect(contrastRatio(updated[foreground], updated[role])).toBeGreaterThanOrEqual(4.5);
        for (const key of Object.keys(original) as Array<keyof typeof original>) {
          if (key !== role && key !== foreground) expect(updated[key]).toBe(original[key]);
        }
      }
    },
  );

  it("derives readable, distinctive vivid palettes from exact seeds", () => {
    const seeds: ReadonlyArray<["light" | "dark", string, string]> = [
      ["light", "#f4f9f2", "#1d8a4e"],
      ["dark", "#101a2c", "#4f8fe8"],
      ["dark", "#211a23", "#df5398"],
      ["light", "#fdf6ec", "#c2571b"],
      ["light", "#111827", "#8ab4f8"],
      ["dark", "#f5ecf5", "#a84370"],
    ];
    const channels = (value: string) =>
      [1, 3, 5].map((index) => Number.parseInt(asHex(value).slice(index, index + 2), 16)) as [
        number,
        number,
        number,
      ];
    for (const [appearance, canvas, accent] of seeds) {
      const colors = createVividThemeColors(appearance, canvas, accent);
      expect(colors.canvas).toMatch(/^oklch\(/);
      expect(colors.accent).toMatch(/^oklch\(/);
      expect(asHex(colors.canvas)).toBe(canvas);
      expect(asHex(colors.accent)).toBe(accent);
      expect(contrastRatio(colors.text, colors.canvas)).toBeGreaterThanOrEqual(7);
      expect(contrastRatio(colors.textMuted, colors.canvas)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(colors.textMuted, colors.canvas)).toBeLessThan(5.5);
      expect(contrastRatio(colors.mutedForeground, colors.muted)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(colors.mutedForeground, colors.muted)).toBeLessThan(
        contrastRatio(colors.text, colors.muted),
      );
      expect(contrastRatio(colors.placeholder, colors.surfaceRaised)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(colors.placeholder, colors.surfaceRaised)).toBeLessThan(
        contrastRatio(colors.text, colors.surfaceRaised),
      );
      expect(colors.secondaryLabel).toBe(colors.textMuted);
      expect(contrastRatio(colors.accentForeground, colors.accent)).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(colors.searchMatchForeground, colors.searchMatchBackground),
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(colors.searchMatchActiveForeground, colors.searchMatchActiveBackground),
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(colors.messageActionForeground, colors.messageAction),
      ).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(colors.messageForeground, colors.messageSurface)).toBeGreaterThanOrEqual(
        4.5,
      );
      expect(contrastRatio(colors.secondaryForeground, colors.secondary)).toBeGreaterThanOrEqual(
        4.5,
      );
      expect(contrastRatio(colors.sidebarForeground, colors.sidebar)).toBeGreaterThanOrEqual(4.5);
      expect(colors.messageAction).not.toBe(colors.accent);
      expect(asHex(colors.update)).toBe(accent);
      const [errorRed, errorGreen, errorBlue] = channels(colors.error);
      expect(errorRed).toBeGreaterThan(errorGreen * 2);
      expect(errorRed).toBeGreaterThan(errorBlue * 2);
      expect(contrastRatio(colors.error, "#ffffff")).toBeGreaterThanOrEqual(2.5);
      expect(contrastRatio(colors.errorForeground, colors.errorSurface)).toBeGreaterThanOrEqual(
        4.5,
      );
      const [warnRed, warnGreen, warnBlue] = channels(colors.warning);
      expect(warnRed).toBeGreaterThan(warnBlue);
      expect(warnGreen).toBeGreaterThan(warnBlue);
    }
  });

  it("decodes literal CSS color formats into OKLCH without dropping alpha", () => {
    const theme = parseThemeFile({
      version: THEME_FILE_VERSION,
      name: "Translucent",
      appearance: "light",
      colors: {
        canvas: "oklch(62% 0.2 280deg / 50%)",
        accent: "#abcd",
        focus: "rgb(10 20 30 / 50%)",
        error: "hsl(350 80% 50%)",
        warning: "hwb(45 10% 20%)",
        update: "lab(60% 40 30)",
        messageAction: "lch(60% 50 120)",
        sidebar: "oklab(0.6 0.1 -0.1)",
        terminalCursor: "color(display-p3 0.8 0.2 0.3)",
        terminalSelection: "rebeccapurple",
        terminalScrollbar: "transparent",
        terminalScrollbarHover: "rgb(10 20 30 / none)",
      },
    });

    expect(theme.colors.canvas).toBe("oklch(0.62 0.2 280 / 0.5)");
    expect(theme.colors.accent).toBe(canonical("#abcd"));
    expect(themeColorToHex(theme.colors.accent)).toBe("#aabbccdd");
    expect(themeColorToHex(theme.colors.focus)).toBe("#0a141e80");
    expect(themeColorToHex(theme.colors.terminalSelection)).toBe("#663399");
    expect(theme.colors.terminalScrollbar).toBe("oklch(0 0 0 / 0)");
    expect(themeColorToHex(theme.colors.terminalScrollbarHover)).toBe("#0a141e00");
    for (const role of [
      "error",
      "warning",
      "update",
      "messageAction",
      "sidebar",
      "terminalCursor",
    ] as const) {
      expect(theme.colors[role]).toMatch(/^oklch\(/);
    }
  });

  it("gamut maps extreme finite OKLCH chroma from theme files", () => {
    const theme = parseThemeFile({
      version: THEME_FILE_VERSION,
      name: "Extreme chroma",
      appearance: "light",
      colors: { accent: "oklch(0.5 1e303 0)" },
    });

    expect(theme.colors.accent).toBe("oklch(0.5 1e+303 0)");
    expect(themeColorToHex(theme.colors.accent)).toBe("#b5005e");
  });

  it("keeps optional light and dark palettes under one theme id", () => {
    const theme = parseThemeFile({
      version: THEME_FILE_VERSION,
      id: "aurora",
      name: "Aurora",
      appearance: "light",
      colors: { canvas: "#f8fbff", text: "#10243d" },
      variants: {
        dark: { canvas: "#101827", text: "#eef5ff" },
      },
      css: "[data-chat-header] { border-bottom: 1px solid red; }",
    });

    expect(JSON.parse(serializeThemeFile(theme)).css).toBe(theme.css);
    expect(getThemeModes(theme)).toEqual(["light", "dark"]);
    expect(getThemeColorsForMode(theme, "dark")).toMatchObject({
      canvas: canonical("#101827"),
      text: canonical("#eef5ff"),
    });
    expect(getThemeModes(T3_CHAT_THEME)).toEqual(["light", "dark"]);
    expect(resolveThemeAppearance(T3_CHAT_THEME.id, true, true)).toBe("dark");
    expect(resolveDesktopTheme(T3_CHAT_THEME.id, true)).toBe("system");
    expect(resolveThemeAppearance(T3_CHAT_THEME.id, false, false, "dark")).toBe("dark");
    expect(resolveDesktopTheme(T3_CHAT_THEME.id, false, "dark")).toBe("dark");
    expect(JSON.parse(serializeThemeFile(theme)).variants.dark).toMatchObject({
      canvas: canonical("#101827"),
      text: canonical("#eef5ff"),
    });
  });

  it("preserves valid imported-theme collections and drops malformed metadata", () => {
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) =>
          key === CUSTOM_THEMES_STORAGE_KEY
            ? JSON.stringify([
                {
                  id: "github-dark",
                  label: "GitHub Dark",
                  appearance: "dark",
                  colors: { canvas: "#0d1117" },
                  collection: { id: "open-vsx:github.github-vscode-theme", label: "GitHub Theme" },
                },
                {
                  id: "github-light",
                  label: "GitHub Light",
                  appearance: "light",
                  colors: { canvas: "#ffffff" },
                  collection: { id: "bad collection id", label: "GitHub Theme" },
                },
              ])
            : null,
      },
    });

    invalidateCustomThemes();
    expect(getCustomThemes()).toMatchObject([
      { collection: { id: "open-vsx:github.github-vscode-theme", label: "GitHub Theme" } },
      { id: "github-light" },
    ]);
    expect(getCustomThemes()[1]).not.toHaveProperty("collection");

    vi.unstubAllGlobals();
    invalidateCustomThemes();
  });

  it("atomically replaces an imported collection and removes stale variants", () => {
    const collection = { id: "open-vsx:demo.theme", label: "Demo Theme" };
    const personalTheme = {
      id: "personal",
      label: "Personal",
      appearance: "dark",
      colors: { canvas: "#111111", futureRole: "hsl(10 20% 30%)" },
      futureMetadata: { version: 2 },
    };
    const stored = new Map<string, string>([
      [
        CUSTOM_THEMES_STORAGE_KEY,
        JSON.stringify([
          personalTheme,
          {
            id: "old-light",
            label: "Old Light",
            appearance: "light",
            colors: { canvas: "#ffffff" },
            collection,
          },
          {
            id: "removed-dark",
            label: "Removed Dark",
            appearance: "dark",
            colors: { canvas: "#000000" },
            collection,
          },
        ]),
      ],
    ]);
    const setItem = vi.fn((key: string, value: string) => stored.set(key, value));
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem,
      },
    });

    invalidateCustomThemes();
    const expectedCollection = getStoredCustomThemeCollection(collection.id);
    getCustomThemes();
    const concurrentlyAddedTheme = {
      id: "other-tab",
      label: "Other Tab",
      appearance: "dark",
      colors: { canvas: "#222222" },
    };
    stored.set(
      CUSTOM_THEMES_STORAGE_KEY,
      JSON.stringify([
        ...JSON.parse(stored.get(CUSTOM_THEMES_STORAGE_KEY) ?? "[]"),
        concurrentlyAddedTheme,
      ]),
    );
    const replacement = [
      {
        ...parseThemeFile({
          version: THEME_FILE_VERSION,
          id: "old-light",
          name: "New Light",
          appearance: "light",
          colors: { canvas: "#fafafa" },
        }),
        collection,
      },
      {
        ...parseThemeFile({
          version: THEME_FILE_VERSION,
          id: "new-dark",
          name: "New Dark",
          appearance: "dark",
          colors: { canvas: "#101010" },
        }),
        collection,
      },
    ];

    expect(
      replaceCustomThemeCollection(collection.id, replacement, { expectedCollection }),
    ).toEqual(replacement);
    expect(getCustomThemes().map((theme) => theme.id)).toEqual([
      "personal",
      "old-light",
      "new-dark",
      "other-tab",
    ]);
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(JSON.parse(stored.get(CUSTOM_THEMES_STORAGE_KEY) ?? "[]")[0]).toEqual(personalTheme);

    vi.unstubAllGlobals();
    invalidateCustomThemes();
  });

  it("canonicalizes explicit writes without migrating untouched themes", () => {
    const stored = new Map<string, string>();
    const untouchedTheme = {
      id: "legacy",
      label: "Legacy",
      appearance: "dark",
      colors: { accent: "#5b6cff", futureRole: "hsl(10 20% 30%)" },
      futureMetadata: { version: 2 },
    };
    stored.set(CUSTOM_THEMES_STORAGE_KEY, JSON.stringify([untouchedTheme]));
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => stored.set(key, value),
      },
    });

    invalidateCustomThemes();
    const createdTheme = installCustomTheme(
      parseThemeFile({
        version: THEME_FILE_VERSION,
        id: "aurora",
        name: "Aurora",
        appearance: "light",
        colors: { canvas: "#f8fbff", accent: "#5b6cff" },
        sidebarArtwork: true,
      }),
    );
    const updatedTheme = updateCustomTheme({
      ...createdTheme,
      label: "Aurora Night",
      colors: { ...createdTheme.colors, accent: "hsl(263 70% 58%)" },
    });

    expect(updatedTheme).toMatchObject({
      id: "aurora",
      label: "Aurora Night",
      colors: { accent: canonical("hsl(263 70% 58%)") },
    });
    expect(updatedTheme).not.toHaveProperty("sidebarArtwork");
    const storedThemes = JSON.parse(stored.get(CUSTOM_THEMES_STORAGE_KEY) ?? "[]");
    expect(storedThemes[0]).toEqual(untouchedTheme);
    expect(storedThemes[1]).toMatchObject({
      id: "aurora",
      label: "Aurora Night",
      colors: { accent: canonical("hsl(263 70% 58%)") },
    });
    expect(storedThemes[1]).not.toHaveProperty("sidebarArtwork");
    invalidateCustomThemes();
    expect(getCustomThemes().find((theme) => theme.id === "aurora")).toMatchObject({
      id: "aurora",
      colors: { accent: canonical("hsl(263 70% 58%)") },
    });
    removeCustomTheme("aurora");
    expect(JSON.parse(stored.get(CUSTOM_THEMES_STORAGE_KEY) ?? "[]")).toEqual([untouchedTheme]);

    vi.unstubAllGlobals();
    invalidateCustomThemes();
  });

  it("keeps status roles when a stored theme is read back", () => {
    const stored = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => stored.set(key, value),
      },
    });
    invalidateCustomThemes();
    installCustomTheme(
      parseThemeFile({
        version: THEME_FILE_VERSION,
        id: "roles",
        name: "Roles",
        appearance: "dark",
        colors: { canvas: "#101010" },
        statusRoles: { dark: { doneUnreadForeground: "#33aaff", attentionSurface: "oops" } },
      }),
    );
    invalidateCustomThemes();
    const restored = getCustomThemes().find((theme) => theme.id === "roles");
    expect(Object.keys(restored?.statusRoles?.dark ?? {})).toEqual(["doneUnreadForeground"]);

    vi.unstubAllGlobals();
    invalidateCustomThemes();
  });

  it("writes from the cached raw snapshot without risking a destructive reread", () => {
    const legacyTheme = {
      id: "legacy",
      label: "Legacy",
      appearance: "dark",
      colors: { accent: "#5b6cff" },
      futureMetadata: true,
    };
    let storedThemes = JSON.stringify([legacyTheme]);
    let readCount = 0;
    const setItem = vi.fn((_key: string, value: string) => {
      storedThemes = value;
    });
    vi.stubGlobal("window", {
      localStorage: {
        getItem: () => {
          readCount += 1;
          if (readCount > 1) throw new Error("transient read failure");
          return storedThemes;
        },
        setItem,
      },
    });

    invalidateCustomThemes();
    expect(getCustomThemes()).toHaveLength(1);
    installCustomTheme(
      parseThemeFile({
        version: THEME_FILE_VERSION,
        id: "aurora",
        name: "Aurora",
        appearance: "light",
        colors: { accent: "hsl(263 70% 58%)" },
      }),
    );

    expect(readCount).toBe(1);
    expect(setItem).toHaveBeenCalledOnce();
    expect(JSON.parse(storedThemes)[0]).toEqual(legacyTheme);

    vi.unstubAllGlobals();
    invalidateCustomThemes();
  });

  it("refuses to overwrite a theme library that could not be read", () => {
    const setItem = vi.fn();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: () => {
          throw new Error("storage unavailable");
        },
        setItem,
      },
    });

    invalidateCustomThemes();
    expect(getCustomThemes()).toEqual([]);
    expect(() =>
      installCustomTheme(
        parseThemeFile({
          version: THEME_FILE_VERSION,
          id: "aurora",
          name: "Aurora",
          appearance: "light",
          colors: { accent: "#5b6cff" },
        }),
      ),
    ).toThrow(`Failed to read the theme library from ${CUSTOM_THEMES_STORAGE_KEY}.`);
    expect(setItem).not.toHaveBeenCalled();

    vi.unstubAllGlobals();
    invalidateCustomThemes();
  });
});

describe("calm status colors", () => {
  const palettes = [
    { name: "standard light", colors: getStandardPaintedThemeColors("light") },
    { name: "standard dark", colors: getStandardPaintedThemeColors("dark") },
    ...BUILT_IN_THEMES.flatMap((theme) =>
      getThemeModes(theme).map((mode) => ({
        name: `${theme.id} ${mode}`,
        colors: getThemeColorsForMode(theme, mode)!,
      })),
    ),
  ];
  const toRgb = converter("rgb");
  const opaque = (color: string, under: string, opacity = 1) => {
    const top = toRgb(color)!;
    const back = toRgb(under)!;
    const alpha = (top.alpha ?? 1) * opacity;
    const channel = (value: number, behind: number) =>
      Math.round(Math.min(1, Math.max(0, value * alpha + behind * (1 - alpha))) * 255)
        .toString(16)
        .padStart(2, "0");
    return `#${channel(top.r, back.r)}${channel(top.g, back.g)}${channel(top.b, back.b)}`;
  };

  // Calm paints every status in one of these colors (THREAD_STATUS_TONE_SALIENCE), as text and as
  // dots: on sidebar rows in every state, on canvas lists and their hovered rows (bg-accent), and on
  // command palette rows (ui/command.tsx); text needs 4.5:1, which covers 3:1.
  it("keeps every calm status color at AA on every surface it is painted on", () => {
    const failures: string[] = [];
    for (const { name, colors } of palettes) {
      const variables = calmStatusVariables(colors);
      const canvas = opaque(colors.canvas, "#ffffff");
      const sidebar = opaque(colors.sidebar, canvas);
      const popover = opaque(colors.surfaceOverlay, canvas);
      const surfaces = {
        canvas,
        sidebar,
        sidebarRowHover: opaque(colors.sidebarRowHover, sidebar),
        sidebarRowActive: opaque(colors.sidebarRowActive, sidebar),
        sidebarRowSelected: opaque(colors.sidebarRowSelected, sidebar),
        listRowHover: opaque(colors.accentSurface, canvas),
        popover,
        paletteRowSelected: opaque(colors.text, popover, 0.06),
        paletteRowHighlighted: opaque(colors.text, popover, 0.09),
        paletteRowActive: opaque(colors.accentSurface, popover),
      };
      for (const [salience, variable] of Object.entries(CALM_STATUS_VARIABLES)) {
        for (const [surfaceName, surface] of Object.entries(surfaces)) {
          const ratio = contrastRatio(variables[variable], surface);
          if (ratio < 4.5)
            failures.push(`${name}: ${salience} on ${surfaceName} ${ratio.toFixed(2)}`);
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it("solves done-unread like the quiet color when a theme sets no status roles", () => {
    for (const { name, colors } of palettes) {
      const variables = calmStatusVariables(colors);
      expect(variables[CALM_DONE_UNREAD_VARIABLE], name).toBe(
        variables[CALM_STATUS_VARIABLES.calm],
      );
      expect(calmStatusVariables(colors, {}), name).toEqual(variables);
    }
  });

  it("keeps theme status role foregrounds at AA on the surfaces they sit on", () => {
    const failures: string[] = [];
    for (const { name, colors } of palettes) {
      const canvas = opaque(colors.canvas, "#ffffff");
      const sidebar = opaque(colors.sidebar, canvas);
      const dark = contrastRatio("#000000", canvas) < contrastRatio("#ffffff", canvas);
      const roles = {
        attentionForeground: "#ffaa00",
        alarmForeground: "#ff3355",
        doneUnreadForeground: "#33aaff",
        attentionSurface: opaque("#ffaa00", canvas, dark ? 0.16 : 0.08),
        alarmSurface: opaque("#ff3355", canvas, dark ? 0.16 : 0.08),
        doneUnreadSurface: opaque("#33aaff", canvas, dark ? 0.16 : 0.08),
      };
      const variables = calmStatusVariables(colors, roles);
      const pairs = [
        [CALM_STATUS_VARIABLES.attention, roles.attentionSurface],
        [CALM_STATUS_VARIABLES.alarm, roles.alarmSurface],
        [CALM_DONE_UNREAD_VARIABLE, roles.doneUnreadSurface],
      ] as const;
      for (const [variable, surface] of pairs) {
        for (const under of [canvas, sidebar]) {
          const ratio = contrastRatio(variables[variable], opaque(surface, under));
          if (ratio < 4.5) failures.push(`${name}: ${variable} on ${surface} ${ratio.toFixed(2)}`);
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it("keeps the fallback surfaces of the status roles readable in every built-in theme", () => {
    const failures: string[] = [];
    for (const { name, colors } of palettes) {
      const variables = calmStatusVariables(colors);
      const canvas = opaque(colors.canvas, "#ffffff");
      const fallbacks = [
        [CALM_STATUS_VARIABLES.attention, colors.warningSurface],
        [CALM_STATUS_VARIABLES.alarm, colors.errorSurface],
        [CALM_DONE_UNREAD_VARIABLE, colors.accentSurface],
      ] as const;
      for (const [variable, surface] of fallbacks) {
        const ratio = contrastRatio(variables[variable], opaque(surface, canvas));
        if (ratio < 4.5)
          failures.push(`${name}: ${variable} on its fallback surface ${ratio.toFixed(2)}`);
      }
    }
    expect(failures).toEqual([]);
  });

  // Calm rests secondary icon buttons at a lower opacity; an icon is a graphic, so it needs 3:1.
  it("keeps resting secondary icons at 3:1 on every surface", () => {
    const opacity = Number(
      /--calm-secondary-icon-opacity:\s*([\d.]+)/.exec(
        NodeFS.readFileSync(new URL("./index.css", import.meta.url), "utf8"),
      )?.[1],
    );
    expect(opacity).toBeGreaterThan(0);
    const failures: string[] = [];
    for (const { name, colors } of palettes) {
      const canvas = opaque(colors.canvas, "#ffffff");
      const sidebar = opaque(colors.sidebar, canvas);
      const surfaces = { canvas, sidebar, surface: opaque(colors.surface, canvas) };
      for (const [surfaceName, surface] of Object.entries(surfaces)) {
        const resting = opaque(opaque(colors.mutedForeground, surface), surface, opacity);
        const ratio = contrastRatio(resting, surface);
        if (ratio < 3) failures.push(`${name}: icon on ${surfaceName} ${ratio.toFixed(2)}`);
      }
    }
    expect(failures).toEqual([]);
  });
});

describe("context chip colors", () => {
  it.each([
    ["#ffffff", 5],
    ["#777777", 4.5],
  ] as const)(
    "chooses readable chip lightness on %s when the text is medium gray",
    (surface, minimum) => {
      const colors = {
        ...getStandardThemeColors("light"),
        canvas: surface,
        surface,
        surfaceRaised: surface,
        messageSurface: surface,
        text: "#767676",
        messageForeground: "#767676",
      };
      for (const color of Object.values(contextChipVariables(colors))) {
        expect(contrastRatio(color, surface)).toBeGreaterThanOrEqual(minimum);
      }
    },
  );

  const toOklch = converter("oklch");
  const toRgb = converter("rgb");
  // Surfaces stay unrounded, as CSS paints them; the chip is the 8-bit hex the solver returns.
  const paintedContrastRatio = (chip: string, surface: string, canvas: string) => {
    const channels = (value: string) => {
      const rgb = toRgb(value)!;
      return [rgb.r, rgb.g, rgb.b].map((channel) => Math.min(1, Math.max(0, channel)));
    };
    const back = channels(canvas);
    const alpha = toRgb(surface)!.alpha ?? 1;
    const painted = channels(surface).map(
      (channel, index) => back[index]! * (1 - alpha) + channel * alpha,
    );
    const luminance = (rgb: number[]) =>
      rgb
        .map((channel) =>
          channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
        )
        .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index]!, 0);
    const first = luminance(channels(asHex(chip)));
    const second = luminance(painted);
    return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
  };
  const palettes = [
    getStandardThemeColors("light"),
    getStandardThemeColors("dark"),
    ...BUILT_IN_THEMES.flatMap((theme) =>
      getThemeModes(theme).map((mode) => getThemeColorsForMode(theme, mode)!),
    ),
  ];

  it("reads at 5:1 on every chip surface of every built-in theme and keeps each hue", () => {
    for (const colors of palettes) {
      const variables = contextChipVariables(colors);
      expect(variables["--context-chip-message"]).toBeUndefined();
      for (const [kind, accent] of Object.entries(CONTEXT_CHIP_ACCENTS)) {
        const chip =
          variables[contextChipColorVariable(kind as keyof typeof CONTEXT_CHIP_ACCENTS)]!;
        for (const surface of [
          colors.canvas,
          colors.surface,
          colors.surfaceRaised,
          colors.messageSurface,
        ]) {
          expect(paintedContrastRatio(chip, surface, colors.canvas)).toBeGreaterThanOrEqual(5);
        }
        const solved = toOklch(chip)!;
        if ((solved.c ?? 0) > 0.04) {
          const drift = Math.abs((((solved.h ?? 0) - toOklch(accent)!.h! + 540) % 360) - 180);
          expect(drift).toBeLessThan(4);
        }
      }
    }
  });

  it("reads at 5:1 on the standard surfaces as index.css paints them", () => {
    const painted = {
      light: ["#fcfcfc", "#ffffff", "#ebebed"],
      dark: ["#0c0e12", "#101216", "#15181e", "#191c22", "#232731"],
    } as const;
    const properties = new Map<string, string>();
    vi.stubGlobal("window", { localStorage: { getItem: () => null } });
    vi.stubGlobal("document", {
      documentElement: {
        dataset: {},
        style: {
          setProperty: (name: string, value: string) => properties.set(name, value),
          removeProperty: (name: string) => properties.delete(name),
        },
      },
    });
    invalidateCustomThemes();
    try {
      for (const appearance of ["light", "dark"] as const) {
        applyThemePalette("system", appearance);
        for (const kind of Object.keys(CONTEXT_CHIP_ACCENTS) as Array<
          keyof typeof CONTEXT_CHIP_ACCENTS
        >) {
          for (const surface of painted[appearance]) {
            expect(
              contrastRatio(properties.get(contextChipColorVariable(kind))!, surface),
            ).toBeGreaterThanOrEqual(5);
          }
        }
      }
    } finally {
      vi.unstubAllGlobals();
      invalidateCustomThemes();
    }
  });

  it("solves the invalid state's error color to 5:1 on every chip surface", () => {
    for (const colors of palettes) {
      const invalid = contextChipVariables(colors)["--context-chip-invalid"];
      expect(invalid).toBeDefined();
      for (const surface of [
        colors.canvas,
        colors.surface,
        colors.surfaceRaised,
        colors.messageSurface,
      ]) {
        expect(paintedContrastRatio(invalid!, surface, colors.canvas)).toBeGreaterThanOrEqual(5);
      }
    }
  });

  it("leaves a bubble with opposite-shade text out of the shared solve", () => {
    const colors = {
      ...getStandardThemeColors("light"),
      messageSurface: "#1b4ed8",
      messageForeground: "#ffffff",
    };
    const variables = contextChipVariables(colors);
    expect(variables["--context-chip-message"]).toBe("#ffffff");
    for (const kind of Object.keys(CONTEXT_CHIP_ACCENTS) as Array<
      keyof typeof CONTEXT_CHIP_ACCENTS
    >) {
      expect(
        contrastRatio(variables[contextChipColorVariable(kind)]!, colors.canvas),
      ).toBeGreaterThanOrEqual(5);
    }
    expect(toOklch(variables[contextChipColorVariable("file")])!.c).toBeGreaterThan(0.08);
  });
});

describe("stored theme preferences", () => {
  it("lets built-in and published halves unlock an appearance the base theme lacks", () => {
    const lightOnly = parseThemeFile({
      version: THEME_FILE_VERSION,
      id: "paper",
      name: "Paper",
      appearance: "light",
      colors: { canvas: "#f8fbff" },
    });
    const [publishedTheme] = publishedThemeDefinitions([
      {
        id: "constructor",
        name: "Constructor",
        appearance: "dark",
        canvas: "#1a1b26",
        accent: "#7aa2f7",
      },
    ]);
    expect(publishedTheme).toBeDefined();
    using _environmentThemes = vi.spyOn(appAtomRegistry, "get").mockReturnValue([publishedTheme]);
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) =>
          key === CUSTOM_THEMES_STORAGE_KEY ? JSON.stringify([lightOnly]) : null,
      },
    });
    invalidateCustomThemes();
    try {
      expect(resolveThemeAppearance("paper", true, true)).toBe("light");
      const halves = { dark: GROVE_THEME.id };
      expect(resolveThemeAppearance("paper", true, true, undefined, halves)).toBe("dark");
      expect(resolveThemeAppearance("paper", false, false, "dark", halves)).toBe("dark");
      expect(resolveDesktopTheme("paper", true, undefined, halves)).toBe("system");

      expect(getThemeDefinition("constructor")).toEqual(publishedTheme);
      expect(canonicalThemePreference("constructor")).toBe("constructor");
      const publishedHalves = parseThemeHalves(JSON.stringify({ dark: "constructor" }));
      expect(publishedHalves).toEqual({ dark: "constructor" });
      expect(resolveThemeAppearance("paper", true, true, undefined, publishedHalves)).toBe("dark");
    } finally {
      vi.unstubAllGlobals();
      invalidateCustomThemes();
    }
  });

  it("decodes stored colors in memory without writing during reads", () => {
    const storedThemes = JSON.stringify([
      {
        id: "aurora",
        label: "Aurora",
        appearance: "light",
        colors: { canvas: "#f8fbff", futureRole: "#123456", accent: "not-a-color" },
        variants: { dark: { canvas: "rgb(16 24 39)" } },
      },
      { id: "light", label: "Reserved", appearance: "light", colors: {} },
      { id: "aurora", label: "Duplicate", appearance: "dark", colors: {} },
    ]);
    const setItem = vi.fn();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => (key === CUSTOM_THEMES_STORAGE_KEY ? storedThemes : null),
        setItem,
      },
    });
    invalidateCustomThemes();

    const themes = getCustomThemes();
    expect(themes).toHaveLength(1);
    expect(themes[0]).toMatchObject({
      id: "aurora",
      colors: { canvas: canonical("#f8fbff"), accent: getDefaultThemeColors("light").accent },
    });
    expect(getThemeModes(themes[0]!)).toEqual(["light", "dark"]);
    expect(getThemeColorsForMode(themes[0]!, "dark")?.canvas).toBe(canonical("rgb(16 24 39)"));
    expect(setItem).not.toHaveBeenCalled();
    expect(JSON.parse(storedThemes)[0].colors).toEqual({
      canvas: "#f8fbff",
      futureRole: "#123456",
      accent: "not-a-color",
    });

    vi.unstubAllGlobals();
    invalidateCustomThemes();
  });
});

describe("appearance schedule", () => {
  const at = (hours: number, minutes: number, seconds = 0) =>
    new Date(2026, 10, 30, hours, minutes, seconds);

  it("switches to night at nightStart and back to day at dayStart", () => {
    const schedule = DEFAULT_APPEARANCE_SCHEDULE;
    expect(scheduledAppearanceAt(at(6, 59), schedule)).toBe("dark");
    expect(scheduledAppearanceAt(at(7, 0), schedule)).toBe("light");
    expect(scheduledAppearanceAt(at(18, 59), schedule)).toBe("light");
    expect(scheduledAppearanceAt(at(19, 0), schedule)).toBe("dark");
  });

  it("wraps a day range across midnight", () => {
    const nightShift = { dayStart: "22:00", nightStart: "06:00" };
    expect(scheduledAppearanceAt(at(23, 30), nightShift)).toBe("light");
    expect(scheduledAppearanceAt(at(0, 0), nightShift)).toBe("light");
    expect(scheduledAppearanceAt(at(5, 59), nightShift)).toBe("light");
    expect(scheduledAppearanceAt(at(6, 0), nightShift)).toBe("dark");
    expect(scheduledAppearanceAt(at(21, 59), nightShift)).toBe("dark");
  });

  it("stays light when both starts are equal", () => {
    const same = { dayStart: "08:00", nightStart: "08:00" };
    expect(scheduledAppearanceAt(at(3, 0), same)).toBe("light");
    expect(scheduledAppearanceAt(at(20, 0), same)).toBe("light");
  });

  it("times the next switch to the boundary, across midnight too", () => {
    const schedule = DEFAULT_APPEARANCE_SCHEDULE;
    expect(msUntilNextScheduleBoundary(at(18, 59, 30), schedule)).toBe(30_000);
    expect(msUntilNextScheduleBoundary(at(19, 0), schedule)).toBe(12 * 60 * 60_000);
    expect(msUntilNextScheduleBoundary(at(23, 0), schedule)).toBe(8 * 60 * 60_000);
  });

  it("falls back to the defaults per field for missing or malformed settings", () => {
    expect(parseAppearanceSchedule(null)).toEqual(DEFAULT_APPEARANCE_SCHEDULE);
    expect(parseAppearanceSchedule("not json")).toEqual(DEFAULT_APPEARANCE_SCHEDULE);
    expect(
      parseAppearanceSchedule(JSON.stringify({ dayStart: "06:30", nightStart: "25:00" })),
    ).toEqual({ dayStart: "06:30", nightStart: DEFAULT_APPEARANCE_SCHEDULE.nightStart });
  });

  it("keeps a standard selection on the system theme while scheduled", () => {
    expect(standardThemeForMode("scheduled")).toBe("system");
    expect(standardThemeForMode("system")).toBe("system");
    expect(standardThemeForMode("dark")).toBe("dark");
  });
});

describe("Paper & Graphite", () => {
  const theme = BUILT_IN_THEMES.find((candidate) => candidate.id === "paper-graphite");

  it.each(["light", "dark"] as const)("meets WCAG AA in %s, terminal colours included", (mode) => {
    expect(theme).toBeDefined();
    const colors = getThemeColorsForMode(theme!, mode)!;
    for (const surface of [colors.canvas, colors.sidebar]) {
      expect(themeColorContrast(colors.text, surface)).toBeGreaterThanOrEqual(4.5);
      expect(themeColorContrast(colors.textMuted, surface)).toBeGreaterThanOrEqual(4.5);
      expect(themeColorContrast(colors.input, surface)).toBeGreaterThanOrEqual(3);
      expect(themeColorContrast(colors.focus, surface)).toBeGreaterThanOrEqual(3);
    }
    const ansi = theme!.terminalPalette?.[mode] ?? [];
    expect(ansi).toHaveLength(16);
    for (const color of ansi) {
      expect(themeColorContrast(color, colors.terminalBackground)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("paints the terminal ANSI colours as CSS variables and clears them for other themes", () => {
    const values = new Map<string, string>();
    vi.stubGlobal("window", { localStorage: { getItem: () => null } });
    vi.stubGlobal("document", {
      documentElement: {
        dataset: {},
        style: {
          setProperty: (name: string, value: string) => values.set(name, value),
          removeProperty: (name: string) => values.delete(name),
        },
      },
    });
    invalidateCustomThemes();
    try {
      applyThemePalette(theme!.id, "dark");
      expect(values.get("--terminal-ansi-1")).toBe(theme!.terminalPalette!.dark![1]);
      applyThemePalette(T3_CHAT_THEME.id, "dark");
      expect(values.has("--terminal-ansi-1")).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      invalidateCustomThemes();
    }
  });

  it("clears a stale diff row surface when the next palette leaves it derived", () => {
    const values = new Map<string, string>();
    vi.stubGlobal("document", {
      documentElement: {
        dataset: {},
        classList: { toggle: () => {} },
        style: {
          setProperty: (name: string, value: string) => values.set(name, value),
          removeProperty: (name: string) => values.delete(name),
        },
      },
    });
    try {
      const colors = getStandardThemeColors("light");
      applyThemeColorPreview(colors, "light", { diffAddedSurface: "#e6ffe6" });
      expect(values.get("--diff-role-added-surface")).toBe("#e6ffe6");
      applyThemeColorPreview(colors, "light", undefined);
      expect(values.has("--diff-role-added-surface")).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("applyThemePalettePreview", () => {
  it("previews built-in, custom, and standard palettes with real themeIds while separating editor preview", () => {
    const values = new Map<string, string>();
    const classes = new Set<string>();
    const dataset: Record<string, string | undefined> = {};
    const setProperty = vi.fn((name: string, value: string) => values.set(name, value));
    const customTheme = parseThemeFile({
      version: THEME_FILE_VERSION,
      id: "midnight-cobalt",
      name: "Midnight Cobalt",
      appearance: "dark",
      colors: { canvas: "#09111f", accent: "#38bdf8" },
    });
    const paperGraphite = BUILT_IN_THEMES.find((candidate) => candidate.id === "paper-graphite")!;

    let storedCustomThemes = JSON.stringify([customTheme]);

    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => (key === CUSTOM_THEMES_STORAGE_KEY ? storedCustomThemes : null),
      },
    });
    vi.stubGlobal("document", {
      documentElement: {
        dataset,
        classList: {
          toggle: (name: string, force?: boolean) => {
            if (force === true) classes.add(name);
            else if (force === false) classes.delete(name);
          },
          contains: (name: string) => classes.has(name),
        },
        style: {
          setProperty,
          removeProperty: (name: string) => values.delete(name),
        },
      },
    });
    invalidateCustomThemes();
    try {
      expect(applyThemePalettePreview(T3_CHAT_THEME.id, "dark")).toBe(true);
      expect(dataset.themeId).toBe(T3_CHAT_THEME.id);
      expect(classes.has("dark")).toBe(true);
      expect(getThemePreviewKind()).toBe("palette");
      expect(getThemePreviewAppearance()).toBe("dark");
      expect(getThemePreviewSidebarArtwork()).toBe(true);

      setProperty.mockClear();
      expect(applyThemePalettePreview(T3_CHAT_THEME.id, "dark")).toBe(false);
      expect(setProperty).not.toHaveBeenCalled();

      expect(applyThemePalettePreview(paperGraphite.id, "dark")).toBe(true);
      expect(dataset.themeId).toBe(paperGraphite.id);
      expect(classes.has("dark")).toBe(true);
      expect(getThemePreviewKind()).toBe("palette");
      expect(getThemePreviewAppearance()).toBe("dark");
      expect(getThemePreviewSidebarArtwork()).toBe(true);
      expect(values.get("--app-theme-canvas")).toBe(paperGraphite.variants!.dark!.canvas);
      expect(values.get("--terminal-ansi-1")).toBe(paperGraphite.terminalPalette!.dark![1]);

      expect(applyThemePalettePreview("midnight-cobalt", "dark")).toBe(true);
      expect(dataset.themeId).toBe("midnight-cobalt");
      expect(getThemePreviewKind()).toBe("palette");
      expect(getThemePreviewSidebarArtwork()).toBe(false);
      expect(values.get("--app-theme-canvas")).toBe(customTheme.colors.canvas);
      expect(values.has("--terminal-ansi-1")).toBe(false);

      // Re-parsing identical theme JSON yields a fresh object but must not trigger a repaint.
      invalidateCustomThemes();
      setProperty.mockClear();
      expect(applyThemePalettePreview("midnight-cobalt", "dark")).toBe(false);
      expect(setProperty).not.toHaveBeenCalled();

      // Updating colors under the same theme id must invalidate deduplication and repaint.
      const updatedCustomTheme = parseThemeFile({
        version: THEME_FILE_VERSION,
        id: "midnight-cobalt",
        name: "Midnight Cobalt",
        appearance: "dark",
        colors: { canvas: "#1b2a4a", accent: "#f472b6" },
      });
      storedCustomThemes = JSON.stringify([updatedCustomTheme]);
      invalidateCustomThemes();
      expect(applyThemePalettePreview("midnight-cobalt", "dark")).toBe(true);
      expect(values.get("--app-theme-canvas")).toBe(updatedCustomTheme.colors.canvas);
      expect(values.get("--app-theme-accent")).toBe(updatedCustomTheme.colors.accent);

      expect(applyThemePalettePreview("system", "light")).toBe(true);
      expect(dataset.themeId).toBeUndefined();
      expect(classes.has("dark")).toBe(false);
      expect(getThemePreviewKind()).toBe("palette");
      expect(getThemePreviewAppearance()).toBe("light");
      expect(getThemePreviewSidebarArtwork()).toBe(true);
      expect(values.has("--app-theme-canvas")).toBe(false);
      expect(values.has("--terminal-ansi-1")).toBe(false);
      expect(values.get("--diff-role-added")).toBeDefined();

      applyThemeColorPreview(getStandardThemeColors("dark"), "dark");
      expect(dataset.themeId).toBe(THEME_PREVIEW_ID);
      expect(getThemePreviewKind()).toBe("editor");
      expect(getThemePreviewAppearance()).toBe("dark");
      expect(getThemePreviewSidebarArtwork()).toBe(false);

      applyThemePalette(T3_CHAT_THEME.id, "dark");
      expect(dataset.themeId).toBe(T3_CHAT_THEME.id);
      expect(getThemePreviewKind()).toBeNull();
      expect(getThemePreviewAppearance()).toBeNull();
      expect(getThemePreviewSidebarArtwork()).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      invalidateCustomThemes();
    }
  });
});
