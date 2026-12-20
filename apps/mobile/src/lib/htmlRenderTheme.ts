import {
  mobileHtmlRenderTheme as buildMobileHtmlRenderTheme,
  type MobileThemeAppearance,
  type MobileThemeId,
  type MobileThemeVariables,
} from "./mobileTheme";

export function mobileHtmlRenderTheme(input: {
  readonly themeId: MobileThemeId;
  readonly appearance: MobileThemeAppearance;
  readonly variables: MobileThemeVariables;
  readonly systemColors: boolean;
  readonly platform: string;
}) {
  return buildMobileHtmlRenderTheme({
    themeId: input.themeId,
    appearance: input.appearance,
    variables: input.variables,
    systemColors: input.systemColors,
    canvasVariable: input.platform === "android" ? "--color-thread-canvas" : "--color-screen",
  });
}
