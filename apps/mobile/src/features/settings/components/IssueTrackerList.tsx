import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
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
import type { SourceControlEnvironment } from "@t3tools/client-runtime/source-control-hosts";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { IssueTrackerConnection } from "@t3tools/contracts/issue";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { useGT, useMessages } from "gt-react-native";

import { EnvironmentMachineSymbol } from "../../../components/EnvironmentMachineSymbol";
import * as Dialog from "../../../components/ui/Dialog";
import { appAtomRegistry } from "../../../state/atom-registry";
import { issueTrackerEnvironment } from "../../../state/issueTrackers";
import { useEnvironmentsWithScope } from "../../../state/session";
import type { SettingsTarget } from "../settings-environment-filter";
import { EnvironmentMatrix, MatrixListRow } from "./EnvironmentMatrix";
import { IssueTrackerCredentialForm, IssueTrackerMark } from "./IssueTrackerSection";
import { SettingsSection } from "./SettingsSection";

const recheck = (environmentIds: ReadonlyArray<EnvironmentId>) => {
  for (const environmentId of environmentIds) {
    appAtomRegistry.refresh(issueTrackerEnvironment.connections({ environmentId, input: {} }));
  }
};

function useTrackerRows(targets: readonly SettingsTarget[]) {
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
  const gt = useGT();
  return (failures: ReadonlyArray<CheckFailure>) =>
    Dialog.alert(
      gt`Couldn't check`,
      failures
        .map(({ label, reason }) => (failures.length === 1 ? reason : `${label}: ${reason}`))
        .join("\n"),
      [
        { text: gt`Close`, style: "cancel" },
        {
          text: gt`Try again`,
          onPress: () => recheck(failures.map(({ environmentId }) => environmentId)),
        },
      ],
    );
}

/** Every tracker the selected environments know, once each. Its page has the settings. */
export function IssueTrackerList(props: { readonly environments: readonly SettingsTarget[] }) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { environments, rows, checking, failures } = useTrackerRows(props.environments);
  const showFailures = useShowFailures();
  if (rows.length === 0 && !checking && failures.length === 0) return null;
  return (
    <EnvironmentMatrix
      title={gt`Issue trackers`}
      rows={rows.map((host) => ({ ...issueTrackerMatrixRow(host), host }))}
      environments={environments}
      renderIcon={(row) => <IssueTrackerMark tracker={row.host.tracker} />}
      note={(row) => ({ tone: "muted", text: issueTrackerStatus(row.host, m) })}
      onOpen={({ host }) =>
        navigation.navigate("SettingsIssueTrackerOverview", {
          tracker: host.tracker,
          name: host.label,
        })
      }
    >
      {rows.length > 0 ? null : checking ? (
        <MatrixListRow title={gt`Checking…`} dimmed />
      ) : (
        <MatrixListRow
          title={gt`Couldn't check`}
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
  readonly environments: readonly SettingsTarget[];
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { environments, rows, checking, failures } = useTrackerRows(props.environments);
  const showFailures = useShowFailures();
  const writable = useEnvironmentsWithScope(environments, AuthSettingsWriteScope);
  const row = rows.find((entry) => entry.tracker === props.tracker);
  if (row === undefined) {
    return (
      <SettingsSection>
        {checking || failures.length === 0 ? (
          <MatrixListRow title={checking ? gt`Checking…` : gt`Not available`} dimmed />
        ) : (
          <MatrixListRow
            title={gt`Couldn't check`}
            chevron
            onPress={() => showFailures(failures)}
          />
        )}
      </SettingsSection>
    );
  }
  const connect = issueTrackerConnectTargets(row, (id) => writable.has(id));
  const open = ({ environment, connection }: IssueTrackerCell) => {
    const { environmentId } = environment;
    if (connection !== undefined) {
      return () =>
        navigation.navigate("SettingsIssueTracker", { environmentId, tracker: row.tracker });
    }
    const failure = failures.find((entry) => entry.environmentId === environmentId);
    return failure && (() => showFailures([failure]));
  };
  return (
    <>
      <SettingsSection title={gt`Environments`} separated>
        {row.cells.map((cell) => {
          const { environment } = cell;
          const onPress = open(cell);
          return (
            <MatrixListRow
              key={environment.environmentId}
              oneLine
              leading={
                <EnvironmentMachineSymbol
                  kind={environment.machine}
                  size={22}
                  tintColorClassName="accent-icon-muted"
                />
              }
              title={environment.label}
              note={{ tone: "muted", text: issueTrackerState(cell, m) }}
              chevron={onPress !== undefined}
              onPress={onPress}
            />
          );
        })}
      </SettingsSection>
      {connect ? (
        <SettingsSection
          title={
            connect.connection.credential.types
              ? gt`Connection`
              : connect.connection.credential.label
          }
          footer={gt`Connects it on ${{ environments: connect.environments.map(({ label }) => label).join(", ") }}`}
        >
          <IssueTrackerCredentialForm
            environments={connect.environments}
            tracker={connect.connection}
            disabled={false}
          />
        </SettingsSection>
      ) : null}
    </>
  );
}

/** The accounts added beside a tracker's first one, each with its own page. */
export function IssueTrackerAccounts(props: {
  readonly environmentId: EnvironmentId;
  readonly accounts: ReadonlyArray<IssueTrackerConnection>;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  if (props.accounts.length === 0) return null;
  return (
    <SettingsSection title={gt`Other accounts`} separated>
      {props.accounts.map((account) => (
        <MatrixListRow
          key={account.accountId}
          oneLine
          title={account.workspace ?? account.displayName}
          note={{ tone: "muted", text: issueTrackerAccountState(account, m) }}
          chevron
          onPress={() =>
            navigation.dispatch(
              StackActions.push("SettingsIssueTracker", {
                environmentId: props.environmentId,
                tracker: account.tracker,
                accountId: account.accountId,
              }),
            )
          }
        />
      ))}
    </SettingsSection>
  );
}
