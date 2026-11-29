import { useAtomValue } from "@effect/atom-react";
import {
  HTML_RENDER_DEFAULT_FONTS,
  htmlRenderTheme,
  type HtmlRenderTheme,
} from "@t3tools/shared/htmlRender";
import {
  getMobileThemeColors,
  getMobileThemeVariables,
  type MobileThemeAppearance,
  nativeColors,
} from "@t3tools/shared/mobileTheme";
import { useColorScheme } from "react-nitro-renderer";

import { preferencesAtom } from "../../state/preferences.ts";
import type { ThemeId } from "../../state/preferences.logic.ts";

const cache = new Map<string, HtmlRenderTheme>();

/**
 * apps/mobile's mobileHtmlRenderTheme on iOS (no system colors): the app theme as CSS variables for
 * HTML renders and MCP apps. WebViews cannot load bundled fonts, so it uses system stacks.
 * One object per theme, so a changed identity means a changed theme.
 */
function themeFor(themeId: ThemeId, appearance: MobileThemeAppearance): HtmlRenderTheme {
  const key = `${themeId}:${appearance}`;
  let theme = cache.get(key);
  if (theme === undefined) {
    const canvas = getMobileThemeVariables(themeId, appearance)["--color-screen"];
    theme = htmlRenderTheme(
      { ...nativeColors(getMobileThemeColors(themeId, appearance)), canvas },
      appearance,
      HTML_RENDER_DEFAULT_FONTS,
    );
    cache.set(key, theme);
  }
  return theme;
}

export function useHtmlRenderTheme(): HtmlRenderTheme {
  const appearance = useColorScheme() === "dark" ? "dark" : "light";
  const preferences = useAtomValue(preferencesAtom);
  return themeFor(
    appearance === "dark" ? preferences.darkThemeId : preferences.lightThemeId,
    appearance,
  );
}
