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
  buildTextGeneratorRows,
  hasTextGeneratorInput,
  removeTextGenerator,
  sameSentTextGenerator,
  saveTextGenerator,
  setTextGeneratorEnabled,
  testTextGenerator,
  TEXT_GENERATOR_PRESETS,
  type TextGeneratorCommands,
  type TextGeneratorForm,
  textGeneratorForm,
  textGeneratorHost,
  textGeneratorLock,
  textGeneratorLogo,
  textGeneratorView,
  toggleTextGeneratorEnvironment,
} from "@t3tools/client-runtime/text-generators";
import type { TextGeneratorConfig } from "@t3tools/contracts/settings";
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
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { ActionRow, ChoiceRow, FieldRow, Note, SettingsPage, StatusRow } from "./controls.tsx";
import { EnvironmentMatrix, MatrixListRow } from "./EnvironmentMatrix.tsx";
import { MACHINE_SYMBOLS } from "./EnvironmentRows.tsx";
import { FormEnvironments } from "./FormEnvironments.tsx";
import { showReason } from "./ProblemRow.tsx";
import { secretValueSections } from "./ProviderSecretScreens.tsx";
import { useProviderAccounts } from "./providers.ts";
import { ScopedSettingSwitch } from "./ScopedSettingSwitch.tsx";
import { sheetForm, useCloseWithForm } from "./sheetForm.ts";

const useSettingsNavigation = () => useNavigation<StackNavigationProp<SettingsRoutes>>();

const generatorForm = sheetForm<TextGeneratorForm>("nitro:text-generator-form");

// A failure's cause can hold the key, so it's shown and not logged.
const SILENT = { reportFailure: false, reportDefect: false };

const commands: TextGeneratorCommands = {
  settings: (environmentId) =>
    appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId)),
  update: (environmentId, patch) =>
    runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      { environmentId, input: { patch } },
      SILENT,
    ),
  listModels: (target) =>
    runAtomCommand(appAtomRegistry, serverEnvironment.listTextGeneratorModels, target, SILENT),
};

function TextGeneratorIcon({
  config,
}: {
  readonly config: Pick<TextGeneratorConfig, "kind" | "baseUrl">;
}) {
  const theme = useTheme();
  const logo = textGeneratorLogo(config);
  return logo === null ? (
    <Icon name="server.rack" size={22} color={theme.iconMuted} />
  ) : (
    <ProviderIcon driver={logo} size={22} />
  );
}

/** The model APIs that write short text, each once for all environments. */
export function TextGeneratorsSection(props: {
  readonly environments: ReadonlyArray<ProvidersEnvironment>;
  readonly online: ReadonlyArray<ProvidersEnvironment>;
}) {
  const m = useMessages();
  const navigation = useSettingsNavigation();
  const { environments, online } = props;
  const rows = buildTextGeneratorRows(environments, m);
  return (
    <EnvironmentMatrix
      title={m(msg("Text generators"))}
      rows={rows}
      environments={online}
      renderIcon={({ config }) => <TextGeneratorIcon config={config} />}
      note={({ config }) => ({ tone: "muted", text: textGeneratorHost(config) })}
      onOpen={({ key }) => navigation.push("TextGenerator", { generatorKey: key })}
      footer={m(msg("Write titles and commit messages without starting an agent."))}
    >
      {rows.length > 0 ? null : (
        <MatrixListRow
          key="empty"
          dimmed
          title={
            online.some(({ config }) => config === null)
              ? m(msg("Loading…"))
              : m(msg("No text generators yet"))
          }
        />
      )}
      {online.some((environment) => textGeneratorLock(environment) === null) ? (
        <ActionRow
          key="add"
          icon="plus"
          title={m(msg("Add text generator"))}
          onPress={() => {
            generatorForm.start(textGeneratorForm(environments, null));
            navigation.navigate("TextGeneratorForm");
          }}
        />
      ) : null}
    </EnvironmentMatrix>
  );
}

/** Adds a generator to one or several environments, or edits it wherever it is. */
export function TextGeneratorFormScreen() {
  const current = useAtomValue(generatorForm.atom);
  useCloseWithForm(current !== null);
  return current === null ? (
    <SettingsPage>{null}</SettingsPage>
  ) : (
    <GeneratorForm key={current.id} {...current} />
  );
}

function GeneratorForm({ id, form }: { readonly id: number; readonly form: TextGeneratorForm }) {
  const m = useMessages();
  const navigation = useSettingsNavigation();
  const { environments } = useProviderAccounts();
  const { targets, secretSources, problems, asksBaseUrl, needsKey, storedKey, generator } =
    textGeneratorView(form, environments, m);
  const { editing } = form;
  const { fixed } = targets;
  const saving = form.choice.saving.size > 0;
  const [scrollTo, setScrollTo] = useState<{ readonly key: string } | null>(null);
  const change = (patch: Partial<TextGeneratorForm>) =>
    generatorForm.update(id, (latest) => ({ ...latest, ...patch }));
  const leave = useEffectEvent(
    () =>
      void generatorForm.leave(id, hasTextGeneratorInput(form) && !targets.complete, () =>
        navigation.navigate("TextGeneratorForm"),
      ),
  );
  useEffect(() => navigation.addListener("beforeRemove", () => leave()), [navigation]);
  // The sheet closes once its form is gone, also one that Keep editing opened again.
  const finish = () => generatorForm.drop(id);
  const finishLanded = useEffectEvent(finish);
  const landed = targets.complete && targets.landed;
  // A save whose reply was lost completes when its environment reconnects and reports it.
  useEffect(() => {
    if (landed) finishLanded();
  }, [landed]);
  const showsEnvironments =
    targets.listed.length > 1 ||
    targets.failure !== null ||
    targets.listed.some(({ blocked }) => blocked !== null);
  const save = async () => {
    dismissKeyboard();
    if (saving) return;
    if (targets.complete) {
      finish();
      return;
    }
    if (generator === null || targets.chosen.length === 0) {
      change({ attempted: true });
      setScrollTo({
        key:
          targets.chosen.length === 0
            ? showsEnvironments
              ? "environments"
              : "details"
            : problems.has("baseUrl")
              ? "details"
              : "value",
      });
      return;
    }
    generatorForm.update(id, (latest) => ({
      ...latest,
      attempted: true,
      choice: startFormSave(latest.choice, targets.chosen),
    }));
    const { sent, outcome } = await saveTextGenerator(targets.chosen, form, generator, commands);
    if (generatorForm.read(id) === null) {
      // The sheet that would say so was closed meanwhile.
      const failure = environmentWriteFailure(outcome, m);
      if (failure !== null) void showAlert(failure.title, failure.message);
      return;
    }
    generatorForm.update(id, (latest) => ({
      ...latest,
      choice: settleFormSave(latest.choice, sent, targets.reached, outcome, sameSentTextGenerator),
    }));
    if (outcome.failed.length === 0 && targets.waiting.length === 0) finish();
    else setScrollTo({ key: "environments" });
  };
  const keyLabel = needsKey ? m(msg("API key")) : m(msg("API key (optional)"));
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{
          text: editing === null ? m(msg("Add text generator")) : m(msg("Edit text generator")),
        }}
        confirm={{
          label: editing === null ? m(msg("Add")) : m(msg("Save")),
          disabled: targets.chosen.length === 0 && targets.waiting.length > 0,
          busyLabel: saving ? m(msg("Saving…")) : undefined,
          onPress: () => void save(),
        }}
      />
      <SettingsPage lazy scrollTo={scrollTo}>
        {showsEnvironments ? (
          <FormEnvironments
            key="environments"
            targets={targets}
            attempted={form.attempted}
            saving={saving}
            note={({ blocked }) => blocked}
            onToggle={(environmentId) =>
              generatorForm.update(id, (latest) =>
                toggleTextGeneratorEnvironment(latest, environmentId),
              )
            }
          />
        ) : null}
        {editing === null ? (
          <GroupedSection key="service" title={m(msg("Service"))} separated>
            {TEXT_GENERATOR_PRESETS.map((preset) => (
              <ChoiceRow
                key={preset.id}
                leading={<TextGeneratorIcon config={preset} />}
                title={preset.id === "custom" ? m(msg("Custom")) : m(preset.label)}
                selected={form.preset === preset.id}
                disabled={fixed}
                onPress={() => change({ preset: preset.id })}
              />
            ))}
          </GroupedSection>
        ) : null}
        <GroupedSection
          key="details"
          separated
          problem={form.attempted ? problems.get("baseUrl") : undefined}
        >
          {asksBaseUrl ? (
            <FieldRow
              key="url"
              label={m(msg("URL"))}
              placeholder="http://localhost:11434/v1"
              defaultValue={form.baseUrl}
              verbatim
              disabled={fixed}
              onChange={(baseUrl) => change({ baseUrl })}
            />
          ) : null}
          <FieldRow
            key="name"
            label={m(msg("Name"))}
            placeholder={m(msg({ context: "a field that can be left empty" })`Optional`)}
            defaultValue={form.label}
            disabled={fixed}
            onChange={(label) => change({ label })}
          />
        </GroupedSection>
        {secretValueSections(m, {
          title: keyLabel,
          setting: {
            label: keyLabel,
            description: m(msg("Stored on the environment and never returned to the app.")),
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

/** One text generator: its settings, trying it, and removing it. */
export function TextGeneratorScreen() {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useSettingsNavigation();
  const { generatorKey } = useRoute().params as SettingsRoutes["TextGenerator"];
  const { environments, online } = useProviderAccounts();
  const rows = buildTextGeneratorRows(environments, m);
  // An edit changes the key, so the page then follows the generator by its first place.
  const [page, setPage] = useState({ key: generatorKey, place: "", name: "" });
  const placeOf = (row: (typeof rows)[number]) =>
    `${row.cells[0]!.environment.environmentId}:${row.cells[0]!.id}`;
  const row =
    rows.find(({ key }) => key === page.key) ??
    rows.find(({ cells }) =>
      cells.some(({ environment, id }) => `${environment.environmentId}:${id}` === page.place),
    );
  // Keeps the title while the page slides away after Remove.
  if (
    row !== undefined &&
    (row.key !== page.key || row.name !== page.name || page.place !== placeOf(row))
  ) {
    setPage({ key: row.key, name: row.name, place: placeOf(row) });
  }
  const [busy, setBusy] = useState<"test" | "remove" | null>(null);
  const [tested, setTested] = useState<{ readonly problem: string | null } | null>(null);
  const cells = row?.cells ?? [];
  const lockOf = (environment: ProvidersEnvironment) => {
    const cell = cells.find((entry) => entry.environment === environment);
    return cell === undefined ? null : textGeneratorLock(environment, cell.id);
  };
  const editable = cells.filter(({ environment }) => lockOf(environment) === null);
  const testable = editable.filter(
    ({ environment, config }) => environment.online && config.enabled,
  );
  const single = environments.length === 1;
  const onlyLock = single && environments[0] !== undefined ? lockOf(environments[0]) : null;
  const test = async () => {
    setBusy("test");
    setTested(null);
    const { failed } = await testTextGenerator(testable, commands.listModels);
    setBusy(null);
    setTested({
      problem:
        failed.length === 0
          ? null
          : failed
              .map(({ environment, reason }) =>
                single ? reason(m) : `${environment.label}: ${reason(m)}`,
              )
              .join("\n"),
    });
  };
  const remove = async () => {
    const last = editable.length === cells.length;
    const places = editable.map(({ environment }) => environment.label).join(", ");
    const confirmed = await confirm({
      title: m(msg`Remove ${{ label: page.name }}?`),
      message: m(
        msg`This deletes its API key on ${{ environments: places }}. What it writes goes back to the text generation model.`,
      ),
      confirmText: m(msg("Remove")),
      destructive: true,
    });
    if (!confirmed) return;
    setBusy("remove");
    const outcome = await removeTextGenerator(editable, commands.update);
    setBusy(null);
    const failure = environmentWriteFailure(outcome, m);
    if (failure !== null) void showAlert(failure.title, failure.message);
    else if (last && navigation.isFocused()) navigation.goBack();
  };
  const testProblem = tested?.problem ?? null;
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar itemStyle="standard" title={{ text: page.name || m(msg("Text generator")) }} />
      <SettingsPage lazy>
        {row === undefined ? (
          <Note key="none">
            {online.length === 0
              ? m(msg("Connect an environment to change its settings."))
              : m(msg("This text generator no longer exists."))}
          </Note>
        ) : (
          [
            <GroupedSection
              key="settings"
              separated
              {...(onlyLock === null ? {} : { footer: m(onlyLock) })}
            >
              <ScopedSettingSwitch
                title={m(msg("Enabled"))}
                targets={cells
                  .filter(({ environment }) => environment.online)
                  .map(({ environment, config, id }) => {
                    const lock = textGeneratorLock(environment, id);
                    return { environment, on: config.enabled, blocked: { on: lock, off: lock } };
                  })}
                write={(environment, on) =>
                  setTextGeneratorEnabled(
                    cells.find((cell) => cell.environment === environment)!,
                    on,
                    commands.update,
                  )
                }
              />
              <StatusRow
                title={m(msg("Connection"))}
                line={row.config.baseUrl}
                onPress={() => {
                  if (editable.length === 0) {
                    void showReason(m(msg("Connection")), row.config.baseUrl);
                    return;
                  }
                  setTested(null);
                  generatorForm.start(textGeneratorForm(environments, row));
                  navigation.navigate("TextGeneratorForm");
                }}
              />
            </GroupedSection>,
            testable.length === 0 ? null : (
              <GroupedSection
                key="test"
                footer={
                  tested !== null && testProblem === null
                    ? m(msg("It works."))
                    : m(msg("Asks a model for a few words."))
                }
              >
                <ActionRow
                  icon="checkmark.circle"
                  title={m(msg({ context: "verb" })`Test`)}
                  busyTitle={m(msg("Testing…"))}
                  busy={busy === "test"}
                  spinner
                  disabled={busy !== null}
                  problem={testProblem === null ? undefined : m(msg("Test failed"))}
                  onPress={() => {
                    if (testProblem === null) void test();
                    else void showReason(m(msg("Test failed")), testProblem, () => void test());
                  }}
                />
              </GroupedSection>
            ),
            single ? null : (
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
                          color={theme.iconMuted}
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
              </GroupedSection>
            ),
            editable.length === 0 ? null : (
              <GroupedSection key="remove">
                <ActionRow
                  icon="trash"
                  destructive
                  title={m(msg("Remove text generator"))}
                  busyTitle={m(msg("Removing…"))}
                  busy={busy === "remove"}
                  spinner
                  disabled={busy !== null}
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
