import { sortMatrixEnvironments } from "@t3tools/client-runtime/environment-matrix";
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
import { MACHINE_SYMBOLS } from "./EnvironmentRows.tsx";
import { useProviderAccounts } from "./providers.ts";

/** apps/mobile's account page: how it is doing on each environment, and its settings there. */
export function ProviderEnvironmentsScreen() {
  const m = useMessages();
  const { accountKey } = useRoute().params as SettingsRoutes["ProviderEnvironments"];
  const { environments, online, rows } = useProviderAccounts();
  const [page, setPage] = useState(() => openProviderPage(accountKey));
  const found = findProviderRow(rows, page);
  if (found !== null && found.page !== page) setPage(found.page);
  // Keeps the title when the account goes away.
  const [name, setName] = useState(found?.row.name);
  if (found !== null && found.row.name !== name) setName(found.row.name);
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar itemStyle="standard" title={{ text: name ?? m(msg("Account")) }} />
      <SettingsPage lazy>
        {found === null ? (
          <Note key="none">
            {online.length === 0
              ? m(msg("Use the filter above to select a connected environment."))
              : m(msg("This account is no longer set up on a connected environment."))}
          </Note>
        ) : (
          <AccountEnvironments key="environments" row={found.row} environments={environments} />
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
        return (
          <MatrixListRow
            key={environmentId}
            leading={
              <Icon name={MACHINE_SYMBOLS[environment.machine]} size={22} color={theme.iconMuted} />
            }
            title={environment.label}
            note={cell === undefined ? null : providerCellNote(cell, m)}
            {...(state === null ? {} : { value: m(state) })}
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
