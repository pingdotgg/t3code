import { usageProviderColors } from "@t3tools/client-runtime/state/usage-providers";
import type { UsageProviderKind } from "@t3tools/contracts/usage";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

export function useProviderColors(): Record<UsageProviderKind, string> {
  return usageProviderColors(useAppearancePreferences().themeAppearance);
}

export function useUsageMixColors() {
  const { themeAppearance: scheme } = useAppearancePreferences();
  const dark = scheme === "dark";
  return {
    input: dark ? "#939393" : "#848484",
    cacheRead: dark ? "#646464" : "#c0c0c0",
    cacheWrite: dark ? "#b5b5b5" : "#6d6d6d",
    output: dark ? "#e6e6e6" : "#3c3c43",
    other: dark ? "#7a7a7a" : "#a3a3a3",
    standard: dark ? "#646464" : "#b8b8b8",
    fast: dark ? "#a3a3a3" : "#797979",
    ultrafast: dark ? "#e6e6e6" : "#3c3c43",
  };
}
