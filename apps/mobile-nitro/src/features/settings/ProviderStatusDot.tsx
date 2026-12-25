import type { ProviderNote } from "@t3tools/client-runtime/providers-matrix";
import { View } from "nitro-ui-renderer";

import { useTheme } from "../../ui/theme.ts";

/** How a provider is doing, before the text that says it. */
export function ProviderStatusDot({ tone }: { readonly tone: ProviderNote["dot"] }) {
  const theme = useTheme();
  const background = {
    success: theme.online,
    warning: theme.warningForeground,
    danger: theme.danger,
    muted: theme.iconMuted,
  }[tone];
  return (
    <View
      layout={{ width: 7, height: 7, flexShrink: 0 }}
      style={{ background, cornerRadius: 3.5 }}
    />
  );
}
