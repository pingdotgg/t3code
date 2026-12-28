import { MACHINE_SYMBOLS } from "@t3tools/client-runtime/machine-symbols";
import { useAtomValue } from "@effect/atom-react";
import { settleFormSave, startFormSave } from "@t3tools/client-runtime/environment-form";
import {
  environmentWriteFailure,
  followMatrixRow,
  matrixPage,
  matrixState,
  matrixStateLabel,
  sortMatrixEnvironments,
} from "@t3tools/client-runtime/environment-matrix";
import type { ProvidersEnvironment } from "@t3tools/client-runtime/providers-matrix";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  buildUsageSourceRows,
  hasUsageSourceInput,
  removeUsageSource,
  sameSentUsageSource,
  saveUsageSource,
  setUsageSourceEnabled,
  toggleUsageSourceEnvironment,
  usageSourceError,
  type UsageSourceForm,
  usageSourceForm,
  usageSourceKindLabel,
  usageSourceLock,
  usageSourceRowNote,
  usageSourceSwitchTargets,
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
import { ScopedSettingSwitch } from "./ScopedSettingSwitch.tsx";
import { sheetForm, useCloseWithForm } from "./sheetForm.ts";

const useSettingsNavigation = () => useNavigation<StackNavigationProp<SettingsRoutes>>();

const sourceForm = sheetForm<UsageSourceForm>("nitro:usage-source-form");

const updateUsageSources: Parameters<typeof saveUsageSource>[4] = (environmentId, patch) =>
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
      title={m(msg("Usage sources"))}
      rows={rows}
      environments={online}
      renderIcon={() => <Icon name="chart.bar.xaxis" size={22} color={theme.muted} />}
      note={(row) => usageSourceRowNote(row, m)}
      onOpen={({ key }) => navigation.push("UsageSource", { sourceKey: key })}
    >
      {rows.length > 0 ? null : (
        <MatrixListRow
          key="empty"
          dimmed
          title={
            online.some(({ config }) => config === null)
              ? m(msg("Loading…"))
              : m(msg("No usage sources yet"))
          }
        />
      )}
      {online.some((environment) => usageSourceLock(environment) === null) ? (
        <ActionRow
          key="add"
          icon="plus"
          title={m(msg("Add usage source"))}
          onPress={() => {
            sourceForm.start(usageSourceForm(environments, null));
            navigation.navigate("UsageSourceForm");
          }}
        />
      ) : null}
    </EnvironmentMatrix>
  );
}

/** Adds a hub or an HTTP endpoint to one or several environments, or edits it wherever it is. */
export function UsageSourceFormScreen() {
  const current = useAtomValue(sourceForm.atom);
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
  const { targets, secretSources, problems, storedKey, keyNote, source } = usageSourceView(
    form,
    environments,
    m,
  );
  const { editing } = form;
  const { fixed } = targets;
  const saving = form.choice.saving.size > 0;
  const [scrollTo, setScrollTo] = useState<{ readonly key: string } | null>(null);
  const change = (patch: Partial<UsageSourceForm>) =>
    sourceForm.update(id, (latest) => ({ ...latest, ...patch }));
  const leave = useEffectEvent(
    () =>
      void sourceForm.leave(id, hasUsageSourceInput(form) && !targets.complete, () =>
        navigation.navigate("UsageSourceForm"),
      ),
  );
  useEffect(() => navigation.addListener("beforeRemove", () => leave()), [navigation]);
  // The sheet closes once its form is gone, also one that Keep editing opened again.
  const finish = () => sourceForm.drop(id);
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
      : editing === null
        ? "type"
        : "address";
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
    sourceForm.update(id, (latest) => ({
      ...latest,
      attempted: true,
      choice: startFormSave(latest.choice, targets.chosen),
    }));
    const { sent, outcome } = await saveUsageSource(
      targets.chosen,
      form,
      source,
      (environmentId) =>
        appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId))?.usageLimitSources,
      updateUsageSources,
    );
    if (sourceForm.read(id) === null) {
      // The sheet that would say so was closed meanwhile.
      const failure = environmentWriteFailure(outcome, m);
      if (failure !== null) void showAlert(failure.title, failure.message);
      return;
    }
    sourceForm.update(id, (latest) => ({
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
        title={{
          text: editing === null ? m(msg("Add usage source")) : m(msg("Edit usage source")),
        }}
        confirm={{
          label: editing === null ? m(msg("Add")) : m(msg("Save")),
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
              sourceForm.update(id, (latest) => toggleUsageSourceEnvironment(latest, environmentId))
            }
          />
        ) : null}
        {editing === null ? (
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
            {(["cliproxy", "http"] as const).map((kind) => (
              <ChoiceRow
                key={kind}
                title={usageSourceKindLabel(kind, m)}
                selected={form.kind === kind}
                disabled={fixed}
                onPress={() => change({ kind })}
              />
            ))}
          </GroupedSection>
        ) : null}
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
            label={m(msg("Name"))}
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
            description:
              keyNote ?? m(msg("Stored on the environment and never returned to the app.")),
            placeholder: undefined,
            secret: true,
            stored: storedKey,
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

/** One usage source: its settings, where it is read, and removing it there. */
export function UsageSourceScreen() {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useSettingsNavigation();
  const { sourceKey } = useRoute().params as SettingsRoutes["UsageSource"];
  const { environments, online } = useProviderAccounts();
  const [page, setPage] = useState(() => matrixPage(sourceKey));
  const { row, page: shown } = followMatrixRow(buildUsageSourceRows(environments), page);
  if (shown !== page) setPage(shown);
  const [removing, setRemoving] = useState(false);
  const cellOn = (environment: ProvidersEnvironment) =>
    row?.cells.find((entry) => entry.environment === environment);
  const editable = (row?.cells ?? []).filter(
    ({ environment, id }) => usageSourceLock(environment, id) === null,
  );
  const remove = async () => {
    const last = editable.length === row?.cells.length;
    const confirmed = await confirm({
      title: m(msg`Remove ${{ label: page.name }}?`),
      message: m(
        msg`The saved connection and its credentials are removed from ${{ environments: editable.map(({ environment }) => environment.label).join(", ") }}.`,
      ),
      confirmText: m(msg("Remove")),
      destructive: true,
    });
    if (!confirmed) return;
    setRemoving(true);
    const outcome = await removeUsageSource(editable, updateUsageSources);
    setRemoving(false);
    const failure = environmentWriteFailure(outcome, m);
    if (failure !== null) void showAlert(failure.title, failure.message);
    else if (last && navigation.isFocused()) navigation.goBack();
  };
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar itemStyle="standard" title={{ text: page.name || m(msg("Usage source")) }} />
      <SettingsPage lazy>
        {row === undefined ? (
          <Note key="none">
            {online.length === 0
              ? m(msg("Connect an environment to change its settings."))
              : m(msg("This usage source no longer exists."))}
          </Note>
        ) : (
          [
            <GroupedSection key="source" separated>
              <ScopedSettingSwitch
                title={m(msg("Enabled"))}
                targets={usageSourceSwitchTargets(row)}
                write={(environment, on) =>
                  setUsageSourceEnabled(row, environment, on, updateUsageSources)
                }
              />
              <StatusRow
                title={usageSourceKindLabel(row.kind, m)}
                line={row.url}
                onPress={() => {
                  if (editable.length === 0) {
                    void showReason(m(msg("URL")), row.url);
                    return;
                  }
                  sourceForm.start(usageSourceForm(environments, row));
                  navigation.navigate("UsageSourceForm");
                }}
              />
            </GroupedSection>,
            <GroupedSection key="environments" separated title={m(msg("Environments"))}>
              {sortMatrixEnvironments(row, environments).map((environment) => {
                const cell = cellOn(environment);
                const lock = cell === undefined ? null : usageSourceLock(environment, cell.id);
                const error = cell === undefined ? undefined : usageSourceError(cell);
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
                    note={
                      error !== undefined
                        ? { tone: "danger", text: error }
                        : lock === null
                          ? null
                          : { tone: "muted", text: lock }
                    }
                    oneLine
                    value={
                      error === undefined
                        ? m(matrixStateLabel(matrixState(row, environment)))
                        : undefined
                    }
                    dimmed={!environment.online}
                    onPress={
                      error === undefined
                        ? undefined
                        : () => void showReason(environment.label, error)
                    }
                  />
                );
              })}
            </GroupedSection>,
            editable.length === 0 ? null : (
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
