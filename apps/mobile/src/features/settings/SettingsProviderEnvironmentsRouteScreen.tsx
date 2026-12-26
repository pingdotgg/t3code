import { sortMatrixEnvironments } from "@t3tools/client-runtime/environment-matrix";
import { installedProviderVersion } from "@t3tools/client-runtime/provider-status";
import {
  findProviderRow,
  openProviderPage,
  type ProviderAccountRow,
  providerCellNote,
  providerEnvironmentState,
  type ProvidersEnvironment,
  providersReadOnlyNote,
} from "@t3tools/client-runtime/providers-matrix";
import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { MatrixListRow } from "./components/EnvironmentMatrix";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useProviderAccounts } from "./providers";
import { pushSettingsPage } from "./settings-navigation";

/** One provider account on several environments: how it is doing on each, and its settings there. */
export function SettingsProviderEnvironmentsRouteScreen({
  route,
}: StaticScreenProps<{ readonly accountKeys: ReadonlyArray<string> }>) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { environments, online, rows } = useProviderAccounts();
  const [page, setPage] = useState(() => openProviderPage(route.params.accountKeys));
  const { row, page: nextPage } = findProviderRow(rows, page);
  if (nextPage !== page) setPage(nextPage);
  // Keeps the title when the account goes away.
  const [name, setName] = useState(row?.name);
  if (row !== undefined && row.name !== name) setName(row.name);
  return (
    <SettingsScreen title={name ?? gt`Account`}>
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
              : gt`This account is no longer set up on a connected environment.`}
          </Text>
        ) : (
          <AccountEnvironments row={row} environments={environments} />
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function AccountEnvironments(props: {
  readonly row: ProviderAccountRow;
  readonly environments: ReadonlyArray<ProvidersEnvironment>;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { row, environments } = props;
  const readOnly = providersReadOnlyNote(row.cells.map(({ environment }) => environment));
  return (
    <SettingsSection
      separated
      title={gt`Environments`}
      {...(readOnly === undefined ? {} : { footer: m(readOnly) })}
    >
      {sortMatrixEnvironments(row, environments).map((environment) => {
        const { environmentId } = environment;
        const cell = row.cells.find((entry) => entry.environment.environmentId === environmentId);
        const state = providerEnvironmentState(row, environment);
        const value = state === null ? installedProviderVersion(cell?.provider) : m(state);
        return (
          <MatrixListRow
            key={environmentId}
            leading={
              <EnvironmentMachineSymbol
                kind={environment.machine}
                size={22}
                tintColorClassName="accent-icon-muted"
              />
            }
            title={environment.label}
            note={cell === undefined ? null : providerCellNote(cell, m)}
            {...(value == null ? {} : { value })}
            dimmed={!environment.online}
            chevron={cell !== undefined}
            onPress={
              cell === undefined
                ? undefined
                : () =>
                    pushSettingsPage(navigation, "SettingsProvider", {
                      environmentId,
                      instanceId: cell.instance.instanceId,
                    })
            }
          />
        );
      })}
    </SettingsSection>
  );
}
