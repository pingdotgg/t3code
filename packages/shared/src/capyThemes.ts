import type { ThemeColors, ThemeDefinition } from "./themePalettes.ts";

/**
 * Capy-style palettes. Each preset is described by a handful of seed tokens
 * (page background, panel, card, popover, text, accent) the same way Capy's own
 * theme files are, and every T3 theme role is derived from those seeds.
 */

type Rgb = readonly [number, number, number];

function parseHex(hex: string): Rgb {
  const value = hex.replace("#", "");
  const full =
    value.length === 3
      ? value
          .split("")
          .map((c) => c + c)
          .join("")
      : value.slice(0, 6);
  return [
    Number.parseInt(full.slice(0, 2), 16),
    Number.parseInt(full.slice(2, 4), 16),
    Number.parseInt(full.slice(4, 6), 16),
  ];
}

function toHex([r, g, b]: Rgb): string {
  return `#${[r, g, b]
    .map((channel) =>
      Math.round(Math.min(255, Math.max(0, channel)))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

/** Mix `to` into `from` by `amount` (0 keeps `from`, 1 gives `to`). */
export function mixHex(from: string, to: string, amount: number): string {
  const a = parseHex(from);
  const b = parseHex(to);
  return toHex([
    a[0] + (b[0] - a[0]) * amount,
    a[1] + (b[1] - a[1]) * amount,
    a[2] + (b[2] - a[2]) * amount,
  ]);
}

export type CapySeed = Readonly<{
  bg: string;
  fg: string;
  primary: string;
  primaryText: string;
  panel?: string;
  card?: string;
  cardHover?: string;
  popover?: string;
  mutedForeground1?: string;
  mutedForeground2?: string;
  mutedForeground3?: string;
  link?: string;
}>;

const DARK_FIXED = {
  searchMatchBackground: "#8c6c1f",
  searchMatchForeground: "#f5f5f5",
  searchMatchActiveBackground: "#eea52b",
  searchMatchActiveForeground: "#21180a",
  error: "#db6c66",
  errorForeground: "#ef8b85",
  warning: "#f1d357",
  warningForeground: "#f1d357",
} as const;

const LIGHT_FIXED = {
  searchMatchBackground: "#ffde8b",
  searchMatchForeground: "#21180a",
  searchMatchActiveBackground: "#eea52b",
  searchMatchActiveForeground: "#21180a",
  error: "#c7332f",
  errorForeground: "#b9463f",
  warning: "#c79a12",
  warningForeground: "#a87f09",
} as const;

export function capyDarkColors(seed: CapySeed): ThemeColors {
  const { bg, fg, primary, primaryText } = seed;
  const panel = seed.panel ?? mixHex(bg, "#ffffff", 0.035);
  const card = seed.card ?? mixHex(bg, "#ffffff", 0.065);
  const cardHover = seed.cardHover ?? mixHex(card, "#ffffff", 0.025);
  const popover = seed.popover ?? mixHex(card, "#ffffff", 0.04);
  const mf1 = seed.mutedForeground1 ?? mixHex(bg, fg, 0.68);
  const mf2 = seed.mutedForeground2 ?? mixHex(bg, fg, 0.52);
  const border = mixHex(panel, "#ffffff", 0.08);
  const input = mixHex(panel, "#ffffff", 0.12);
  return {
    ...DARK_FIXED,
    canvas: panel,
    chrome: bg,
    toolbar: panel,
    toolbarForeground: fg,
    toolbarBorder: border,
    toolbarControl: card,
    toolbarControlForeground: fg,
    toolbarControlHover: cardHover,
    surface: card,
    surfaceRaised: cardHover,
    surfaceOverlay: popover,
    text: fg,
    textMuted: mf1,
    border,
    input,
    focus: primary,
    accent: primary,
    accentForeground: primaryText,
    secondary: card,
    secondaryForeground: fg,
    muted: card,
    mutedForeground: mf1,
    placeholder: mf2,
    secondaryLabel: mf2,
    iconMuted: mf2,
    errorSurface: mixHex(panel, "#db6c66", 0.14),
    warningSurface: mixHex(panel, "#f1d357", 0.1),
    update: primary,
    updateForeground: seed.link ?? mixHex(primary, "#ffffff", 0.3),
    updateSurface: mixHex(panel, primary, 0.14),
    accentSurface: cardHover,
    accentSurfaceForeground: fg,
    messageSurface: popover,
    messageForeground: fg,
    messageAction: primary,
    messageActionForeground: primaryText,
    messageActionHover: mixHex(primary, "#ffffff", 0.12),
    codeBackground: card,
    codeForeground: fg,
    sidebar: bg,
    sidebarForeground: fg,
    sidebarMutedForeground: mf1,
    sidebarControlSurface: card,
    sidebarRowHover: mixHex(bg, "#ffffff", 0.045),
    sidebarRowActive: mixHex(bg, "#ffffff", 0.075),
    sidebarRowSelected: mixHex(bg, "#ffffff", 0.075),
    sidebarBorder: bg,
    terminalBackground: panel,
    terminalForeground: fg,
    terminalCursor: seed.link ?? mixHex(primary, "#ffffff", 0.3),
    terminalSelection: mixHex(panel, primary, 0.3),
    terminalScrollbar: mixHex(panel, "#ffffff", 0.12),
    terminalScrollbarHover: mixHex(panel, "#ffffff", 0.2),
  };
}

export function capyLightColors(seed: CapySeed): ThemeColors {
  const { bg, fg, primary, primaryText } = seed;
  const panel = seed.panel ?? mixHex(bg, "#ffffff", 0.65);
  const card = seed.card ?? mixHex(bg, "#ffffff", 0.95);
  const cardHover = seed.cardHover ?? mixHex(panel, bg, 0.35);
  const popover = seed.popover ?? card;
  const mf1 = seed.mutedForeground1 ?? mixHex(bg, fg, 0.66);
  const mf2 = seed.mutedForeground2 ?? mixHex(bg, fg, 0.52);
  const border = mixHex(panel, "#000000", 0.08);
  const input = mixHex(panel, "#000000", 0.13);
  return {
    ...LIGHT_FIXED,
    canvas: panel,
    chrome: bg,
    toolbar: panel,
    toolbarForeground: fg,
    toolbarBorder: border,
    toolbarControl: card,
    toolbarControlForeground: fg,
    toolbarControlHover: cardHover,
    surface: card,
    surfaceRaised: cardHover,
    surfaceOverlay: popover,
    text: fg,
    textMuted: mf1,
    border,
    input,
    focus: primary,
    accent: primary,
    accentForeground: primaryText,
    secondary: bg,
    secondaryForeground: fg,
    muted: bg,
    mutedForeground: mf1,
    placeholder: mf2,
    secondaryLabel: mf2,
    iconMuted: mf2,
    errorSurface: mixHex(panel, "#c7332f", 0.08),
    warningSurface: mixHex(panel, "#e0b21c", 0.1),
    update: primary,
    updateForeground: seed.link ?? mixHex(primary, "#000000", 0.2),
    updateSurface: mixHex(panel, primary, 0.1),
    accentSurface: bg,
    accentSurfaceForeground: fg,
    messageSurface: mixHex(bg, "#000000", 0.015),
    messageForeground: fg,
    messageAction: primary,
    messageActionForeground: primaryText,
    messageActionHover: mixHex(primary, "#ffffff", 0.12),
    codeBackground: cardHover,
    codeForeground: fg,
    sidebar: bg,
    sidebarForeground: fg,
    sidebarMutedForeground: mf1,
    sidebarControlSurface: card,
    sidebarRowHover: mixHex(bg, "#000000", 0.03),
    sidebarRowActive: mixHex(bg, "#000000", 0.045),
    sidebarRowSelected: mixHex(bg, "#000000", 0.045),
    sidebarBorder: bg,
    terminalBackground: panel,
    terminalForeground: fg,
    terminalCursor: primary,
    terminalSelection: mixHex(panel, primary, 0.2),
    terminalScrollbar: mixHex(panel, "#000000", 0.16),
    terminalScrollbarHover: mixHex(panel, "#000000", 0.26),
  };
}

/** Capy's default palette (neutral zinc with a blue accent). */
export const CAPY_DARK_SEED: CapySeed = {
  bg: "#09090a",
  panel: "#121213",
  card: "#1a1a1b",
  cardHover: "#1f1f20",
  popover: "#222223",
  fg: "#ebebec",
  mutedForeground1: "#99999a",
  mutedForeground2: "#737374",
  primary: "#456af6",
  primaryText: "#ffffff",
  link: "#7699fb",
};

export const CAPY_LIGHT_SEED: CapySeed = {
  bg: "#f2f2f4",
  panel: "#fafafb",
  card: "#ffffff",
  cardHover: "#f8f8f9",
  popover: "#ffffff",
  fg: "#1e1e20",
  mutedForeground1: "#666668",
  mutedForeground2: "#848486",
  primary: "#3b5de8",
  primaryText: "#ffffff",
  link: "#2a44af",
};

export const CAPY_DEFAULT_DARK_COLORS: ThemeColors = capyDarkColors(CAPY_DARK_SEED);
export const CAPY_DEFAULT_LIGHT_COLORS: ThemeColors = capyLightColors(CAPY_LIGHT_SEED);

type CapyPresetSpec = Readonly<{
  id: string;
  label: string;
  dark: CapySeed;
  light: CapySeed;
}>;

const CAPY_PRESET_SPECS: ReadonlyArray<CapyPresetSpec> = [
  {
    id: "absolutely",
    label: "Absolutely",
    dark: { bg: "#252523", fg: "#f9f9f7", primary: "#e07a5f", primaryText: "#ffffff" },
    light: { bg: "#f3f3f1", fg: "#2d2d2b", primary: "#c65b3a", primaryText: "#ffffff" },
  },
  {
    id: "bearded-oled",
    label: "Bearded OLED",
    dark: {
      bg: "#000000",
      panel: "#060606",
      card: "#0d0d0d",
      cardHover: "#121212",
      popover: "#151515",
      fg: "#b3b3b3",
      primary: "#688eff",
      primaryText: "#000000",
    },
    light: { bg: "#efeff0", fg: "#1b1b1d", primary: "#688eff", primaryText: "#000000" },
  },
  {
    id: "catppuccin",
    label: "Catppuccin",
    dark: {
      bg: "#11111b",
      panel: "#181825",
      card: "#1e1e2e",
      cardHover: "#252536",
      popover: "#313244",
      fg: "#cdd6f4",
      mutedForeground1: "#bac2de",
      mutedForeground2: "#a6adc8",
      mutedForeground3: "#7f849c",
      primary: "#cba6f7",
      primaryText: "#1e1e2e",
      link: "#cba6f7",
    },
    light: {
      bg: "#eff1f5",
      fg: "#4c4f69",
      mutedForeground1: "#5c5f77",
      mutedForeground2: "#6c6f85",
      primary: "#8839ef",
      primaryText: "#ffffff",
    },
  },
  {
    id: "codex",
    label: "Codex",
    dark: { bg: "#111111", fg: "#fcfcfc", primary: "#0169cc", primaryText: "#ffffff" },
    light: { bg: "#f3f3f3", fg: "#0d0d0d", primary: "#0169cc", primaryText: "#ffffff" },
  },
  {
    id: "crimson-evernight",
    label: "Crimson Evernight",
    dark: {
      bg: "#000000",
      panel: "#0c0709",
      card: "#170d12",
      cardHover: "#1e1318",
      popover: "#24161d",
      fg: "#ede3e6",
      mutedForeground1: "#a2989c",
      mutedForeground2: "#7b7074",
      primary: "#e27284",
      primaryText: "#270c11",
    },
    light: { bg: "#f4ebed", fg: "#2a1e22", primary: "#aa194f", primaryText: "#fff7f8" },
  },
  {
    id: "everforest",
    label: "Everforest",
    dark: { bg: "#252c30", fg: "#d3c6aa", primary: "#a7c080", primaryText: "#2d353b" },
    light: { bg: "#f4f0d9", fg: "#5c6a72", primary: "#8da101", primaryText: "#101412" },
  },
  {
    id: "firecrawl",
    label: "Firecrawl",
    dark: { bg: "#161616", fg: "#f9f9f9", primary: "#fa5d19", primaryText: "#f9f9f9" },
    light: { bg: "#f9f9f9", fg: "#262626", primary: "#fa5d19", primaryText: "#f9f9f9" },
  },
  {
    id: "github",
    label: "GitHub",
    dark: { bg: "#0d1117", fg: "#e6edf3", primary: "#58a6ff", primaryText: "#0d1117" },
    light: { bg: "#f6f8fa", fg: "#1f2328", primary: "#0969da", primaryText: "#ffffff" },
  },
  {
    id: "gruvbox",
    label: "Gruvbox",
    dark: {
      bg: "#282828",
      panel: "#2d2c2b",
      card: "#32302f",
      cardHover: "#363433",
      popover: "#3c3836",
      fg: "#ebdbb2",
      mutedForeground1: "#d5c4a1",
      mutedForeground2: "#bdae93",
      primary: "#458588",
      primaryText: "#080808",
      link: "#83a598",
    },
    light: { bg: "#f2e5bc", fg: "#3c3836", primary: "#458588", primaryText: "#080808" },
  },
  {
    id: "hub",
    label: "Hub",
    dark: { bg: "#000000", fg: "#ffffff", primary: "#ff9000", primaryText: "#000000" },
    light: { bg: "#efeff0", fg: "#1b1b1d", primary: "#d97b00", primaryText: "#170d00" },
  },
  {
    id: "linear",
    label: "Linear",
    dark: { bg: "#080a0f", fg: "#e6e9ef", primary: "#606acc", primaryText: "#ffffff" },
    light: { bg: "#f2f4f8", fg: "#2a3140", primary: "#5e6ad2", primaryText: "#ffffff" },
  },
  {
    id: "notion",
    label: "Notion",
    dark: { bg: "#151515", fg: "#d9d9d8", primary: "#3183d8", primaryText: "#ffffff" },
    light: { bg: "#f7f6f3", fg: "#37352f", primary: "#3183d8", primaryText: "#ffffff" },
  },
  {
    id: "one",
    label: "One",
    dark: { bg: "#21252b", fg: "#abb2bf", primary: "#70757f", primaryText: "#ffffff" },
    light: { bg: "#eaeaeb", fg: "#383a42", primary: "#5871ef", primaryText: "#ffffff" },
  },
];

export const CAPY_THEME_COLLECTION = { id: "capy", label: "Capy" } as const;

export const CAPY_PRESET_THEMES: ReadonlyArray<ThemeDefinition> = CAPY_PRESET_SPECS.map(
  (spec): ThemeDefinition => ({
    id: spec.id,
    label: spec.label,
    appearance: "dark",
    colors: capyDarkColors(spec.dark),
    variants: { light: capyLightColors(spec.light) },
    collection: CAPY_THEME_COLLECTION,
  }),
);
