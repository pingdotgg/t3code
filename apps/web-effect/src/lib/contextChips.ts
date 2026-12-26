import {
  formatThemeColorNumber,
  getStandardThemeColors,
  mixThemeRgbColors,
  parseThemeColor,
  solveOklchLightness,
  themeContrastRatio,
  themeOklchToRgb,
  themeRelativeLuminance,
  themeRgbToHexColor,
  THEME_BLACK_FOREGROUND,
  THEME_WHITE_FOREGROUND,
  type ThemeRgbColor,
} from "@t3tools/shared/themeColors";
import type { ThemeAppearance, ThemeColors } from "@t3tools/shared/themePalettes";

// apps/web's lib/contextChipAccents.ts and themePalette.ts `contextChipVariables`: each chip
// kind's accent with its lightness solved per theme to keep 5:1 contrast on every surface the
// chip sits on. index.css has no fallback for these; the theme writes them on :root.

export const CONTEXT_CHIP_ACCENTS = {
  image: "oklch(0.62 0.136 237)",
  video: "oklch(0.62 0.16 48)",
  file: "oklch(0.62 0.136 237)",
  mention: "oklch(0.62 0.11 215)",
  terminal: "oklch(0.62 0.134 163)",
  element: "oklch(0.62 0.134 70)",
  "preview-annotation": "oklch(0.62 0.134 70)",
  "review-comment": "oklch(0.62 0.16 292)",
  "pull-request": "oklch(0.62 0.16 277)",
  "pr-open": "oklch(0.62 0.134 163)",
  "pr-draft": "oklch(0.62 0.02 259)",
  "pr-merged": "oklch(0.62 0.16 292)",
  "pr-closed": "oklch(0.62 0.16 16)",
  skill: "oklch(0.62 0.16 322)",
  model: "oklch(0.62 0.13 105)",
  thread: "oklch(0.62 0.12 190)",
  environment: "oklch(0.62 0.11 145)",
  citation: "oklch(0.62 0.16 259)",
  "doc-pdf": "oklch(0.62 0.16 24)",
  "doc-word": "oklch(0.62 0.136 248)",
  "doc-spreadsheet": "oklch(0.62 0.134 148)",
  "doc-slides": "oklch(0.62 0.134 56)",
  "doc-epub": "oklch(0.62 0.16 291)",
} as const;

export type ContextChipAccentKind = keyof typeof CONTEXT_CHIP_ACCENTS;

/** `var(--context-chip-<kind>)`'s name. */
export const contextChipColorVariable = (kind: ContextChipAccentKind): string =>
  `--context-chip-${kind}`;

/** apps/web contextChipAccentWithHueOf: `kind`'s solved lightness in `color`'s chroma and hue. */
export function contextChipAccentWithHueOf(
  kind: ContextChipAccentKind,
  color: string,
): string | null {
  const parsed = parseThemeColor(color);
  if (!parsed) return null;
  const { C, h } = parsed.color;
  return `oklch(from var(${contextChipColorVariable(kind)}) l ${formatThemeColorNumber(C, 4)} ${formatThemeColorNumber(h, 2)})`;
}

const CONTRAST = 5;
const MESSAGE_VARIABLE = "--context-chip-message";
const INVALID_VARIABLE = "--context-chip-invalid";

// Roles where index.css visibly differs from the shared palette mobile uses: the message
// bubbles, and the true black dark canvas, chrome, toolbar and terminal.
const STANDARD_PAINTED: Record<ThemeAppearance, Partial<ThemeColors>> = {
  light: { messageSurface: "#ebebed" },
  dark: {
    canvas: "#000000",
    chrome: "#000000",
    toolbar: "#000000",
    terminalBackground: "#000000",
    messageSurface: "#1e1e1e",
  },
};

export const standardPaintedThemeColors = (appearance: ThemeAppearance): ThemeColors => ({
  ...getStandardThemeColors(appearance),
  ...STANDARD_PAINTED[appearance],
});

export function contextChipVariables(colors: ThemeColors): Readonly<Record<string, string>> {
  // CSS paints surfaces from their unrounded OKLCH, so measure them unrounded.
  const parsedCanvas = parseThemeColor(colors.canvas);
  const canvas = parsedCanvas ? themeOklchToRgb(parsedCanvas.color, false) : THEME_WHITE_FOREGROUND;
  const onCanvas = (value: string) => {
    const parsed = parseThemeColor(value);
    return parsed
      ? mixThemeRgbColors(canvas, themeOklchToRgb(parsed.color, false), parsed.alpha)
      : canvas;
  };
  const isDark = (color: ThemeRgbColor) => themeRelativeLuminance(color) < 0.179;
  const messageMatchesCanvas = isDark(onCanvas(colors.messageSurface)) === isDark(canvas);
  const surfaces = [canvas, onCanvas(colors.surface), onCanvas(colors.surfaceRaised)];
  if (messageMatchesCanvas) surfaces.push(onCanvas(colors.messageSurface));
  const contrastOnSurfaces = (color: ThemeRgbColor) =>
    Math.min(...surfaces.map((surface) => themeContrastRatio(color, surface)));
  const blackContrast = contrastOnSurfaces(THEME_BLACK_FOREGROUND);
  const whiteContrast = contrastOnSurfaces(THEME_WHITE_FOREGROUND);
  const direction = blackContrast >= whiteContrast ? "darker" : "lighter";
  const minContrast = Math.min(CONTRAST, Math.max(blackContrast, whiteContrast));
  const accents: Array<readonly [string, string]> = [
    ...Object.entries(CONTEXT_CHIP_ACCENTS).map(
      ([kind, accent]) => [`--context-chip-${kind}`, accent] as const,
    ),
    [INVALID_VARIABLE, colors.errorForeground],
  ];
  const variables: Record<string, string> = Object.fromEntries(
    accents.flatMap(([variable, accent]) => {
      const parsed = parseThemeColor(accent);
      if (!parsed) return [];
      const solved = solveOklchLightness(parsed.color, surfaces, minContrast, direction);
      return [[variable, themeRgbToHexColor(themeOklchToRgb(solved))]];
    }),
  );
  if (!messageMatchesCanvas) variables[MESSAGE_VARIABLE] = colors.messageForeground;
  return variables;
}
