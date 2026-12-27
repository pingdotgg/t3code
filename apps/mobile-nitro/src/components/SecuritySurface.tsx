// Inspired by stablyai/orca (https://github.com/stablyai/orca), MIT License.
import { securityColors } from "@t3tools/client-runtime/security-surface";
import type { ReactNode } from "react";
import { View } from "nitro-ui-renderer";
import { useTheme } from "../ui/theme.ts";

export function useSecurityColors() {
  return securityColors[useTheme().appearance];
}

export function SecuritySurface({ children }: { readonly children: ReactNode }) {
  const colors = useSecurityColors();
  return (
    <View
      layout={{ gap: 12, padding: 16, borderWidth: 1 }}
      style={{
        background: colors.card,
        borderColor: colors.border,
        cornerRadius: 24,
        cornerCurve: "continuous",
      }}
    >
      {children}
    </View>
  );
}
