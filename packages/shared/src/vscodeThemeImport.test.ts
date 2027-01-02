import { describe, expect, it, vi } from "vite-plus/test";

import { themeColorToHex } from "./themeColors.ts";
import { getThemeColorsForMode, parseThemeFile, THEME_FILE_VERSION } from "./themeFile.ts";
import {
  pairVsCodeThemes,
  parseThemeImport,
  parseVsCodeThemeFile,
  resolveThemeLabelCollisions,
} from "./vscodeThemeImport.ts";

function asHex(value: string): string {
  const hex = themeColorToHex(value);
  if (!hex) throw new Error(`Expected a theme color, received ${value}`);
  return hex;
}

function contrastRatio(first: string, second: string): number {
  const toChannels = (value: string) => {
    const hex = asHex(value).slice(1);
    return [0, 1, 2].map(
      (channel) => Number.parseInt(hex.slice(channel * 2, channel * 2 + 2), 16) / 255,
    );
  };
  const luminance = (value: string) =>
    toChannels(value)
      .map((channel) => (channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4))
      .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index]!, 0);
  const lighter = Math.max(luminance(first), luminance(second));
  const darker = Math.min(luminance(first), luminance(second));
  return (lighter + 0.05) / (darker + 0.05);
}

const VSCODE_DARK = {
  name: "pierre-dark-soft",
  type: "dark",
  colors: {
    "editor.background": "#171717",
    "editor.foreground": "#d4d4d4",
    foreground: "#d4d4d4",
    "sideBar.background": "#101010",
    "sideBar.foreground": "#8a8a8a",
    "sideBar.border": "#1d1d1d",
    focusBorder: "#69b1ff",
    "button.background": "#69b1ff",
    "button.foreground": "#171717",
    "input.border": "#2c2c2c",
    "input.placeholderForeground": "#525252",
    "terminal.background": "#101010",
    "terminal.foreground": "#8a8a8a",
    "list.hoverBackground": "#1f3e5e59",
    "list.activeSelectionBackground": "#1f3e5e99",
  },
  tokenColors: [],
};

describe("theme import text", () => {
  it.each([
    '{ // line comment\n "name": "Test", "colors": { "editor.background": "#002b36" } }',
    '{ "name": "Test", "colors": { "editor.background": "#002b36", }, "tokenColors": [ { "scope": ["comment",], "settings": {}, }, ], }',
  ])("imports VS Code JSONC without changing conversion: %s", (source) => {
    const theme = parseThemeImport(source);
    expect(theme.label).toBe("Test");
    expect(theme.appearance).toBe("dark");
    expect(asHex(theme.colors.canvas)).toBe("#002b36");
  });

  it("preserves native T3 theme parsing and strict JSON syntax", () => {
    const nativeTheme = {
      version: THEME_FILE_VERSION,
      name: "Native theme",
      appearance: "dark",
      colors: { canvas: "#002b36" },
    };
    const source = JSON.stringify(nativeTheme);
    expect(parseThemeImport(source)).toEqual(parseThemeFile(nativeTheme));
    expect(() => parseThemeImport(source.replace("{", "{ /* native theme */"))).toThrow();
    expect(() => parseThemeImport(source.slice(0, -1) + ",}")).toThrow();
  });
});

describe("VS Code theme import", () => {
  it("carries the editor surfaces and accent across", () => {
    const theme = parseVsCodeThemeFile(VSCODE_DARK);
    expect(theme.label).toBe("Pierre Dark Soft");
    expect(theme.appearance).toBe("dark");
    expect(asHex(theme.colors.canvas)).toBe("#171717");
    expect(asHex(theme.colors.text)).toBe("#d4d4d4");
    expect(asHex(theme.colors.accent)).toBe("#69b1ff");
    expect(asHex(theme.colors.sidebar)).toBe("#101010");
    expect(asHex(theme.colors.terminalBackground)).toBe("#101010");
  });

  it("fills every role the file omits with a readable derived value", () => {
    const theme = parseVsCodeThemeFile(VSCODE_DARK);
    const colors = getThemeColorsForMode(theme, "dark")!;
    for (const value of Object.values(colors)) {
      expect(value).toMatch(/^oklch\(/);
    }
    expect(contrastRatio(colors.text, colors.canvas)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(colors.sidebarForeground, colors.sidebar)).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(colors.messageActionForeground, colors.messageAction),
    ).toBeGreaterThanOrEqual(4.5);
    expect(asHex(colors.messageActionHover)).not.toBe(asHex(colors.messageAction));
    expect(
      contrastRatio(colors.messageActionForeground, colors.messageActionHover),
    ).toBeGreaterThanOrEqual(4.5);
  });

  it("replaces a button hover color the button label is unreadable on", () => {
    const { colors } = parseVsCodeThemeFile({
      name: "Light",
      type: "light",
      colors: {
        "editor.background": "#ffffff",
        "button.background": "#007acc",
        "button.foreground": "#ffffff",
        "button.hoverBackground": "#b8b5df",
      },
    });
    expect(asHex(colors.messageActionHover)).toBe("#006bb4");
  });

  it("falls back to the editor background when the type is missing or odd", () => {
    const untyped = parseVsCodeThemeFile({
      name: "Untyped",
      colors: { "editor.background": "#fdfdfd", "editor.foreground": "#202020" },
    });
    expect(untyped.appearance).toBe("light");
    const hc = parseVsCodeThemeFile({
      name: "High contrast",
      type: "hc-light",
      colors: { "editor.background": "#ffffff" },
    });
    expect(hc.appearance).toBe("light");
  });

  it("keeps the theme's syntax colors with TextMate precedence", () => {
    const theme = parseVsCodeThemeFile({
      type: "dark",
      colors: { "editor.background": "#101820", "editor.foreground": "#aabbcc" },
      tokenColors: [
        { scope: "keyword", settings: { foreground: "#ff00ff" } },
        { scope: "keyword.control", settings: { foreground: "#ff0000" } },
        { scope: ["string.quoted", "source.ts comment"], settings: { foreground: "#00ff00" } },
        { scope: "comment", settings: { foreground: "#ffff0080", fontStyle: "italic bold" } },
        { scope: "entity.other.attribute-name", settings: { foreground: "#d19a66" } },
        { scope: "entity.other.attribute-name.id", settings: { foreground: "#61afef" } },
        { scope: "markup.heading", settings: { fontStyle: "bold" } },
        { scope: "variable", settings: { fontStyle: "italic bold" } },
        { scope: "variable.parameter", settings: { fontStyle: "" } },
        { scope: "markup.inserted.diff", settings: { foreground: "#a6e3a1" } },
        { scope: "markup.deleted", settings: { foreground: "#f38ba8" } },
      ],
    });
    expect(theme.syntax?.dark).toMatchObject({
      keyword: { color: "#ff0000" },
      operator: { color: "#ff00ff" },
      string: { color: "#00ff00" },
      "selector.class": { color: "#d19a66" },
      "selector.id": { color: "#61afef" },
      "selector.pseudo": { color: "#d19a66" },
      comment: { color: "#888c10", font_style: "italic", font_weight: 700 },
      "diff.plus": { color: "#a6e3a1" },
      "diff.minus": { color: "#f38ba8" },
      foreground: { color: "#aabbcc" },
    });
    expect(theme.syntax?.dark?.title).toEqual({ font_weight: 700 });
    expect(theme.syntax?.dark?.variable).toEqual({ font_style: "italic", font_weight: 700 });
    expect(theme.syntax?.dark?.["variable.parameter"]).toEqual({
      font_style: "normal",
      font_weight: 400,
    });
    const file = {
      version: THEME_FILE_VERSION,
      name: theme.label,
      appearance: theme.appearance,
      colors: theme.colors,
      syntax: theme.syntax,
    };
    expect(parseThemeFile(JSON.parse(JSON.stringify(file))).syntax).toEqual(theme.syntax);
  });

  it("pairs light and dark files from one family into dual-mode themes", () => {
    const make = (name: string, type: "light" | "dark") =>
      parseVsCodeThemeFile({
        name,
        type,
        colors: {
          "editor.background": type === "dark" ? "#101014" : "#fdfdfd",
          "editor.foreground": type === "dark" ? "#e6e6e6" : "#1f1f1f",
          focusBorder: "#69b1ff",
        },
      });
    const themes = pairVsCodeThemes([
      make("github-dark", "dark"),
      make("github-light", "light"),
      make("github-dark-colorblind", "dark"),
      make("github-light-colorblind", "light"),
      make("github-dark-dimmed", "dark"),
    ]);

    const labels = themes.map((theme) => theme.label);
    expect(labels).toEqual(["Github", "Github Colorblind", "Github Dark Dimmed"]);
    const github = themes[0]!;
    expect(github.appearance).toBe("light");
    expect(getThemeColorsForMode(github, "dark")).not.toBeNull();
    expect(asHex(getThemeColorsForMode(github, "dark")!.canvas)).toBe("#101014");
    expect(asHex(github.colors.canvas)).toBe("#fdfdfd");
    expect(getThemeColorsForMode(themes[2]!, "light")).toBeNull();
  });

  it("pairs same-named files by collection after resolving label collisions", () => {
    const north = { id: "north", label: "North" };
    const south = { id: "south", label: "South" };
    const file = (appearance: "light" | "dark", collection: typeof north) => ({
      sourceName: `larkspur-${appearance}.json`,
      theme: parseThemeFile({
        version: THEME_FILE_VERSION,
        name: "Larkspur",
        appearance,
        collection,
        colors: { canvas: appearance === "light" ? "#ffffff" : "#000000" },
      }),
    });
    const batch = (darkCollection: typeof north) =>
      pairVsCodeThemes(
        resolveThemeLabelCollisions([file("light", north), file("dark", darkCollection)]),
      );

    expect(batch(south)).toMatchObject([
      { id: "larkspur-light", collection: north },
      { id: "larkspur-dark", collection: south },
    ]);
    expect(batch(north)).toMatchObject([{ label: "Larkspur", collection: north }]);
  });

  it("pairs light and dark files whose shared name is reserved", () => {
    const make = (name: string, type: "light" | "dark") =>
      parseVsCodeThemeFile({
        name,
        type,
        colors: {
          "editor.background": type === "dark" ? "#101014" : "#fdfdfd",
          "editor.foreground": type === "dark" ? "#e6e6e6" : "#1f1f1f",
        },
      });
    const themes = pairVsCodeThemes([make("Ocean Light", "light"), make("Ocean Dark", "dark")]);

    expect(themes).toHaveLength(1);
    expect(themes[0]).toMatchObject({ id: "ocean-vscode", label: "Ocean", appearance: "light" });
    expect(getThemeColorsForMode(themes[0]!, "light")).not.toBeNull();
    expect(getThemeColorsForMode(themes[0]!, "dark")).not.toBeNull();
  });

  it("cleans leftover delimiters and separators when pairing themes", () => {
    const make = (name: string, type: "light" | "dark") =>
      parseVsCodeThemeFile({
        name,
        type,
        colors: {
          "editor.background": type === "dark" ? "#101014" : "#fdfdfd",
          "editor.foreground": type === "dark" ? "#e6e6e6" : "#1f1f1f",
        },
      });
    const pairLabels = (lightName: string, darkName: string) =>
      pairVsCodeThemes([make(lightName, "light"), make(darkName, "dark")]).map(
        (theme) => theme.label,
      );

    expect(pairLabels("Solarized (Light)", "Solarized (Dark)")).toEqual(["Solarized"]);
    expect(pairLabels("One - Light", "One - Dark")).toEqual(["One"]);
    expect(pairLabels("GitHub (Light Default)", "GitHub (Dark Default)")).toEqual([
      "GitHub (Default)",
    ]);
    expect(pairLabels("Catppuccin (Light)", "Catppuccin Dark")).toEqual(["Catppuccin"]);
    expect(pairLabels("Gruvbox-Material Light", "Gruvbox-Material Dark")).toEqual([
      "Gruvbox-Material",
    ]);
    expect(pairLabels("(Light)", "(Dark)")).toEqual(["(Light)", "(Dark)"]);
    expect(pairLabels("- Custom", "- Custom")).toEqual(["- Custom", "- Custom"]);
  });

  it("pairs non-Latin and cross-case names and keeps unpaired variants in import order", () => {
    const make = (name: string, type: "light" | "dark", css?: string) => ({
      ...parseVsCodeThemeFile({
        name,
        type,
        colors: {
          "editor.background": type === "dark" ? "#101014" : "#fdfdfd",
          "editor.foreground": type === "dark" ? "#e6e6e6" : "#1f1f1f",
        },
      }),
      ...(css ? { css } : {}),
    });
    const labels = (themes: Parameters<typeof pairVsCodeThemes>[0]) =>
      pairVsCodeThemes(themes).map((theme) => theme.label);

    const paired = pairVsCodeThemes([
      make("Other", "dark"),
      make("桜-dark", "dark"),
      make("Москва Light", "light"),
      make("桜-light", "light"),
      make("москва Dark", "dark"),
    ]);
    expect(paired.map((theme) => theme.label)).toEqual(["Other", "桜", "Москва"]);
    expect(new Set(paired.map((theme) => theme.id)).size).toBe(3);
    for (const theme of paired.slice(1)) {
      expect(getThemeColorsForMode(theme, "light")).not.toBeNull();
      expect(getThemeColorsForMode(theme, "dark")).not.toBeNull();
    }

    expect(labels([make("*** Light", "light"), make("*** Dark", "dark")])).toEqual([
      "*** Light",
      "*** Dark",
    ]);

    // Conflicting stylesheets cannot share one theme; each variant stays where it was imported.
    for (const base of ["海", "Nord"]) {
      expect(
        labels([
          make(`${base} Dark`, "dark", ".app { color: red; }"),
          make("Other", "light"),
          make(`${base} Light`, "light", ".app { color: green; }"),
        ]),
      ).toEqual([`${base} Dark`, "Other", `${base} Light`]);
    }
    expect(
      labels([
        make("Nord Dark", "dark", ".app { color: red; }"),
        make("Other", "light"),
        make("nord Light", "light", ".app { color: green; }"),
      ]),
    ).toEqual(["Nord Dark", "Other", "nord Light"]);
    // An exact pair wins; a third spelling neither joins nor breaks it.
    expect(
      labels([
        make("Light SOLAR", "light"),
        make("Solar Light", "light"),
        make("Solar Dark", "dark"),
      ]),
    ).toEqual(["Light SOLAR", "Solar"]);
    expect(
      labels([make("海 Dark", "dark"), make("Other", "light"), make("Dark 海", "dark")]),
    ).toEqual(["海 Dark", "Other", "Dark 海"]);
  });

  it("tells same-named variants apart by their file names", () => {
    // Both Dracula theme files declare the same internal name.
    const css = ".app { outline: 1px solid red; }";
    const dracula = (bg: string) => ({
      ...parseVsCodeThemeFile({
        name: "Dracula",
        type: "dark",
        colors: { "editor.background": bg, "editor.foreground": "#f8f8f2" },
      }),
      css,
    });
    const themes = resolveThemeLabelCollisions([
      { theme: dracula("#282a36"), sourceName: "dracula.json" },
      { theme: dracula("#22232e"), sourceName: "dracula-soft.json" },
    ]);
    expect(themes.map((theme) => theme.label)).toEqual(["Dracula", "Dracula Soft"]);
    expect(themes.map((theme) => theme.id)).toEqual(["dracula", "dracula-soft"]);
    expect(themes.map((theme) => theme.css)).toEqual([css, css]);
    const numbered = resolveThemeLabelCollisions([
      { theme: dracula("#282a36") },
      { theme: dracula("#22232e") },
    ]);
    expect(numbered.map((theme) => theme.label)).toEqual(["Dracula", "Dracula 2"]);
    expect(numbered.map((theme) => theme.css)).toEqual([css, css]);
  });

  it("keeps reserved file names when telling same-named variants apart", () => {
    const unnamed = (type: "light" | "dark", bg: string) =>
      parseVsCodeThemeFile({ type, colors: { "editor.background": bg } });
    const themes = resolveThemeLabelCollisions([
      { theme: unnamed("light", "#ffffff"), sourceName: "Light.json" },
      { theme: unnamed("dark", "#101014"), sourceName: "Dark.json" },
    ]);
    expect(themes.map((theme) => [theme.id, theme.label])).toEqual([
      ["light-vscode", "Light"],
      ["dark-vscode", "Dark"],
    ]);
  });

  it("truncates and numbers long names without Intl.Segmenter while keeping grapheme clusters whole", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(Intl, "Segmenter");
    vi.resetModules();
    Reflect.deleteProperty(Intl, "Segmenter");
    try {
      const fresh = await import("./vscodeThemeImport.ts");
      const longName = "1234567890123456789012345678901234567890123456789";
      const imported = fresh.parseVsCodeThemeFile({
        name: longName,
        colors: { "editor.background": "#101820" },
      });
      expect(imported.label).toBe(longName.slice(0, 48));
      expect(fresh.truncateThemeName(`${"a".repeat(47)}e\u0301`)).toBe("a".repeat(47));
      expect(fresh.truncateThemeName(`${"a".repeat(45)}👩‍🚀`)).toBe("a".repeat(45));
      expect(fresh.truncateThemeName(`${"a".repeat(46)}🇺🇸`)).toBe("a".repeat(46));
      expect(fresh.truncateThemeName(`${"a".repeat(45)}\u0D9A\u0DCA\u200D\u0DBB`)).toBe(
        "a".repeat(45),
      );

      expect(fresh.numberedThemeName(longName.slice(0, 48), " (1)")).toBe(
        `${longName.slice(0, 44)} (1)`,
      );
      expect(fresh.numberedThemeName(`${"a".repeat(44)}a\u0301a\u0301`, " (1)")).toBe(
        `${"a".repeat(44)} (1)`,
      );
    } finally {
      if (descriptor) Object.defineProperty(Intl, "Segmenter", descriptor);
    }
  });
});
