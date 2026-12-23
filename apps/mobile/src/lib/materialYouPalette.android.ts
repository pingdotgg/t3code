import { Platform } from "react-native";

import type { MaterialYouPalette, MaterialYouPalettes } from "./materialYouPalette";

// Android 12 (API 31) introduced Material You dynamic colors; checking Platform.Version avoids
// loading @expo/ui/jetpack-compose at startup when the default theme is active.
export const isSystemColorsAvailable =
  Platform.OS === "android" && typeof Platform.Version === "number" && Platform.Version >= 31;

export function readSystemColorPalettes(): MaterialYouPalettes | null {
  if (!isSystemColorsAvailable) return null;

  const jetpackCompose = require("@expo/ui/jetpack-compose") as {
    readonly isDynamicColorAvailable: boolean;
    readonly getMaterialColors: (options: {
      readonly scheme: "light" | "dark";
    }) => MaterialYouPalette;
  };
  if (!jetpackCompose.isDynamicColorAvailable) return null;

  return {
    light: jetpackCompose.getMaterialColors({ scheme: "light" }),
    dark: jetpackCompose.getMaterialColors({ scheme: "dark" }),
  };
}
