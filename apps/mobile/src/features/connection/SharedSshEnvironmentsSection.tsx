import { useAtomValue } from "@effect/atom-react";
import { connectionRoutes } from "@t3tools/client-runtime/connection";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessWriteScope,
  type EnvironmentId,
  type SharedSshEnvironmentSummary,
  type SshEnvironmentSummary,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { T, Var, useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { environmentCatalog } from "../../connection/catalog";
import { connectBridgedEnvironment } from "../../connection/onboarding";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { sshEnvironments } from "../../state/sshEnvironments";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "../settings/components/SettingsSection";

export function SharedSshEnvironmentsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}) {
  const gt = useGT();
  const config = useEnvironmentServerConfig(props.environmentId);
  const supported = config?.environment.capabilities.sshBridge === true;
  const canWrite = useEnvironmentScope(props.environmentId, AuthAccessWriteScope);
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);

  const sharedQuery = useEnvironmentQuery(
    supported
      ? sshEnvironments.listShared({ environmentId: props.environmentId, input: {} })
      : null,
  );
  const hostedQuery = useEnvironmentQuery(
    supported && canWrite
      ? sshEnvironments.list({ environmentId: props.environmentId, input: {} })
      : null,
  );

  const connectBridged = useAtomCommand(connectBridgedEnvironment, {
    label: "connect bridged ssh",
    reportFailure: false,
    reportDefect: false,
  });
  const setBridgeEnabled = useAtomCommand(sshEnvironments.setBridgeEnabled, "toggle ssh sharing");

  const [connectingBridgeId, setConnectingBridgeId] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [manualBridgeId, setManualBridgeId] = useState<string | null>(null);
  const [manualCode, setManualCode] = useState("");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  if (!supported) return null;

  const savedEntries = [...catalog.entries.values()];
  const sharedItems = (sharedQuery.data?.environments ?? []).filter((item) => {
    const alreadySavedViaHost = savedEntries.some((entry) =>
      connectionRoutes(entry).some(
        (route) =>
          Option.isSome(route.profile) &&
          route.profile.value._tag === "BridgedConnectionProfile" &&
          route.profile.value.viaEnvironmentId === props.environmentId &&
          route.profile.value.bridgeId === item.bridgeId,
      ),
    );
    return !alreadySavedViaHost;
  });
  const hostedItems = hostedQuery.data?.environments ?? [];

  if (sharedItems.length === 0 && hostedItems.length === 0) return null;

  const handleConnect = async (item: SharedSshEnvironmentSummary, pairingCode?: string) => {
    setErrorMessage(null);
    setConnectingBridgeId(item.bridgeId);
    const result = await connectBridged({
      viaEnvironmentId: props.environmentId,
      viaLabel: props.environmentLabel,
      bridgeId: item.bridgeId,
      ...(item.environmentId !== null ? { expectedEnvironmentId: item.environmentId } : {}),
      label: item.label,
      ...(pairingCode !== undefined ? { pairingCode } : {}),
    });
    setConnectingBridgeId(null);
    if (result._tag === "Success") {
      setManualBridgeId(null);
      setManualCode("");
    } else if (!isAtomCommandInterrupted(result)) {
      setErrorMessage(String(squashAtomCommandFailure(result)));
    }
  };

  const handleToggleShare = async (item: SshEnvironmentSummary, enabled: boolean) => {
    setErrorMessage(null);
    setTogglingId(item.id);
    const result = await setBridgeEnabled({
      environmentId: props.environmentId,
      input: { id: item.id, bridgeEnabled: enabled },
    });
    setTogglingId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setErrorMessage(String(squashAtomCommandFailure(result)));
    }
  };

  return (
    <View className="mt-5 gap-4">
      {errorMessage ? (
        <Text className="px-1 text-xs text-danger-foreground">{errorMessage}</Text>
      ) : null}

      {sharedItems.length > 0 ? (
        <SettingsSection title={gt`Available via ${{ host: props.environmentLabel }}`}>
          {sharedItems.map((item) => {
            const busy = connectingBridgeId === item.bridgeId;
            const showingManual = manualBridgeId === item.bridgeId;
            return (
              <View key={item.bridgeId} className="gap-2.5 p-4">
                <View className="flex-row items-center justify-between gap-3">
                  <View className="min-w-0 flex-1 gap-0.5">
                    <Text className="text-base font-t3-bold text-foreground">{item.label}</Text>
                    <Text className="text-xs text-foreground-muted">
                      <T>
                        Via <Var>{props.environmentLabel}</Var> (SSH)
                      </T>
                    </Text>
                  </View>
                  {canWrite ? (
                    <Button
                      size="compact"
                      tone="primary"
                      loading={busy}
                      label={busy ? gt`Connecting…` : gt`Connect`}
                      onPress={() => void handleConnect(item)}
                    />
                  ) : (
                    <Button
                      size="compact"
                      tone="secondary"
                      disabled={busy}
                      label={gt`Pair`}
                      onPress={() => {
                        setManualBridgeId(showingManual ? null : item.bridgeId);
                        setManualCode("");
                      }}
                    />
                  )}
                </View>
                {showingManual ? (
                  <View className="gap-2 pt-1">
                    <TextInput
                      value={manualCode}
                      onChangeText={setManualCode}
                      placeholder={gt`Paste pairing code from remote machine`}
                      autoCapitalize="none"
                      autoCorrect={false}
                      className="rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground"
                    />
                    <Button
                      size="compact"
                      tone="primary"
                      loading={busy}
                      disabled={manualCode.trim().length === 0}
                      label={busy ? gt`Connecting…` : gt`Connect with code`}
                      onPress={() => void handleConnect(item, manualCode.trim())}
                    />
                  </View>
                ) : null}
              </View>
            );
          })}
        </SettingsSection>
      ) : null}

      {canWrite && hostedItems.length > 0 ? (
        <SettingsSection title={gt`Hosted SSH on ${{ host: props.environmentLabel }}`}>
          {hostedItems.map((item) => (
            <View key={item.id} className="flex-row items-center justify-between gap-3 p-4">
              <View className="min-w-0 flex-1 gap-0.5">
                <Text className="text-base font-t3-bold text-foreground">{item.label}</Text>
                <Text className="text-xs text-foreground-muted">
                  <T>Allow access via this machine</T>
                </Text>
              </View>
              <ThemedSwitch
                accessibilityLabel={gt`Allow access via this machine`}
                value={item.bridgeEnabled}
                disabled={togglingId === item.id}
                onValueChange={(value) => void handleToggleShare(item, value)}
              />
            </View>
          ))}
        </SettingsSection>
      ) : null}
    </View>
  );
}
