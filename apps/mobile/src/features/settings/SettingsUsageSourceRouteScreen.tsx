import {
  environmentWriteFailure,
  followMatrixRow,
  matrixPage,
  matrixState,
  matrixStateLabel,
  sortMatrixEnvironments,
} from "@t3tools/client-runtime/environment-matrix";
import type { ProvidersEnvironment } from "@t3tools/client-runtime/providers-matrix";
import {
  buildUsageSourceRows,
  removeUsageSource,
  setUsageSourceEnabled,
  usageSourceError,
  usageSourceKindLabel,
  usageSourceLock,
  type UsageSourceRow,
  usageSourceSwitchTargets,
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
import { ScopedSettingSwitch } from "./components/ScopedSettingSwitch";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useProviderAccounts } from "./providers";
import { saveEnvironmentSettings } from "./useSettingsWriter";
import { UsageSourceSheet } from "./UsageSourcesSection";

/** One usage source: its settings, where it is read, and removing it there. */
export function SettingsUsageSourceRouteScreen({
  route,
}: StaticScreenProps<{ readonly sourceKey: string }>) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const showReason = useReasonAlert();
  const { environments, online } = useProviderAccounts();
  const [page, setPage] = useState(() => matrixPage(route.params.sourceKey));
  const { row, page: shown } = followMatrixRow(buildUsageSourceRows(environments), page);
  if (shown !== page) setPage(shown);
  // Held here, so a dropped connection keeps the open sheet and what was typed in it.
  const [editing, setEditing] = useState<UsageSourceRow | null>(null);
  const [removing, setRemoving] = useState(false);
  const cellOn = (environment: ProvidersEnvironment) =>
    row?.cells.find((entry) => entry.environment === environment);
  const editable = (row?.cells ?? []).filter(
    ({ environment, id }) => usageSourceLock(environment, id) === null,
  );
  const remove = () => {
    const last = editable.length === row?.cells.length;
    void Dialog.confirm({
      title: gt`Remove ${{ label: page.name }}?`,
      message: gt`The saved connection and its credentials are removed from ${{ environments: editable.map(({ environment }) => environment.label).join(", ") }}.`,
      confirmText: gt`Remove`,
      destructive: true,
      onConfirm: () => {
        setRemoving(true);
        void removeUsageSource(editable, saveEnvironmentSettings).then((outcome) => {
          setRemoving(false);
          const failure = environmentWriteFailure(outcome, m);
          if (failure !== null) Dialog.alert(failure.title, failure.message);
          else if (last && navigation.isFocused()) navigation.goBack();
        });
      },
    });
  };
  return (
    <SettingsScreen title={page.name || gt`Usage source`}>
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
            <SettingsSection separated>
              <ScopedSettingSwitch
                label={gt`Enabled`}
                targets={usageSourceSwitchTargets(row)}
                write={(environment, on) =>
                  setUsageSourceEnabled(row, environment, on, saveEnvironmentSettings)
                }
              />
              <ListRow
                label={usageSourceKindLabel(row.kind, m)}
                description={row.url}
                oneLine
                onPress={() =>
                  editable.length > 0 ? setEditing(row) : showReason(gt`URL`, row.url)
                }
              />
            </SettingsSection>
            <SettingsSection separated title={gt`Environments`}>
              {sortMatrixEnvironments(row, environments).map((environment) => {
                const cell = cellOn(environment);
                const lock = cell === undefined ? null : usageSourceLock(environment, cell.id);
                const error = cell === undefined ? undefined : usageSourceError(cell);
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
                    note={
                      error !== undefined
                        ? { tone: "danger", text: error }
                        : lock === null
                          ? null
                          : { tone: "muted", text: m(lock) }
                    }
                    oneLine
                    value={
                      error === undefined
                        ? m(matrixStateLabel(matrixState(row, environment)))
                        : undefined
                    }
                    dimmed={!environment.online}
                    onPress={
                      error === undefined ? undefined : () => showReason(environment.label, error)
                    }
                  />
                );
              })}
            </SettingsSection>
            {editable.length === 0 ? null : (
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
      {editing !== null ? (
        <UsageSourceSheet
          environments={environments}
          editing={editing}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </SettingsScreen>
  );
}
