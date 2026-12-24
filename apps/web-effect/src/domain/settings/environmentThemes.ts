import type { EnvironmentTheme } from "@t3tools/contracts/server";
import { createVividThemeColors, toCanonicalThemeColor } from "@t3tools/shared/themeColors";
import { isReservedThemeId } from "@t3tools/shared/themeFile";
import {
  THEME_COLOR_ROLES,
  type ThemeAppearance,
  type ThemeColorRole,
  type ThemeColors,
} from "@t3tools/shared/themePalettes";

import { standardPaintedThemeColors } from "../../lib/contextChips.ts";
import type { CoreThemeDefinition } from "./CoreThemes.ts";

// apps/web's publishedThemeDefinitions (themePalette.ts). Generating colors needs culori, so this
// module loads only once an environment publishes themes.

const ROLE_SET: ReadonlySet<string> = new Set(THEME_COLOR_ROLES);

function colorOverrides(
  value: Readonly<Record<string, unknown>>,
): Partial<Record<ThemeColorRole, string>> {
  const overrides: Partial<Record<ThemeColorRole, string>> = {};
  for (const [role, color] of Object.entries(value)) {
    const normalized = toCanonicalThemeColor(color);
    if (ROLE_SET.has(role) && normalized) overrides[role as ThemeColorRole] = normalized;
  }
  return overrides;
}

function publishedColors(
  theme: EnvironmentTheme,
  appearance: ThemeAppearance,
  colors: Readonly<Record<string, string>> | undefined,
): ThemeColors {
  // A variant builds on its appearance's stock colors: generating from a dark seed canvas would
  // give a light variant unreadable colors.
  const base =
    appearance === theme.appearance && theme.canvas !== undefined && theme.accent !== undefined
      ? createVividThemeColors(appearance, theme.canvas, theme.accent)
      : // The standard theme as the app paints it; the default palette is purple.
        standardPaintedThemeColors(appearance);
  return { ...base, ...colorOverrides(colors ?? {}) };
}

export function publishedThemeDefinitions(
  themes: ReadonlyArray<EnvironmentTheme>,
): ReadonlyArray<CoreThemeDefinition> {
  return themes
    .filter((theme) => {
      if (isReservedThemeId(theme.id)) return false;
      if (theme.canvas !== undefined && theme.accent !== undefined) return true;
      const other = theme.appearance === "dark" ? "light" : "dark";
      return [theme.colors, theme.variants?.[other]].some(
        (colors) => colors !== undefined && Object.keys(colorOverrides(colors)).length > 0,
      );
    })
    .map((theme) => {
      const variants: { light?: ThemeColors; dark?: ThemeColors } = {};
      for (const appearance of ["light", "dark"] as const) {
        const colors = theme.variants?.[appearance];
        if (appearance !== theme.appearance && colors !== undefined) {
          variants[appearance] = publishedColors(theme, appearance, colors);
        }
      }
      return {
        id: theme.id,
        label: theme.name,
        appearance: theme.appearance,
        colors: publishedColors(theme, theme.appearance, theme.colors),
        ...(Object.keys(variants).length > 0 ? { variants } : {}),
        ...(theme.css ? { css: theme.css } : {}),
      };
    });
}
