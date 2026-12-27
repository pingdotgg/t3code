import { settleFormSave, startFormSave } from "@t3tools/client-runtime/environment-form";
import type { ProvidersEnvironment } from "@t3tools/client-runtime/providers-matrix";
import {
  buildTextGeneratorRows,
  hasTextGeneratorInput,
  sameSentTextGenerator,
  saveTextGenerator,
  TEXT_GENERATOR_PRESETS,
  type TextGeneratorForm,
  textGeneratorForm,
  textGeneratorHost,
  textGeneratorConnectionLock,
  textGeneratorLogo,
  type TextGeneratorRow,
  textGeneratorView,
  toggleTextGeneratorEnvironment,
} from "@t3tools/client-runtime/text-generators";
import type { TextGeneratorConfig } from "@t3tools/contracts/settings";
import { useNavigation } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Keyboard, View } from "react-native";

import { ProviderIcon } from "../../components/ProviderIcon";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListSection } from "../../components/ui/ListSection";
import { Sheet } from "../../components/ui/Sheet";
import { type SheetFormHandle, SheetFormScrollView } from "../../components/ui/SheetFormScrollView";
import { EnvironmentMatrix } from "./components/EnvironmentMatrix";
import { FormEnvironments } from "./FormEnvironments";
import { SecretValueSections } from "./ProviderSecretSheets";
import { pushSettingsPage } from "./settings-navigation";
import { textGeneratorCommands } from "./textGenerators";

function TextGeneratorIcon({
  config,
}: {
  readonly config: Pick<TextGeneratorConfig, "kind" | "baseUrl">;
}) {
  const logo = textGeneratorLogo(config);
  return (
    <View className="size-[22px] items-center justify-center">
      {logo === null ? (
        <SymbolView
          name="server.rack"
          size={18}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
        />
      ) : (
        <ProviderIcon provider={logo} size={20} />
      )}
    </View>
  );
}

/** The model APIs that write short text, each once for all environments. */
export function TextGeneratorsSection(props: {
  readonly environments: ReadonlyArray<ProvidersEnvironment>;
  readonly online: ReadonlyArray<ProvidersEnvironment>;
  /** Hides the list. An open sheet stays, with what was typed in it. */
  readonly hidden: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { environments, online } = props;
  const rows = buildTextGeneratorRows(environments, m);
  const [adding, setAdding] = useState(false);
  // Why nothing can be added here, when no online environment allows it.
  const addLocks = online.map((environment) => textGeneratorConnectionLock(environment));
  const addLock = addLocks.includes(null) ? null : (addLocks[0] ?? null);
  return (
    <>
      {props.hidden ? null : (
        <EnvironmentMatrix
          title={gt`Text generators`}
          rows={rows}
          environments={online}
          renderIcon={({ config }) => <TextGeneratorIcon config={config} />}
          note={({ config }) => ({ tone: "muted", text: textGeneratorHost(config) })}
          onOpen={({ key }) =>
            pushSettingsPage(navigation, "SettingsTextGenerator", { generatorKey: key })
          }
          footer={
            addLock === null
              ? gt`Write titles and commit messages without starting an agent.`
              : m(addLock)
          }
        >
          {rows.length > 0 ? null : (
            <Text textRole="body" className="px-4 py-3 text-foreground-muted">
              {online.some(({ config }) => config === null)
                ? gt`Loading…`
                : gt`No text generators yet`}
            </Text>
          )}
          {addLocks.includes(null) ? (
            <ListActionRow
              icon="plus"
              label={gt`Add text generator`}
              onPress={() => setAdding(true)}
            />
          ) : null}
        </EnvironmentMatrix>
      )}
      {adding ? (
        <TextGeneratorSheet
          environments={environments}
          editing={null}
          onClose={() => setAdding(false)}
        />
      ) : null}
    </>
  );
}

/** Adds a generator to one or several environments, or edits it wherever it is. */
export function TextGeneratorSheet(props: {
  readonly environments: ReadonlyArray<ProvidersEnvironment>;
  readonly editing: TextGeneratorRow | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environments, editing } = props;
  const [form, setForm] = useState(() => textGeneratorForm(environments, editing));
  const [closed, setClosed] = useState(false);
  const scroll = useRef<SheetFormHandle | null>(null);
  const { targets, secretSources, problems, asksBaseUrl, needsKey, storedKey, keyNote, generator } =
    textGeneratorView(form, environments, m);
  const { fixed } = targets;
  const saving = form.choice.saving.size > 0;
  // A save whose reply was lost completes when its environment reconnects and reports it.
  const done = closed || (targets.complete && targets.landed);
  const change = (patch: Partial<TextGeneratorForm>) =>
    setForm((current) => ({ ...current, ...patch }));
  const save = async () => {
    Keyboard.dismiss();
    if (saving) return;
    if (targets.complete) {
      setClosed(true);
      return;
    }
    if (generator === null || targets.chosen.length === 0) {
      change({ attempted: true });
      scroll.current?.scrollToSection(0);
      return;
    }
    setForm((current) => ({
      ...current,
      attempted: true,
      choice: startFormSave(current.choice, targets.chosen),
    }));
    const { sent, outcome } = await saveTextGenerator(
      targets.chosen,
      form,
      generator,
      textGeneratorCommands,
    );
    setForm((current) => ({
      ...current,
      choice: settleFormSave(current.choice, sent, targets.reached, outcome, sameSentTextGenerator),
    }));
    if (outcome.failed.length === 0 && targets.waiting.length === 0) setClosed(true);
    else scroll.current?.scrollToSection(0);
  };
  const keyLabel = needsKey ? gt`API key` : gt`API key (optional)`;
  return (
    <Sheet
      title={editing === null ? gt`Add text generator` : gt`Edit text generator`}
      fullHeight
      open={!done}
      dismissDisabled={saving}
      onCloseRequest={
        hasTextGeneratorInput(form) && !targets.complete
          ? () =>
              Dialog.alert(gt`Discard changes?`, gt`Your unsaved changes will be lost.`, [
                { text: gt`Keep editing`, style: "cancel" },
                {
                  text: gt`Discard changes`,
                  style: "destructive",
                  onPress: () => setClosed(true),
                },
              ])
          : undefined
      }
      confirm={{
        label: editing === null ? gt`Add` : gt`Save`,
        loading: saving,
        disabled: targets.chosen.length === 0 && targets.waiting.length > 0,
        onPress: () => void save(),
      }}
      onClose={props.onClose}
    >
      <SheetFormScrollView ref={scroll}>
        {targets.listed.length > 1 ||
        targets.failure !== null ||
        targets.listed.some(({ blocked }) => blocked !== null) ? (
          <FormEnvironments
            targets={targets}
            attempted={form.attempted}
            saving={saving}
            note={({ blocked }) => blocked}
            onToggle={(environmentId) =>
              setForm((current) => toggleTextGeneratorEnvironment(current, environmentId))
            }
          />
        ) : null}
        {editing === null ? (
          <ListSection title={gt`Service`} separated>
            {TEXT_GENERATOR_PRESETS.map((preset) => (
              <ListChoiceRow
                key={preset.id}
                leading={<TextGeneratorIcon config={preset} />}
                label={preset.id === "custom" ? gt`Custom` : m(preset.label)}
                selected={form.preset === preset.id}
                disabled={fixed}
                onPress={() => change({ preset: preset.id })}
              />
            ))}
          </ListSection>
        ) : null}
        <ListSection separated problem={form.attempted ? problems.get("baseUrl") : undefined}>
          {asksBaseUrl ? (
            <ListInputRow
              label={gt`URL`}
              accessibilityLabel={gt`Base URL`}
              keyboard="url"
              placeholder="http://localhost:11434/v1"
              value={form.baseUrl}
              disabled={fixed}
              onChangeText={(baseUrl) => change({ baseUrl })}
            />
          ) : null}
          <ListInputRow
            label={gt`Name`}
            accessibilityLabel={gt`Name (optional)`}
            placeholder={gt({ context: "a field that can be left empty" })`Optional`}
            value={form.label}
            disabled={fixed}
            onChangeText={(label) => change({ label })}
          />
        </ListSection>
        <SecretValueSections
          title={keyLabel}
          setting={{
            label: keyLabel,
            description: keyNote ?? gt`Stored on the environment and never returned to the app.`,
            placeholder: undefined,
            secret: true,
            stored: storedKey,
          }}
          draft={form.key}
          sources={secretSources}
          problem={form.attempted ? problems.get("key") : undefined}
          saving={fixed}
          onChange={(key) => change({ key })}
        />
      </SheetFormScrollView>
    </Sheet>
  );
}
