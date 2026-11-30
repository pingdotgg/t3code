import clerkTheme from "../../../clerk-theme.json";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

export function useOpenConnectTheme() {
  const { themeAppearance } = useAppearancePreferences();
  const isDark = themeAppearance === "dark";
  return {
    isDark,
    colors: isDark ? clerkTheme.darkColors : clerkTheme.colors,
    borderRadius: clerkTheme.design.borderRadius,
  };
}
