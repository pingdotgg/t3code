// Inspired by stablyai/orca (https://github.com/stablyai/orca), MIT License.
import { securityColors } from "@t3tools/client-runtime/security-surface";
import type { ReactNode } from "react";
import { View } from "react-native";
import { useAppearancePreferences } from "../../features/settings/appearance/AppearancePreferencesProvider";

export function useSecurityColors() {
  return securityColors[useAppearancePreferences().themeAppearance];
}

export function SecuritySurface({ children }: { readonly children: ReactNode }) {
  const colors = useSecurityColors();
  return (
    <View
      className="gap-[12px] rounded-[24px] border-continuous p-[16px]"
      style={{ backgroundColor: colors.card, borderColor: colors.border, borderWidth: 1 }}
    >
      {children}
    </View>
  );
}
