import { MACHINE_SYMBOLS } from "@t3tools/client-runtime/machine-symbols";
import { useAtomValue } from "@effect/atom-react";
import { settleFormSave, startFormSave } from "@t3tools/client-runtime/environment-form";
import {
  environmentWriteFailure,
  matrixState,
  matrixStateLabel,
  sortMatrixEnvironments,
} from "@t3tools/client-runtime/environment-matrix";
import type { ProvidersEnvironment } from "@t3tools/client-runtime/providers-matrix";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  addUsageSourceTo,
  buildUsageSourceRows,
  hasUsageSourceInput,
  removeUsageSource,
  sameSentUsageSource,
  toggleUsageSourceEnvironment,
  type UsageSourceForm,
  usageSourceForm,
  usageSourceKindLabel,
  usageSourceLock,
  usageSourceView,
} from "@t3tools/client-runtime/usage-sources";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useEffect, useEffectEvent, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirm, dismissKeyboard, showAlert } from "../../ui/uikit.ts";
import { ActionRow, ChoiceRow, FieldRow, Note, SettingsPage, StatusRow } from "./controls.tsx";
import { EnvironmentMatrix, MatrixListRow } from "./EnvironmentMatrix.tsx";
import { FormEnvironments } from "./FormEnvironments.tsx";
import { showReason } from "./ProblemRow.tsx";
import { secretValueSections } from "./ProviderSecretScreens.tsx";
import { useProviderAccounts } from "./providers.ts";
import { sheetForm, useCloseWithForm } from "./sheetForm.ts";

const useSettingsNavigation = () => useNavigation<StackNavigationProp<SettingsRoutes>>();

const newSource = sheetForm<UsageSourceForm>("nitro:usage-source-form");

const updateUsageSources: Parameters<typeof addUsageSourceTo>[3] = (environmentId, patch) =>
  runAtomCommand(
    appAtomRegistry,
    serverEnvironment.updateSettings,
    { environmentId, input: { patch } },
    // A failure's cause can hold the key, so it's shown and not logged.
    { reportFailure: false, reportDefect: false },
  );

/** Where quotas are read from besides the providers themselves, each once for all environments. */
export function UsageSourcesSection(props: {
  readonly environments: ReadonlyArray<ProvidersEnvironment>;
  readonly online: ReadonlyArray<ProvidersEnvironment>;
}) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useSettingsNavigation();
  const { environments, online } = props;
  const rows = buildUsageSourceRows(environments);
  return (
    <EnvironmentMatrix
      title={m(msg("Usage providers"))}
      rows={rows}
      environments={online}
      renderIcon={() => <Icon name="chart.bar.xaxis" size={22} color={theme.muted} />}
      note={({ kind }) => ({ tone: "muted", text: usageSourceKindLabel(kind, m) })}
      onOpen={({ key }) => navigation.push("UsageSource", { sourceKey: key })}
    >
      {rows.length > 0 ? null : (
        <MatrixListRow
          key="empty"
          dimmed
          title={
            online.some(({ config }) => config === null)
              ? m(msg("Loading…"))
              : m(msg("No usage sources configured."))
          }
        />
      )}
      {online.some((environment) => usageSourceLock(environment) === null) ? (
        <ActionRow
          key="add"
          icon="plus"
          title={m(msg("Add usage source"))}
          onPress={() => {
            newSource.start(usageSourceForm(environments));
            navigation.navigate("AddUsageSource");
          }}
        />
      ) : null}
    </EnvironmentMatrix>
  );
}

/** Adds a hub or an HTTP endpoint to one or several environments. */
export function AddUsageSourceScreen() {
  const current = useAtomValue(newSource.atom);
  useCloseWithForm(current !== null);
  return current === null ? (
    <SettingsPage>{null}</SettingsPage>
  ) : (
    <SourceForm key={current.id} {...current} />
  );
}

function SourceForm({ id, form }: { readonly id: number; readonly form: UsageSourceForm }) {
  const m = useMessages();
  const navigation = useSettingsNavigation();
  const { environments } = useProviderAccounts();
  const { targets, secretSources, problems, source } = usageSourceView(form, environments, m);
  const { fixed } = targets;
  const saving = form.choice.saving.size > 0;
  const [scrollTo, setScrollTo] = useState<{ readonly key: string } | null>(null);
  const change = (patch: Partial<UsageSourceForm>) =>
    newSource.update(id, (latest) => ({ ...latest, ...patch }));
  const leave = useEffectEvent(
    () =>
      void newSource.leave(id, hasUsageSourceInput(form) && !targets.complete, () =>
        navigation.navigate("AddUsageSource"),
      ),
  );
  useEffect(() => navigation.addListener("beforeRemove", () => leave()), [navigation]);
  // The sheet closes once its form is gone, also one that Keep editing opened again.
  const finish = () => newSource.drop(id);
  const finishLanded = useEffectEvent(finish);
  const landed = targets.complete && targets.landed;
  // A save whose reply was lost completes when its environment reconnects and reports the source.
  useEffect(() => {
    if (landed) finishLanded();
  }, [landed]);
  const http = form.kind === "http";
  const firstSection =
    targets.listed.length > 1 ||
    targets.failure !== null ||
    targets.listed.some(({ blocked }) => blocked !== null)
      ? "environments"
      : "type";
  const save = async () => {
    dismissKeyboard();
    if (saving) return;
    if (targets.complete) {
      finish();
      return;
    }
    if (source === null || targets.chosen.length === 0) {
      change({ attempted: true });
      setScrollTo({
        key: targets.chosen.length === 0 ? firstSection : problems.has("url") ? "address" : "value",
      });
      return;
    }
    newSource.update(id, (latest) => ({
      ...latest,
      attempted: true,
      choice: startFormSave(latest.choice, targets.chosen),
    }));
    const { sent, outcome } = await addUsageSourceTo(
      targets.chosen,
      source,
      (environmentId) =>
        appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId))?.usageLimitSources,
      updateUsageSources,
      form.choice.attempt?.draft,
    );
    if (newSource.read(id) === null) {
      // The sheet that would say so was closed meanwhile.
      const failure = environmentWriteFailure(outcome, m);
      if (failure !== null) void showAlert(failure.title, failure.message);
      return;
    }
    newSource.update(id, (latest) => ({
      ...latest,
      choice: settleFormSave(latest.choice, sent, targets.reached, outcome, sameSentUsageSource),
    }));
    if (outcome.failed.length === 0 && targets.waiting.length === 0) finish();
    else setScrollTo({ key: "environments" });
  };
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: m(msg("Add usage source")) }}
        confirm={{
          label: m(msg("Add")),
          disabled: targets.chosen.length === 0 && targets.waiting.length > 0,
          busyLabel: saving ? m(msg("Saving…")) : undefined,
          onPress: () => void save(),
        }}
      />
      <SettingsPage lazy scrollTo={scrollTo}>
        {firstSection === "environments" ? (
          <FormEnvironments
            key="environments"
            targets={targets}
            attempted={form.attempted}
            saving={saving}
            note={({ blocked }) => blocked}
            onToggle={(environmentId) =>
              newSource.update(id, (latest) => toggleUsageSourceEnvironment(latest, environmentId))
            }
          />
        ) : null}
        <GroupedSection
          key="type"
          title={m(msg("Type"))}
          separated
          footer={
            http
              ? m(msg("Reads an endpoint the environment can reach."))
              : m(msg("Shows every account the hub pools."))
          }
        >
          <ChoiceRow
            title={m(msg("CLIProxyAPI hub"))}
            selected={!http}
            disabled={fixed}
            onPress={() => change({ kind: "cliproxy" })}
          />
          <ChoiceRow
            title={m(msg("HTTP quota source"))}
            selected={http}
            disabled={fixed}
            onPress={() => change({ kind: "http" })}
          />
        </GroupedSection>
        <GroupedSection
          key="address"
          separated
          problem={form.attempted ? problems.get("url") : undefined}
        >
          <FieldRow
            label={m(msg("URL"))}
            placeholder="https://hub.example.ts.net:8318"
            defaultValue={form.url}
            verbatim
            disabled={fixed}
            onChange={(url) => change({ url })}
          />
          <FieldRow
            label={m(msg("Label"))}
            placeholder={m(msg({ context: "a field that can be left empty" })`Optional`)}
            defaultValue={form.label}
            disabled={fixed}
            onChange={(label) => change({ label })}
          />
        </GroupedSection>
        {secretValueSections(m, {
          title: http ? m(msg("Bearer token (optional)")) : m(msg("Management key")),
          setting: {
            label: http ? m(msg("Bearer token (optional)")) : m(msg("Management key")),
            description: m(msg("Stored on the environment and never returned to the app.")),
            placeholder: undefined,
            secret: true,
            stored: false,
          },
          draft: form.key,
          sources: secretSources,
          problem: form.attempted ? problems.get("key") : undefined,
          saving: fixed,
          onChange: (key) => change({ key }),
        })}
      </SettingsPage>
    </View>
  );
}

/** One usage source: what it is, where it is read, and removing it there. */
export function UsageSourceScreen() {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useSettingsNavigation();
  const { sourceKey } = useRoute().params as SettingsRoutes["UsageSource"];
  const { environments, online } = useProviderAccounts();
  const row = buildUsageSourceRows(environments).find(({ key }) => key === sourceKey);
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
  const remove = async () => {
    const last = removable.length === row?.cells.length;
    const confirmed = await confirm({
      title: m(msg`Remove ${{ label: name ?? "" }}?`),
      message: m(
        msg`The saved connection and its credentials are removed from ${{ environments: removable.map(({ environment }) => environment.label).join(", ") }}.`,
      ),
      confirmText: m(msg("Remove")),
      destructive: true,
    });
    if (!confirmed) return;
    setRemoving(true);
    const outcome = await removeUsageSource(removable, updateUsageSources);
    setRemoving(false);
    const failure = environmentWriteFailure(outcome, m);
    if (failure !== null) void showAlert(failure.title, failure.message);
    else if (last && navigation.isFocused()) navigation.goBack();
  };
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar itemStyle="standard" title={{ text: name ?? m(msg("Usage source")) }} />
      <SettingsPage lazy>
        {row === undefined ? (
          <Note key="none">
            {online.length === 0
              ? m(msg("Connect an environment to change its settings."))
              : m(msg("This usage source no longer exists."))}
          </Note>
        ) : (
          [
            <GroupedSection key="source">
              <StatusRow
                title={usageSourceKindLabel(row.kind, m)}
                line={row.url}
                onPress={() => void showReason(m(msg("URL")), row.url)}
              />
            </GroupedSection>,
            <GroupedSection key="environments" separated title={m(msg("Environments"))}>
              {sortMatrixEnvironments(row, environments).map((environment) => {
                const lock = lockOf(environment);
                return (
                  <MatrixListRow
                    key={environment.environmentId}
                    leading={
                      <Icon
                        name={MACHINE_SYMBOLS[environment.machine]}
                        size={22}
                        color={theme.muted}
                      />
                    }
                    title={environment.label}
                    note={lock === null ? null : { tone: "muted", text: lock }}
                    oneLine
                    value={m(matrixStateLabel(matrixState(row, environment)))}
                    dimmed={!environment.online}
                  />
                );
              })}
            </GroupedSection>,
            removable.length === 0 ? null : (
              <GroupedSection key="remove">
                <ActionRow
                  icon="trash"
                  destructive
                  title={m(msg("Remove usage source"))}
                  busyTitle={m(msg("Removing…"))}
                  busy={removing}
                  spinner
                  onPress={() => void remove()}
                />
              </GroupedSection>
            ),
          ]
        )}
      </SettingsPage>
    </View>
  );
}
