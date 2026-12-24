import { useAtomValue } from "@effect/atom-react";
import {
  environmentWriteFailure,
  writeToEnvironments,
} from "@t3tools/client-runtime/environment-matrix";
import { scopedSwitch } from "@t3tools/client-runtime/scoped-switch";
import { sourceControlProviderSummary } from "@t3tools/client-runtime/source-control-clients";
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
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { readEnvironmentScope } from "../../state/server.ts";
import { sourceControlEnvironment } from "../../state/sourceControl.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { ScopedToggleRow } from "./controls.tsx";
import { MatrixListRow } from "./EnvironmentMatrix.tsx";
import type { SettingsTarget } from "./EnvironmentPicker.tsx";
import { MACHINE_SYMBOLS } from "./EnvironmentRows.tsx";
import { Mark } from "./SourceControlScreens.tsx";
import { saveEnvironmentSettings } from "./settingsWriter.ts";

function useHostRows(targets: ReadonlyArray<SettingsTarget>) {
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
  readonly environments: ReadonlyArray<SettingsTarget>;
}) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { rows, checking } = useHostRows(props.environments);
  // Version control, below, says that a scan failed and starts another.
  if (rows.length === 0 && !checking) return null;
  return (
    <GroupedSection title={m(msg("Source control providers"))} separated>
      {rows.length === 0 ? <MatrixListRow title={m(msg("Checking…"))} dimmed /> : null}
      {rows.map((row) => (
        <MatrixListRow
          key={row.kind}
          oneLine
          leading={<Mark mark={row.kind} fallback="arrow.triangle.branch" size={22} />}
          title={row.label}
          note={{ tone: "muted", text: sourceControlHostStatus(row, m) }}
          chevron
          onPress={() => navigation.push("SourceControlHost", { kind: row.kind })}
        />
      ))}
    </GroupedSection>
  );
}

/** Whether the project pickers offer a forge, then how it is doing on each environment. */
export function SourceControlHostSections(props: {
  readonly kind: SourceControlProviderKind;
  readonly environments: ReadonlyArray<SettingsTarget>;
}) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { kind } = props;
  const { environments, rows } = useHostRows(props.environments);
  const row = rows.find((entry) => entry.kind === kind);
  const opens = hasSourceControlHostSettings(kind);
  return (
    <>
      <GroupedSection>
        <OfferSwitch kind={kind} environments={environments} />
      </GroupedSection>
      {row === undefined || (opens && environments.length < 2) ? null : (
        <GroupedSection title={m(msg("Environments"))} separated>
          {row.cells.map((cell) => {
            const { environment, item } = cell;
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
                note={{ tone: "muted", text: sourceControlHostState(cell, m) }}
                chevron={opens || item !== undefined}
                onPress={
                  opens
                    ? () =>
                        navigation.push("SourceControlProvider", {
                          environmentId: environment.environmentId,
                          kind,
                        })
                    : item === undefined
                      ? undefined
                      : () => void showAlert(row.label, sourceControlProviderSummary(item, m))
                }
              />
            );
          })}
        </GroupedSection>
      )}
    </>
  );
}

function OfferSwitch(props: {
  readonly kind: SourceControlProviderKind;
  readonly environments: ReadonlyArray<SourceControlEnvironment>;
}) {
  const m = useMessages();
  const { kind, environments } = props;
  const [pending, setPending] = useState<{ readonly on: boolean; readonly busy: boolean } | null>(
    null,
  );
  const targets = sourceControlOfferTargets(kind, environments, (id) =>
    readEnvironmentScope(id, AuthSettingsWriteScope),
  );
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
    const pressed = await showAlert(failure.title, failure.message, [
      { title: m(msg("Close")), style: "cancel" },
      { title: m(msg("Try again")) },
    ]);
    if (pressed === 1) {
      await save(
        outcome.failed.map(({ environment }) => environment),
        on,
      );
    }
  };
  return (
    <ScopedToggleRow
      icon="folder.badge.plus"
      title={m(msg("Offer for projects"))}
      description={m(msg("When you add or publish one"))}
      state={state}
      saving={pending?.busy === true}
      onChange={(on) => void save(state.writes(on), on)}
    />
  );
}
