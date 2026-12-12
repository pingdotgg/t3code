import type { MaterialColors, MaterialColorsOptions } from "@expo/ui/jetpack-compose";
import { requireOptionalNativeModule } from "expo";

import type { MaterialYouPalettes } from "./materialYouPalette";

// Reads ExpoUI directly: the theme loads at launch, and @expo/ui/jetpack-compose's barrel would
// load every Compose component with it.
const ExpoUI = requireOptionalNativeModule<{
  readonly isDynamicColorAvailable?: boolean;
  getMaterialColors(options: MaterialColorsOptions): MaterialColors;
}>("ExpoUI");

export const isSystemColorsAvailable = ExpoUI?.isDynamicColorAvailable ?? false;

export function readSystemColorPalettes(): MaterialYouPalettes | null {
  if (!ExpoUI || !isSystemColorsAvailable) return null;

  return {
    light: ExpoUI.getMaterialColors({ scheme: "light" }),
    dark: ExpoUI.getMaterialColors({ scheme: "dark" }),
  };
}
