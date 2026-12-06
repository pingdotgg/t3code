import type { SurfaceStyle } from "@t3tools/contracts/settings";
import { msg, type Msg } from "gt-i18n";
import {
  flattenThemeColor,
  themeColorWithAlpha,
  themeColorWithContrast,
  type MobileThemeVariables,
} from "./mobileTheme.ts";

export const MOBILE_SURFACE_STYLE_LABELS: Readonly<Record<SurfaceStyle, string | Msg>> = {
  "gradient-rim": msg({ context: "surface style" })`Standard`,
  flat: msg({ context: "surface style" })`Flat`,
  "soft-gradient": msg({ context: "surface style" })`Soft`,
  "aqua-gloss-full": msg({ context: "surface style" })`Gloss`,
  "aqua-blue": msg({ context: "surface style" })`Accent gloss`,
  "gradient-rim-everywhere": msg({ context: "surface style" })`Outline`,
};
export const MOBILE_SURFACE_STYLE_LABEL = msg({ context: "surface style picker" })`Style`;

// Matches web's --radius-row-card (10px) and table cell padding (0.5rem 0.75rem).
export const MOBILE_TABLE_LAYOUT = {
  borderRadius: 10,
  cellPaddingHorizontal: 12,
  cellPaddingVertical: 8,
};

interface SurfaceTokens {
  readonly backgroundColor: string;
  readonly borderColor: string;
  readonly borderTopColor: string;
}

type MobileSurfaceStyleTokens = Readonly<{
  card: SurfaceTokens;
  composer: SurfaceTokens;
  bubble: SurfaceTokens;
  shadowOpacity: number;
  primaryFill?: string;
  selectionFill?: string;
  table: Readonly<{
    fill: string;
    headerFill: string;
    border: string;
    hairline: string;
    columnRules: boolean;
    headerBold: boolean;
  }>;
}>;

function buildTokens(
  style: SurfaceStyle,
  colors: MobileThemeVariables,
  dark: boolean,
): MobileSurfaceStyleTokens {
  const canvas = colors["--color-thread-canvas"];
  const foreground = colors["--color-foreground"];
  const accent = colors["--color-focus"];
  const grouped = colors["--color-grouped-card"];
  const bubble = colors["--color-user-bubble"];
  const defaultComposer = flattenThemeColor(colors["--color-composer-surface"], canvas);
  const mix = (fill: string, tint: string, amount: number) =>
    flattenThemeColor(themeColorWithAlpha(tint, amount), fill);
  const line = (amount: number) => themeColorWithAlpha(foreground, amount);
  const surface = (backgroundColor: string, borderColor: string, borderTopColor = borderColor) => ({
    backgroundColor,
    borderColor,
    borderTopColor,
  });
  // The native grid draws neighboring cell edges over each other, so use opaque strokes.
  const table = (
    fill: string,
    headerFill: string,
    edge: number,
    grid: number,
    columnRules = true,
    headerBold = false,
  ) => ({
    fill,
    headerFill,
    border: mix(fill, foreground, edge),
    hairline: mix(fill, foreground, grid),
    columnRules,
    headerBold,
  });

  switch (style) {
    case "gradient-rim": {
      // Web Standard: subtle sunken well for tables, quiet header tint, ~6% hairline / ~9% outer border.
      const tableFill = dark ? mix(canvas, "#000000", 0.08) : mix(canvas, "#000000", 0.03);
      const tableHeaderFill = dark
        ? mix(tableFill, "#ffffff", 0.045)
        : mix(tableFill, "#000000", 0.025);
      const rim = line(dark ? 0.1 : 0.08);
      const topRim = dark ? "rgba(255, 255, 255, 0.15)" : "rgba(0, 0, 0, 0.09)";
      return {
        card: surface(grouped, rim, topRim),
        composer: surface(defaultComposer, rim, topRim),
        bubble: surface(bubble, rim, topRim),
        shadowOpacity: 0,
        table: table(tableFill, tableHeaderFill, dark ? 0.1 : 0.095, dark ? 0.065 : 0.06),
      };
    }
    case "flat": {
      // Web Flat: solid two-step fill ladder (middle/high), no rims on composer/bubble,
      // bold table header on elevated flat-high, single 10% hairline, no column rules.
      const flatMiddle = dark ? mix(canvas, "#ffffff", 0.035) : mix(canvas, "#000000", 0.04);
      const flatHigh = dark ? mix(canvas, "#ffffff", 0.085) : mix(grouped, "#ffffff", 0.65);
      const hairline = line(0.1);
      return {
        card: surface(flatMiddle, hairline),
        composer: surface(flatHigh, "transparent"),
        bubble: surface(mix(bubble, flatHigh, 0.45), "transparent"),
        shadowOpacity: 0,
        table: table(flatMiddle, flatHigh, 0.1, 0.09, false, true),
      };
    }
    case "soft-gradient": {
      // Web Soft: rimless raised face with a gentle drop shadow and calm table hairlines.
      const raised = dark ? mix(canvas, "#ffffff", 0.075) : mix(grouped, "#ffffff", 0.55);
      const tableFill = dark ? mix(canvas, "#ffffff", 0.045) : mix(canvas, "#000000", 0.02);
      const tableHeaderFill = dark ? raised : mix(grouped, "#ffffff", 0.4);
      return {
        card: surface(raised, "transparent"),
        composer: surface(raised, "transparent"),
        bubble: surface(mix(bubble, raised, 0.5), "transparent"),
        shadowOpacity: dark ? 0.3 : 0.08,
        table: table(tableFill, tableHeaderFill, dark ? 0.07 : 0.055, dark ? 0.055 : 0.045),
      };
    }
    case "aqua-gloss-full":
    case "aqua-blue": {
      // Web Gloss / Accent gloss: quiet lifted container fill with soft shadow and subtle top sheen;
      // composer keeps Standard's calm face, while aqua-blue tints primary actions and selections.
      const containerFill = dark ? mix(canvas, "#ffffff", 0.055) : mix(grouped, "#ffffff", 0.45);
      const subtleEdge = line(dark ? 0.09 : 0.07);
      const specularTop = dark ? "rgba(255, 255, 255, 0.18)" : "rgba(255, 255, 255, 0.9)";
      const tableHeaderFill = dark
        ? mix(containerFill, "#ffffff", 0.04)
        : mix(containerFill, "#000000", 0.025);
      return {
        card: surface(containerFill, subtleEdge, specularTop),
        composer: surface(defaultComposer, subtleEdge, specularTop),
        bubble: surface(mix(bubble, containerFill, 0.45), subtleEdge, specularTop),
        shadowOpacity: dark ? 0.34 : 0.09,
        ...(style === "aqua-blue"
          ? {
              primaryFill: themeColorWithContrast(accent, "#ffffff"),
              selectionFill: mix(containerFill, accent, dark ? 0.22 : 0.14),
            }
          : {}),
        table: table(containerFill, tableHeaderFill, dark ? 0.09 : 0.075, dark ? 0.06 : 0.05),
      };
    }
    case "gradient-rim-everywhere": {
      // Web Outline: solid raised fills (never transparent), no drop shadow, crisp top-lit rim.
      const raised = dark ? mix(canvas, "#ffffff", 0.065) : mix(grouped, "#ffffff", 0.5);
      const rim = dark ? "rgba(255, 255, 255, 0.11)" : "rgba(0, 0, 0, 0.08)";
      const topRim = dark ? "rgba(255, 255, 255, 0.22)" : "rgba(0, 0, 0, 0.14)";
      const tableFill = dark ? mix(canvas, "#ffffff", 0.03) : mix(canvas, "#000000", 0.02);
      const tableHeaderFill = dark ? raised : mix(canvas, "#000000", 0.045);
      return {
        card: surface(raised, rim, topRim),
        composer: surface(raised, topRim, topRim),
        bubble: surface(mix(bubble, raised, 0.4), rim, topRim),
        shadowOpacity: 0,
        table: table(tableFill, tableHeaderFill, dark ? 0.14 : 0.11, dark ? 0.08 : 0.065),
      };
    }
  }
}

const tokensByPalette = new WeakMap<MobileThemeVariables, Map<string, MobileSurfaceStyleTokens>>();

export function resolveMobileSurfaceStyleTokens(
  style: SurfaceStyle,
  colors: MobileThemeVariables,
  dark: boolean,
): MobileSurfaceStyleTokens {
  let tokensByStyle = tokensByPalette.get(colors);
  if (tokensByStyle === undefined) {
    tokensByStyle = new Map();
    tokensByPalette.set(colors, tokensByStyle);
  }
  const key = `${style}:${dark}`;
  let tokens = tokensByStyle.get(key);
  if (tokens === undefined) {
    tokens = buildTokens(style, colors, dark);
    tokensByStyle.set(key, tokens);
  }
  return tokens;
}
