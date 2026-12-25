import {
  environmentWriteFailure,
  matrixState,
  matrixStateLabel,
  sortMatrixEnvironments,
} from "@t3tools/client-runtime/environment-matrix";
import type { ProvidersEnvironment } from "@t3tools/client-runtime/providers-matrix";
import {
  buildUsageSourceRows,
  removeUsageSource,
  usageSourceKindLabel,
  usageSourceLock,
} from "@t3tools/client-runtime/usage-sources";
import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { MatrixListRow } from "./components/EnvironmentMatrix";
import { useReasonAlert } from "./components/ProblemRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useProviderAccounts } from "./providers";
import { updateUsageSources } from "./usageSources";

/** One usage source: what it is, where it is read, and removing it there. */
export function SettingsUsageSourceRouteScreen({
  route,
}: StaticScreenProps<{ readonly sourceKey: string }>) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const showReason = useReasonAlert();
  const { environments, online } = useProviderAccounts();
  const row = buildUsageSourceRows(environments).find(({ key }) => key === route.params.sourceKey);
  // Keeps the title while the page slides away after Remove.
  const [name, setName] = useState(row?.name);
  if (row !== undefined && row.name !== name) setName(row.name);
  const [removing, setRemoving] = useState(false);
  const lockOf = (environment: ProvidersEnvironment) => {
    const cell = row?.cells.find((entry) => entry.environment === environment);
    return cell === undefined ? null : usageSourceLock(environment, cell.id);
  };
  const removable = (row?.cells ?? []).filter(
    ({ environment, id }) => usageSourceLock(environment, id) === null,
  );
  const remove = () => {
    const last = removable.length === row?.cells.length;
    void Dialog.confirm({
      title: gt`Remove ${{ label: name ?? "" }}?`,
      message: gt`The saved connection and its credentials are removed from ${{ environments: removable.map(({ environment }) => environment.label).join(", ") }}.`,
      confirmText: gt`Remove`,
      destructive: true,
      onConfirm: () => {
        setRemoving(true);
        void removeUsageSource(removable, updateUsageSources).then((outcome) => {
          setRemoving(false);
          const failure = environmentWriteFailure(outcome, m);
          if (failure !== null) Dialog.alert(failure.title, failure.message);
          else if (last && navigation.isFocused()) navigation.goBack();
        });
      },
    });
  };
  return (
    <SettingsScreen title={name ?? gt`Usage source`}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {row === undefined ? (
          <Text className="px-2 text-base text-foreground-muted">
            {online.length === 0
              ? gt`Connect an environment to change its settings.`
              : gt`This usage source no longer exists.`}
          </Text>
        ) : (
          <>
            <SettingsSection>
              <ListRow
                label={usageSourceKindLabel(row.kind, m)}
                description={row.url}
                oneLine
                onPress={() => showReason(gt`URL`, row.url)}
              />
            </SettingsSection>
            <SettingsSection separated title={gt`Environments`}>
              {sortMatrixEnvironments(row, environments).map((environment) => {
                const lock = lockOf(environment);
                return (
                  <MatrixListRow
                    key={environment.environmentId}
                    leading={
                      <EnvironmentMachineSymbol
                        kind={environment.machine}
                        size={22}
                        tintColorClassName="accent-icon-muted"
                      />
                    }
                    title={environment.label}
                    note={lock === null ? null : { tone: "muted", text: m(lock) }}
                    oneLine
                    value={m(matrixStateLabel(matrixState(row, environment)))}
                    dimmed={!environment.online}
                  />
                );
              })}
            </SettingsSection>
            {removable.length === 0 ? null : (
              <SettingsSection>
                <ListActionRow
                  icon="trash"
                  tone="danger"
                  label={gt`Remove usage source`}
                  loading={removing}
                  onPress={remove}
                />
              </SettingsSection>
            )}
          </>
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}
