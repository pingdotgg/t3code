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

export const MOBILE_TABLE_LAYOUT = {
  borderRadius: 8,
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
  primaryFill?: string;
  selectionFill?: string;
  table: Readonly<{
    fill: string;
    headerFill: string;
    border: string;
    hairline: string;
    columnRules: boolean;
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
  const elevated = colors["--color-card-alt"];
  const bubble = colors["--color-user-bubble"];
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
  ) => ({
    fill,
    headerFill,
    border: mix(fill, foreground, edge),
    hairline: mix(fill, foreground, grid),
    columnRules,
  });

  switch (style) {
    case "gradient-rim": {
      const fill = mix(canvas, foreground, dark ? 0.025 : 0.015);
      const rim = line(dark ? 0.12 : 0.085);
      return {
        card: surface(grouped, rim),
        composer: surface(flattenThemeColor(colors["--color-composer-surface"], canvas), rim),
        bubble: surface(bubble, rim),
        table: table(
          fill,
          mix(fill, dark ? "#ffffff" : "#000000", dark ? 0.024 : 0.016),
          0.12,
          0.1,
        ),
      };
    }
    case "flat": {
      const fill = dark ? mix(canvas, foreground, 0.05) : mix(canvas, grouped, 0.55);
      const rim = line(0.1);
      return {
        card: surface(fill, rim),
        composer: surface(fill, rim),
        bubble: surface(fill, rim),
        table: table(fill, mix(fill, "#ffffff", dark ? 0.05 : 0.65), 0.1, 0.1, false),
      };
    }
    case "soft-gradient": {
      const fill = mix(canvas, grouped, 0.6);
      const raised = mix(grouped, elevated, 0.45);
      const rim = line(dark ? 0.075 : 0.06);
      return {
        card: surface(raised, rim),
        composer: surface(raised, rim),
        bubble: surface(mix(bubble, raised, 0.5), rim),
        table: table(fill, mix(fill, elevated, 0.65), 0.09, 0.075),
      };
    }
    case "aqua-gloss-full":
    case "aqua-blue": {
      const fill = mix(canvas, "#ffffff", dark ? 0.055 : 0.58);
      const highlight = dark ? "rgba(255, 255, 255, 0.32)" : "#ffffff";
      const rim = line(dark ? 0.21 : 0.15);
      return {
        card: surface(fill, rim, highlight),
        composer: surface(mix(grouped, "#ffffff", dark ? 0.07 : 0.48), rim, highlight),
        bubble: surface(mix(bubble, fill, 0.55), rim, highlight),
        ...(style === "aqua-blue"
          ? {
              primaryFill: themeColorWithContrast(accent, "#ffffff"),
              selectionFill: mix(fill, accent, 0.17),
            }
          : {}),
        table: table(
          fill,
          mix(fill, dark ? "#ffffff" : foreground, dark ? 0.045 : 0.035),
          0.18,
          0.12,
        ),
      };
    }
    case "gradient-rim-everywhere": {
      const rim = line(dark ? 0.28 : 0.22);
      return {
        card: surface("transparent", rim),
        composer: surface(canvas, rim),
        bubble: surface("transparent", rim),
        table: table(canvas, mix(canvas, foreground, 0.045), 0.23, 0.18),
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
