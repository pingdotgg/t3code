import { Platform } from "react-native";

/** iPhone uses Halo's tab bar; iPad and Android keep upstream's workspace tabs. */
export const HALO_PHONE_TABS = Platform.OS === "ios" && !Platform.isPad;

/** Saved tab hiding applies to upstream's customizable tabs, which Halo's iPhone bar replaces. */
export function haloHiddenNavigationTabsPreference(saved: readonly unknown[] | undefined) {
  return HALO_PHONE_TABS ? undefined : saved;
}
