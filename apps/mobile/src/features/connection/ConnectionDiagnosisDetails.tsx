import { T, useGT, useMessages } from "gt-react-native";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { useNavigation, useRoute } from "@react-navigation/native";
import {
  AVAILABLE_CONNECTION_STATE,
  type ConnectionDiagnosis,
  connectionDiagnosisText,
  connectionRoutes,
  hasRelayRoute,
  presentConnectionDiagnosis,
  type EnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import Constants from "expo-constants";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { use } from "react";
import { View } from "react-native";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { environmentCatalog } from "../../connection/catalog";
import { cn } from "../../lib/cn";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { InspectorSheetContext } from "../layout/workspace-inspector-sheet";
import { isSettingsRoute } from "../settings/settings-navigation";
import { linkedEnvironmentPrefillAtom } from "./linkedEnvironmentPrefill";

const HOP_MARK = { ok: "✓", failed: "✕", unchecked: "–" } as const;

const NO_ENVIRONMENT_ATOM = Atom.make(AsyncResult.initial());

/** Same model as the web Settings row; null while connected, off, or not failed. */
export function useConnectionDiagnosis(
  environmentId: EnvironmentId | null,
  presentation: EnvironmentPresentation | null,
) {
  const messages = useMessages();
  const state = AsyncResult.getOrElse(
    useAtomValue(
      environmentId === null ? NO_ENVIRONMENT_ATOM : environmentCatalog.stateAtom(environmentId),
    ),
    () => AVAILABLE_CONNECTION_STATE,
  );
  if (presentation === null || !presentation.entry.enabled) return { diagnosis: null, state };
  const phase = presentation.connection.phase;
  if (phase === "connected" || phase === "unsupported") return { diagnosis: null, state };
  const relayOnly =
    connectionRoutes(presentation.entry).length === 1 && hasRelayRoute(presentation.entry);
  const diagnosis = presentConnectionDiagnosis(
    {
      entry: presentation.entry,
      hostLabel: presentation.entry.target.label,
      state,
      via: relayOnly ? "relay" : "direct",
      clientVersion: Constants.expoConfig?.version,
      serverVersion: presentation.serverConfig?.environment.serverVersion,
    },
    messages,
  );
  return { diagnosis, state };
}

/** Opens the pairing form bound to this environment; null where a new code fixes nothing. */
export function usePairAgain(diagnosis: ConnectionDiagnosis | null): (() => void) | null {
  const navigation = useNavigation();
  const inSettings = isSettingsRoute(useRoute().name);
  const setPrefill = useAtomSet(linkedEnvironmentPrefillAtom);
  const closeInspectorSheet = use(InspectorSheetContext);
  const target = diagnosis?.pairAgain;
  if (!target) return null;
  return () => {
    setPrefill(target);
    const open = () =>
      navigation.navigate(inSettings ? "SettingsEnvironmentNew" : "ConnectionsNew", {
        linked: target.environmentId,
      });
    if (closeInspectorSheet) closeInspectorSheet(open);
    else open();
  };
}

export function ConnectionDiagnosisDetails(props: {
  readonly hostLabel: string;
  readonly diagnosis: ConnectionDiagnosis;
}) {
  const gt = useGT();
  const { diagnosis } = props;
  const pairAgain = usePairAgain(diagnosis);
  const { moreInfoUrl } = diagnosis;
  return (
    <View className="gap-3">
      <View className="gap-0.5">
        {diagnosis.hops.map((hop) => (
          <Text
            key={hop.hop}
            className={cn(
              "text-sm",
              hop.result === "failed" ? "text-danger-foreground" : "text-foreground-muted",
            )}
          >
            {hop.result === "failed"
              ? gt`${{ mark: HOP_MARK[hop.result] }}  ${{ hop: hop.label }} · Failed`
              : hop.result === "unchecked"
                ? gt`${{ mark: HOP_MARK[hop.result] }}  ${{ hop: hop.label }} · Not checked`
                : `${HOP_MARK[hop.result]}  ${hop.label}`}
          </Text>
        ))}
      </View>
      <View className="gap-0.5">
        <Text className="text-sm font-t3-bold text-foreground">
          <T>What to try</T>
        </Text>
        {diagnosis.steps.map((step, index) => (
          <Text key={step} className="text-sm text-foreground-muted">
            {`${index + 1}. ${step}`}
          </Text>
        ))}
      </View>
      <Text selectable className="font-mono text-xs text-foreground-muted">
        {diagnosis.facts.map(([label, value]) => `${label}: ${value}`).join("\n")}
      </Text>
      {pairAgain ? (
        <Button label={gt`Pair again`} icon="link" tone="primary" onPress={pairAgain} />
      ) : null}
      <Button
        label={gt`Copy diagnostics`}
        icon="doc.on.doc"
        onPress={() => {
          copyTextWithHaptic(connectionDiagnosisText(props.hostLabel, diagnosis), {
            target: "connection-diagnostics",
          });
        }}
      />
      {moreInfoUrl ? (
        <Button
          label={gt`More info`}
          icon="safari"
          tone="secondary"
          onPress={() => void tryOpenExternalUrl(moreInfoUrl)}
        />
      ) : null}
    </View>
  );
}
