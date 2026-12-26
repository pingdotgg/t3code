import { type ConnectionSummary, connectionSummary } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useConnectionDiagnosis } from "./ConnectionDiagnosisDetails";
import { ConnectionStatusDot } from "./ConnectionStatusDot";

const DOT_STATE = {
  connected: "connected",
  attention: "reconnecting",
  disconnected: "offline",
} as const;

export function useConnectionSummary(environmentId: EnvironmentId) {
  const messages = useMessages();
  const { presentation } = useEnvironmentPresentation(environmentId);
  const { diagnosis, state } = useConnectionDiagnosis(environmentId, presentation);
  const summary = connectionSummary(presentation?.connection, diagnosis?.headline, messages);
  return { presentation, diagnosis, state, summary };
}

export function ConnectionSummaryLine({ signal, text }: ConnectionSummary) {
  return (
    <View className="flex-row items-center gap-1.5">
      <ConnectionStatusDot state={DOT_STATE[signal]} pulse={false} size={6} />
      <Text className="shrink text-xs text-foreground-muted" numberOfLines={2}>
        {text}
      </Text>
    </View>
  );
}
