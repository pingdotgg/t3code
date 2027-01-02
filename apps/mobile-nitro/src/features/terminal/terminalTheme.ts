import type { ThemeDefinition } from "@t3tools/shared/themePalettes";
import {
  flattenThemeColor,
  getMobileThemeColors,
  getMobileThemeVariables,
  themeColorToNativeColor,
  type MobileThemeId,
} from "@t3tools/shared/mobileTheme";

export type TerminalAppearanceScheme = "light" | "dark";

export interface TerminalTheme {
  readonly background: string;
  readonly foreground: string;
  readonly mutedForeground: string;
  readonly border: string;
  readonly cursorForeground: string;
  readonly cursorBackground: string;
  readonly palette: TerminalPalette;
}

type TerminalPalette = readonly [
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
];

const PIERRE_LIGHT_THEME: TerminalTheme = {
  background: "#fcfcfc",
  foreground: "#6C6C71",
  mutedForeground: "#8E8E95",
  border: "#eeeeef",
  cursorForeground: "#009fff",
  cursorBackground: "#fcfcfc",
  palette: [
    "#1F1F21",
    "#ff2e3f",
    "#0dbe4e",
    "#ffca00",
    "#009fff",
    "#c635e4",
    "#08c0ef",
    "#c6c6c8",
    "#1F1F21",
    "#ff2e3f",
    "#0dbe4e",
    "#ffca00",
    "#009fff",
    "#c635e4",
    "#08c0ef",
    "#c6c6c8",
  ],
};

const PIERRE_DARK_THEME: TerminalTheme = {
  background: "#0a0a0a",
  foreground: "#adadb1",
  mutedForeground: "#8E8E95",
  border: "#2e2e30",
  cursorForeground: "#009fff",
  cursorBackground: "#0a0a0a",
  palette: [
    "#141415",
    "#ff2e3f",
    "#0dbe4e",
    "#ffca00",
    "#009fff",
    "#c635e4",
    "#08c0ef",
    "#c6c6c8",
    "#141415",
    "#ff2e3f",
    "#0dbe4e",
    "#ffca00",
    "#009fff",
    "#c635e4",
    "#08c0ef",
    "#c6c6c8",
  ],
};

function getPierreTerminalTheme(scheme: TerminalAppearanceScheme): TerminalTheme {
  return scheme === "light" ? PIERRE_LIGHT_THEME : PIERRE_DARK_THEME;
}

export function getMobileTerminalTheme(
  themeId: MobileThemeId,
  scheme: TerminalAppearanceScheme,
  customThemes?: ReadonlyArray<ThemeDefinition>,
): TerminalTheme {
  const base = getPierreTerminalTheme(scheme);
  const paletteId = themeId === "material-you" ? "t3-code" : themeId;
  const palette = getMobileThemeColors(paletteId, scheme, customThemes);
  const colors = getMobileThemeVariables(paletteId, scheme, customThemes);
  // The native terminals only read opaque hex, and an added theme can have translucent colors.
  const canvas = flattenThemeColor(
    themeColorToNativeColor(palette.canvas),
    scheme === "light" ? "#ffffff" : "#000000",
  );
  const background = flattenThemeColor(themeColorToNativeColor(palette.terminalBackground), canvas);
  return {
    ...base,
    background,
    foreground: flattenThemeColor(themeColorToNativeColor(palette.terminalForeground), background),
    mutedForeground: colors["--color-foreground-muted"],
    border: colors["--color-border"],
    cursorForeground: flattenThemeColor(
      themeColorToNativeColor(palette.terminalCursor),
      background,
    ),
    cursorBackground: background,
  };
}

export function buildGhosttyThemeConfig(theme: TerminalTheme): string {
  const lines = [
    `background = ${theme.background}`,
    `foreground = ${theme.foreground}`,
    `cursor-color = ${theme.cursorForeground}`,
    `cursor-text = ${theme.cursorBackground}`,
  ];

  for (const [index, color] of theme.palette.entries()) {
    lines.push(`palette = ${index}=${color}`);
  }

  return `${lines.join("\n")}\n`;
}
