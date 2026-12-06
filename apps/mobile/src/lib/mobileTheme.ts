// The theme derivation is shared with apps/mobile-nitro.
import {
  DEFAULT_MOBILE_THEME_ID,
  MOBILE_THEME_OPTIONS as SHARED_MOBILE_THEME_OPTIONS,
  type MobileThemeAppearance,
  type MobileThemeId,
} from "@t3tools/shared/mobileTheme";

export * from "@t3tools/shared/mobileTheme";

export const MOBILE_THEME_OPTIONS: typeof SHARED_MOBILE_THEME_OPTIONS =
  SHARED_MOBILE_THEME_OPTIONS.map((option) =>
    option.id === DEFAULT_MOBILE_THEME_ID ? { ...option, label: "Y3 Code" } : option,
  );

export function isMobileStockDark(themeId: MobileThemeId, appearance: MobileThemeAppearance) {
  return themeId === DEFAULT_MOBILE_THEME_ID && appearance === "dark";
}
