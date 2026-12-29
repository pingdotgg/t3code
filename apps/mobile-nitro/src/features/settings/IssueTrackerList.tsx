import { useAtomValue } from "@effect/atom-react";
import {
  type IssueTrackerCell,
  issueTrackerAccountState,
  issueTrackerCheckFailure,
  issueTrackerConnectTargets,
  issueTrackerEnvironmentIds,
  issueTrackerMatrixRow,
  issueTrackerRows,
  issueTrackerState,
  issueTrackerStatus,
} from "@t3tools/client-runtime/issue-tracker-hosts";
import { MACHINE_SYMBOLS } from "@t3tools/client-runtime/machine-symbols";
import type { SourceControlEnvironment } from "@t3tools/client-runtime/source-control-hosts";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { IssueTrackerConnection } from "@t3tools/contracts/issue";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentsWithScope } from "../../state/server.ts";
import { issueTrackerEnvironment } from "../../state/sourceControl.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { SETTINGS_SECTION_GAP } from "./controls.tsx";
import { EnvironmentMatrix, MatrixListRow } from "./EnvironmentMatrix.tsx";
import type { SettingsTarget } from "./EnvironmentPicker.tsx";
import { IssueTrackerCredentialForm, Mark } from "./SourceControlScreens.tsx";

type Navigation = StackNavigationProp<SettingsRoutes>;

const recheck = (environmentIds: ReadonlyArray<EnvironmentId>) => {
  for (const environmentId of environmentIds) {
    appAtomRegistry.refresh(issueTrackerEnvironment.connections({ environmentId, input: {} }));
  }
};

function useTrackerRows(targets: ReadonlyArray<SettingsTarget>) {
  const m = useMessages();
  const environments = targets.map(
    ({ environmentId, label, serverConfig }): SourceControlEnvironment => ({
      environmentId,
      label,
      machine: resolveEnvironmentMachineKind(serverConfig),
      online: true,
      serverConfig,
    }),
  );
  const lists = useAtomValue(
    issueTrackerEnvironment.connectionLists(issueTrackerEnvironmentIds(environments)),
  );
  return {
    environments,
    rows: issueTrackerRows(environments, lists),
    checking: [...lists.values()].some((result) => result.waiting),
    failures: environments.flatMap(({ environmentId, label }) => {
      const reason = issueTrackerCheckFailure(lists.get(environmentId), m);
      return reason === null ? [] : [{ environmentId, label, reason }];
    }),
  };
}

type CheckFailure = ReturnType<typeof useTrackerRows>["failures"][number];

function useShowFailures() {
  const m = useMessages();
  return async (failures: ReadonlyArray<CheckFailure>) => {
    const pressed = await showAlert(
      m(msg("Couldn't check")),
      failures
        .map(({ label, reason }) => (failures.length === 1 ? reason : `${label}: ${reason}`))
        .join("\n"),
      [{ title: m(msg("Close")), style: "cancel" }, { title: m(msg("Try again")) }],
    );
    if (pressed === 1) recheck(failures.map(({ environmentId }) => environmentId));
  };
}

/** Every tracker the selected environments know, once each. Its page has the settings. */
export function IssueTrackerList(props: { readonly environments: ReadonlyArray<SettingsTarget> }) {
  const m = useMessages();
  const navigation = useNavigation<Navigation>();
  const { environments, rows, checking, failures } = useTrackerRows(props.environments);
  const showFailures = useShowFailures();
  if (rows.length === 0 && !checking && failures.length === 0) return null;
  return (
    <EnvironmentMatrix
      title={m(msg("Issue trackers"))}
      rows={rows.map((host) => ({ ...issueTrackerMatrixRow(host), host }))}
      environments={environments}
      renderIcon={(row) => (
        <Mark mark={`tracker-${row.host.tracker}`} fallback="circle.dashed" size={22} />
      )}
      note={(row) => ({ tone: "muted", text: issueTrackerStatus(row.host, m) })}
      onOpen={({ host }) =>
        navigation.push("IssueTrackerOverview", { tracker: host.tracker, name: host.label })
      }
    >
      {rows.length > 0 ? null : checking ? (
        <MatrixListRow title={m(msg("Checking…"))} dimmed />
      ) : (
        <MatrixListRow
          title={m(msg("Couldn't check"))}
          chevron
          onPress={() => void showFailures(failures)}
        />
      )}
    </EnvironmentMatrix>
  );
}

/** How a tracker is doing on each environment, and one credential for those without one. */
export function IssueTrackerOverview(props: {
  readonly tracker: string;
  readonly environments: ReadonlyArray<SettingsTarget>;
}) {
  const m = useMessages();
  const navigation = useNavigation<Navigation>();
  const { rows, checking, failures } = useTrackerRows(props.environments);
  const showFailures = useShowFailures();
  const theme = useTheme();
  const writable = useEnvironmentsWithScope(props.environments, AuthSettingsWriteScope);
  const row = rows.find((entry) => entry.tracker === props.tracker);
  if (row === undefined) {
    return (
      <GroupedSection>
        {checking || failures.length === 0 ? (
          <MatrixListRow title={checking ? m(msg("Checking…")) : m(msg("Not available"))} dimmed />
        ) : (
          <MatrixListRow
            title={m(msg("Couldn't check"))}
            chevron
            onPress={() => void showFailures(failures)}
          />
        )}
      </GroupedSection>
    );
  }
  const connect = issueTrackerConnectTargets(row, (id) => writable.has(id));
  const open = ({ environment, connection }: IssueTrackerCell) => {
    const { environmentId } = environment;
    if (connection !== undefined) {
      return () => navigation.push("IssueTracker", { environmentId, tracker: row.tracker });
    }
    const failure = failures.find((entry) => entry.environmentId === environmentId);
    return failure && (() => void showFailures([failure]));
  };
  return (
    <View layout={{ gap: SETTINGS_SECTION_GAP }}>
      <GroupedSection title={m(msg("Environments"))} separated>
        {row.cells.map((cell) => {
          const { environment } = cell;
          const onPress = open(cell);
          return (
            <MatrixListRow
              key={environment.environmentId}
              oneLine
              leading={
                <Icon
                  name={MACHINE_SYMBOLS[environment.machine]}
                  size={22}
                  color={theme.iconMuted}
                />
              }
              title={environment.label}
              note={{ tone: "muted", text: issueTrackerState(cell, m) }}
              chevron={onPress !== undefined}
              onPress={onPress}
            />
          );
        })}
      </GroupedSection>
      {connect ? (
        <IssueTrackerCredentialForm
          title={connect.connection.credential.label}
          footer={m(
            msg`Connects it on ${{ environments: connect.environments.map(({ label }) => label).join(", ") }}`,
          )}
          environments={connect.environments}
          tracker={connect.connection}
          disabled={false}
        />
      ) : null}
    </View>
  );
}

/** The accounts added beside a tracker's first one, each with its own page. */
export function IssueTrackerAccounts(props: {
  readonly environmentId: EnvironmentId;
  readonly accounts: ReadonlyArray<IssueTrackerConnection>;
}) {
  const m = useMessages();
  const navigation = useNavigation<Navigation>();
  if (props.accounts.length === 0) return null;
  return (
    <GroupedSection title={m(msg("Other accounts"))} separated>
      {props.accounts.map((account) => (
        <MatrixListRow
          key={account.accountId}
          oneLine
          title={account.workspace ?? account.displayName}
          note={{ tone: "muted", text: issueTrackerAccountState(account, m) }}
          chevron
          onPress={() =>
            navigation.push("IssueTracker", {
              environmentId: props.environmentId,
              tracker: account.tracker,
              ...(account.accountId === undefined ? {} : { accountId: account.accountId }),
            })
          }
        />
      ))}
    </GroupedSection>
  );
}
