import { MACHINE_SYMBOLS } from "@t3tools/client-runtime/machine-symbols";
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
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Note, SettingsPage } from "./controls.tsx";
import { MatrixListRow } from "./EnvironmentMatrix.tsx";
import { useProviderAccounts } from "./providers.ts";

/** apps/mobile's account page: how it is doing on each environment, and its settings there. */
export function ProviderEnvironmentsScreen() {
  const m = useMessages();
  const { accountKeys } = useRoute().params as SettingsRoutes["ProviderEnvironments"];
  const { environments, online, rows } = useProviderAccounts();
  const [page, setPage] = useState(() => openProviderPage(accountKeys));
  const { row, page: nextPage } = findProviderRow(rows, page);
  if (nextPage !== page) setPage(nextPage);
  // Keeps the title when the account goes away.
  const [name, setName] = useState(row?.name);
  if (row !== undefined && row.name !== name) setName(row.name);
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar itemStyle="standard" title={{ text: name ?? m(msg("Account")) }} />
      <SettingsPage lazy>
        {row === undefined ? (
          <Note key="none">
            {online.length === 0
              ? m(msg("Connect an environment to change its settings."))
              : m(msg("This account is no longer set up on a connected environment."))}
          </Note>
        ) : (
          <AccountEnvironments key="environments" row={row} environments={environments} />
        )}
      </SettingsPage>
    </View>
  );
}

function AccountEnvironments(props: {
  readonly row: ProviderAccountRow;
  readonly environments: ReadonlyArray<ProvidersEnvironment>;
}) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { row, environments } = props;
  const readOnly = providersReadOnlyNote(row.cells.map(({ environment }) => environment));
  return (
    <GroupedSection
      separated
      title={m(msg("Environments"))}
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
              <Icon name={MACHINE_SYMBOLS[environment.machine]} size={22} color={theme.iconMuted} />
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
                    navigation.push("Provider", {
                      environmentId,
                      instanceId: cell.instance.instanceId,
                    })
            }
          />
        );
      })}
    </GroupedSection>
  );
}
