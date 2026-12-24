import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  environmentWriteFailure,
  writeToEnvironments,
} from "@t3tools/client-runtime/environment-matrix";
import { scopedSwitch } from "@t3tools/client-runtime/scoped-switch";
import {
  sourceControlClients,
  sourceControlProviderSummary,
} from "@t3tools/client-runtime/source-control-clients";
import {
  hasSourceControlHostSettings,
  type SourceControlEnvironment,
  sourceControlHostRows,
  sourceControlHostState,
  sourceControlHostStatus,
  sourceControlOfferTargets,
} from "@t3tools/client-runtime/source-control-hosts";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import type { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import { EnvironmentMachineSymbol } from "../../../components/EnvironmentMachineSymbol";
import * as Dialog from "../../../components/ui/Dialog";
import { ScopedSwitchRow } from "../../../components/ui/ScopedSwitchRow";
import { useEnvironmentsWithScope } from "../../../state/session";
import { sourceControlEnvironment } from "../../../state/sourceControl";
import { SourceControlIcon } from "../../projects/SourceControlIcon";
import type { SettingsTarget } from "../settings-environment-filter";
import { MatrixListRow } from "./EnvironmentMatrix";
import { SettingsSection } from "./SettingsSection";
import { saveEnvironmentSettings } from "../useSettingsWriter";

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
  const { rows, checking } = useHostRows(props.environments);
  // Version control, below, says that a scan failed and starts another.
  if (rows.length === 0 && !checking) return null;
  return (
    <SettingsSection title={gt`Source control providers`} separated>
      {rows.length === 0 ? <MatrixListRow title={gt`Checking…`} dimmed /> : null}
      {rows.map((row) => (
        <MatrixListRow
          key={row.kind}
          oneLine
          leading={
            <SourceControlIcon
              icon={sourceControlClients.find(row.kind)?.icon ?? null}
              size={22}
              colorClassName="accent-icon"
            />
          }
          title={row.label}
          note={{ tone: "muted", text: sourceControlHostStatus(row, m) }}
          chevron
          onPress={() => navigation.navigate("SettingsSourceControlHost", { kind: row.kind })}
        />
      ))}
    </SettingsSection>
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
  const m = useMessages();
  const { kind, environments } = props;
  const writable = useEnvironmentsWithScope(environments, AuthSettingsWriteScope);
  const [pending, setPending] = useState<{ readonly on: boolean; readonly busy: boolean } | null>(
    null,
  );
  const targets = sourceControlOfferTargets(kind, environments, (id) => writable.has(id));
  const reported = scopedSwitch(targets, m);
  // Keeps showing what was picked until every environment reports it back.
  if (pending !== null && !pending.busy && reported.writes(pending.on).length === 0)
    setPending(null);
  // The whole row shows the new value from the tap on, so nothing in it changes a second time.
  const state =
    pending === null
      ? reported
      : scopedSwitch(
          targets.map((target) => ({ ...target, on: pending.on })),
          m,
        );
  const save = async (to: ReadonlyArray<SourceControlEnvironment>, on: boolean) => {
    setPending({ on, busy: true });
    const outcome = await writeToEnvironments(to, ({ environmentId }) =>
      saveEnvironmentSettings(environmentId, { offeredSourceControlProviders: { [kind]: on } }),
    );
    const failure = environmentWriteFailure(outcome, m);
    setPending(failure === null ? { on, busy: false } : null);
    if (failure === null) return;
    Dialog.alert(failure.title, failure.message, [
      { text: gt`Close`, style: "cancel" },
      {
        text: gt`Try again`,
        onPress: () =>
          void save(
            outcome.failed.map(({ environment }) => environment),
            on,
          ),
      },
    ]);
  };
  return (
    <ScopedSwitchRow
      icon="folder.badge.plus"
      label={gt`Offer for projects`}
      description={gt`When you add or publish one`}
      state={state}
      saving={pending?.busy === true}
      onChange={(on) => void save(state.writes(on), on)}
    />
  );
}
