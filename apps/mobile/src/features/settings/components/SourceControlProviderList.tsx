import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  sourceControlClients,
  sourceControlProviderSummary,
} from "@t3tools/client-runtime/source-control-clients";
import {
  hasSourceControlHostSettings,
  type SourceControlEnvironment,
  sourceControlHostMatrixRow,
  sourceControlHostRows,
  sourceControlHostState,
  sourceControlHostStatus,
  sourceControlOfferTargets,
} from "@t3tools/client-runtime/source-control-hosts";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import type { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { useGT, useMessages } from "gt-react-native";

import { EnvironmentMachineSymbol } from "../../../components/EnvironmentMachineSymbol";
import * as Dialog from "../../../components/ui/Dialog";
import { serverEnvironment } from "../../../state/server";
import { useEnvironmentsWithScope } from "../../../state/session";
import { sourceControlEnvironment } from "../../../state/sourceControl";
import { useAtomCommand } from "../../../state/use-atom-command";
import { SourceControlIcon } from "../../projects/SourceControlIcon";
import type { SettingsTarget } from "../settings-environment-filter";
import { EnvironmentMatrix, MatrixListRow } from "./EnvironmentMatrix";
import { ScopedSettingSwitch } from "./ScopedSettingSwitch";
import { SettingsSection } from "./SettingsSection";

function useHostRows(targets: readonly SettingsTarget[]) {
  const environments = targets.map(
    ({ environmentId, label, serverConfig }): SourceControlEnvironment => ({
      environmentId,
      label,
      machine: resolveEnvironmentMachineKind(serverConfig),
      online: true,
      serverConfig,
    }),
  );
  const discoveries = useAtomValue(
    sourceControlEnvironment.discoveries(environments.map(({ environmentId }) => environmentId)),
  );
  return {
    environments,
    rows: sourceControlHostRows(environments, discoveries),
    checking: [...discoveries.values()].some((result) => result.waiting),
  };
}

/** Every forge the selected environments know, once each. Its page has the settings. */
export function SourceControlProviderList(props: {
  readonly environments: readonly SettingsTarget[];
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { environments, rows, checking } = useHostRows(props.environments);
  // Version control, below, says that a scan failed and starts another.
  if (rows.length === 0 && !checking) return null;
  return (
    <EnvironmentMatrix
      title={gt`Source control providers`}
      rows={rows.map((host) => ({ ...sourceControlHostMatrixRow(host), host }))}
      environments={environments}
      renderIcon={(row) => (
        <SourceControlIcon
          icon={sourceControlClients.find(row.host.kind)?.icon ?? null}
          size={22}
          colorClassName="accent-icon"
        />
      )}
      note={(row) => ({ tone: "muted", text: sourceControlHostStatus(row.host, m) })}
      onOpen={(row) => navigation.navigate("SettingsSourceControlHost", { kind: row.host.kind })}
    >
      {rows.length === 0 ? <MatrixListRow title={gt`Checking…`} dimmed /> : null}
    </EnvironmentMatrix>
  );
}

/** Whether the project pickers offer a forge, then how it is doing on each environment. */
export function SourceControlHostSections(props: {
  readonly kind: SourceControlProviderKind;
  readonly environments: readonly SettingsTarget[];
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { kind } = props;
  const { environments, rows } = useHostRows(props.environments);
  const row = rows.find((entry) => entry.kind === kind);
  const opens = hasSourceControlHostSettings(kind);
  return (
    <>
      <SettingsSection>
        <OfferSwitch kind={kind} environments={environments} />
      </SettingsSection>
      {row === undefined || (opens && environments.length < 2) ? null : (
        <SettingsSection title={gt`Environments`} separated>
          {row.cells.map((cell) => {
            const { environment, item } = cell;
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
                note={{ tone: "muted", text: sourceControlHostState(cell, m) }}
                chevron={opens || item !== undefined}
                onPress={
                  opens
                    ? () =>
                        navigation.navigate("SettingsSourceControlProvider", {
                          environmentId: environment.environmentId,
                          kind,
                        })
                    : item === undefined
                      ? undefined
                      : () => Dialog.alert(row.label, sourceControlProviderSummary(item, m))
                }
              />
            );
          })}
        </SettingsSection>
      )}
    </>
  );
}

function OfferSwitch(props: {
  readonly kind: SourceControlProviderKind;
  readonly environments: ReadonlyArray<SourceControlEnvironment>;
}) {
  const gt = useGT();
  const { kind, environments } = props;
  const writable = useEnvironmentsWithScope(environments, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  return (
    <ScopedSettingSwitch
      icon="folder.badge.plus"
      label={gt`Offer for projects`}
      description={gt`When you add or publish one`}
      targets={sourceControlOfferTargets(kind, environments, (id) => writable.has(id))}
      write={({ environmentId }, on) =>
        updateSettings({
          environmentId,
          input: { patch: { offeredSourceControlProviders: { [kind]: on } } },
        })
      }
    />
  );
}
