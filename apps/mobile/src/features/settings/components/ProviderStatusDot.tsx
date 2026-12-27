import type { ProviderNote } from "@t3tools/client-runtime/providers-matrix";
import { View } from "react-native";

import { ConnectionStatusDot } from "../../connection/ConnectionStatusDot";

const CONNECTION_STATES = {
  success: "connected",
  warning: "reconnecting",
  danger: "error",
  muted: "available",
} as const;

/** How a provider is doing, before the text that says it. */
export const ProviderStatusDot = ({ tone }: { readonly tone: ProviderNote["dot"] }) => (
  // The dot is drawn with room for a halo, which would push it off the edge the text starts at.
  <View className="-ml-1">
    <ConnectionStatusDot state={CONNECTION_STATES[tone]} pulse={false} size={7} />
  </View>
);
