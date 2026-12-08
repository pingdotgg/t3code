import {
  flattenThemeColor,
  themeColorWithAlpha,
  type MobileThemeVariables,
} from "@t3tools/shared/mobileTheme";

import type { ThemePreference } from "../state/preferences.logic.ts";

export interface WidgetPalette {
  readonly background: string;
  readonly foreground: string;
  readonly secondary: string;
  readonly track: string;
  readonly danger: string;
}

export interface WidgetTheme {
  readonly mode: ThemePreference;
  readonly light: WidgetPalette;
  readonly dark: WidgetPalette;
}

export function createWidgetTheme(
  mode: ThemePreference,
  palettes: Readonly<Record<"light" | "dark", MobileThemeVariables>>,
): WidgetTheme {
  const palette = (variables: MobileThemeVariables): WidgetPalette => ({
    background: variables["--color-card"],
    foreground: variables["--color-foreground"],
    secondary: variables["--color-foreground-secondary"],
    track: flattenThemeColor(
      themeColorWithAlpha(variables["--color-foreground"], 0.07),
      variables["--color-card"],
    ),
    danger: variables["--color-danger-foreground"],
  });
  return { mode, light: palette(palettes.light), dark: palette(palettes.dark) };
}
