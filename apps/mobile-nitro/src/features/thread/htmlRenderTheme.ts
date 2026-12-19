import { useAtomValue } from "@effect/atom-react";
import {
  HTML_RENDER_DEFAULT_FONTS,
  htmlRenderTheme,
  type HtmlRenderTheme,
} from "@t3tools/shared/htmlRender";
import {
  DEFAULT_MOBILE_THEME_ID,
  getMobileThemeColors,
  getMobileThemeVariables,
  type MobileThemeAppearance,
  nativeColors,
} from "@t3tools/shared/mobileTheme";
import { preferencesAtom } from "../../state/preferences.ts";
import type { ThemeId } from "../../state/preferences.logic.ts";
import {
  materialYouPaletteToMobileThemeVariables,
  readSystemColorPalettes,
} from "../../ui/materialYou.ts";
import { useTheme } from "../../ui/theme.ts";

const cache = new Map<string, HtmlRenderTheme>();

/**
 * apps/mobile's mobileHtmlRenderTheme: the app theme as CSS variables for HTML renders and MCP
 * apps. WebViews cannot load bundled fonts, so it uses system stacks.
 * One object per theme, so a changed identity means a changed theme.
 */
function themeFor(themeId: ThemeId, appearance: MobileThemeAppearance): HtmlRenderTheme {
  const key = `${themeId}:${appearance}`;
  let theme = cache.get(key);
  if (theme === undefined) {
    const systemPalette =
      themeId === "material-you" ? (readSystemColorPalettes()?.[appearance] ?? null) : null;
    const builtinId = themeId === "material-you" ? DEFAULT_MOBILE_THEME_ID : themeId;
    const baseVariables = getMobileThemeVariables(builtinId, appearance);
    const variables = systemPalette
      ? materialYouPaletteToMobileThemeVariables(systemPalette, appearance, baseVariables)
      : baseVariables;
    const canvas = variables["--color-screen"];
    const baseColors = getMobileThemeColors(builtinId, appearance);
    const colors = systemPalette
      ? {
          ...baseColors,
          background: variables["--color-screen"],
          foreground: variables["--color-foreground"],
          muted: variables["--color-subtle"],
          mutedForeground: variables["--color-foreground-muted"],
          border: variables["--color-border"],
          card: variables["--color-card"],
          primary: variables["--color-primary"],
          primaryForeground: variables["--color-primary-foreground"],
        }
      : baseColors;
    theme = htmlRenderTheme(
      { ...nativeColors(colors), canvas },
      appearance,
      HTML_RENDER_DEFAULT_FONTS,
    );
    cache.set(key, theme);
  }
  return theme;
}

export function useHtmlRenderTheme(): HtmlRenderTheme {
  const appearance = useTheme().appearance;
  const preferences = useAtomValue(preferencesAtom);
  return themeFor(
    appearance === "dark" ? preferences.darkThemeId : preferences.lightThemeId,
    appearance,
  );
}
