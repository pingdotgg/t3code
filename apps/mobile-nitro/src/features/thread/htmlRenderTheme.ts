import { useAtomValue } from "@effect/atom-react";
import {
  HTML_RENDER_DEFAULT_FONTS,
  htmlRenderTheme,
  type HtmlRenderTheme,
} from "@t3tools/shared/htmlRender";
import {
  DEFAULT_MOBILE_THEME_ID,
  findCustomMobileTheme,
  getMobileThemeColors,
  getMobileThemeVariables,
  type MobileThemeAppearance,
  nativeColors,
} from "@t3tools/shared/mobileTheme";
import type { ThemeDefinition } from "@t3tools/shared/themePalettes";
import { useActiveThemeId } from "../../state/cabricodeOrgDefaults.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import type { ThemeId } from "../../state/preferences.logic.ts";
import {
  materialYouPaletteToMobileThemeVariables,
  readSystemColorPalettes,
} from "../../ui/materialYou.ts";
import { useTheme } from "../../ui/theme.ts";

// `custom` is the added theme it was built from; an edit replaces that object under the same id.
const cache = new Map<
  string,
  { readonly custom: ThemeDefinition | undefined; readonly theme: HtmlRenderTheme }
>();

/**
 * apps/mobile's mobileHtmlRenderTheme: the app theme as CSS variables for HTML renders and MCP
 * apps. WebViews cannot load bundled fonts, so it uses system stacks.
 * One object per theme, so a changed identity means a changed theme.
 */
function themeFor(
  themeId: ThemeId,
  appearance: MobileThemeAppearance,
  customThemes: ReadonlyArray<ThemeDefinition>,
): HtmlRenderTheme {
  const custom = findCustomMobileTheme(themeId, customThemes);
  const key = `${themeId}:${appearance}`;
  const cached = cache.get(key);
  let theme = cached?.custom === custom ? cached?.theme : undefined;
  if (theme === undefined) {
    const systemPalette =
      themeId === "material-you" ? (readSystemColorPalettes()?.[appearance] ?? null) : null;
    const paletteId = themeId === "material-you" ? DEFAULT_MOBILE_THEME_ID : themeId;
    const baseVariables = getMobileThemeVariables(paletteId, appearance, customThemes);
    const variables = systemPalette
      ? materialYouPaletteToMobileThemeVariables(systemPalette, appearance, baseVariables)
      : baseVariables;
    const canvas = variables["--color-screen"];
    const baseColors = getMobileThemeColors(paletteId, appearance, customThemes);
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
    cache.set(key, { custom, theme });
  }
  return theme;
}

export function useHtmlRenderTheme(): HtmlRenderTheme {
  const appearance = useTheme().appearance;
  const customThemes = useAtomValue(preferencesAtom, (preferences) => preferences.customThemes);
  return themeFor(useActiveThemeId(appearance), appearance, customThemes);
}
