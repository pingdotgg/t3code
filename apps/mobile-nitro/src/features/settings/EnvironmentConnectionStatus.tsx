import { useAtomValue } from "@effect/atom-react";
import { type ConnectionSummary, connectionSummary } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { environmentCatalog, environmentPresentations } from "../../state/environments.ts";
import { useTheme } from "../../ui/theme.ts";
import { connectionDiagnosis, connectionState, signalColor } from "./environmentStatus.ts";

export function useConnectionSummary(environmentId: EnvironmentId) {
  const m = useMessages();
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const state = connectionState(useAtomValue(environmentCatalog.stateAtom(environmentId)));
  const diagnosis = connectionDiagnosis(presentation, state, m);
  const summary = connectionSummary(presentation?.connection, diagnosis?.headline, m);
  return { presentation, diagnosis, state, summary };
}

export function ConnectionSummaryLine({ signal, text }: ConnectionSummary) {
  const theme = useTheme();
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
      <View
        layout={{ width: 6, height: 6 }}
        style={{ background: signalColor(theme, signal), cornerRadius: 3 }}
      />
      <Text fontSize={12} color={theme.muted} numberOfLines={2} layout={{ flexShrink: 1 }}>
        {text}
      </Text>
    </View>
  );
}
