import { useAtomValue } from "@effect/atom-react";
import type { HtmlRenderTheme } from "@t3tools/shared/htmlRender";
import {
  DEFAULT_MOBILE_THEME_ID,
  getMobileThemeVariables,
  mobileHtmlRenderTheme,
  type MobileThemeAppearance,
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
 * The app theme as CSS variables for HTML renders and MCP apps.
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
    theme = mobileHtmlRenderTheme({
      themeId,
      appearance,
      variables,
      systemColors: systemPalette !== null,
      canvasVariable: "--color-screen",
    });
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
