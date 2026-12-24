import { useAtomValue } from "@effect/atom-react";
import { ENVIRONMENT_VARIABLE_NAME_PLACEHOLDER } from "@t3tools/client-runtime/provider-environment-variables";
import type { ProviderInstanceDescription } from "@t3tools/client-runtime/provider-instance-settings";
import {
  keepsStoredVariable,
  providerSecretDraft,
  type ProviderSecretSetting,
  providerSecretSettings,
  type ProviderVariableForm,
  providerVariableForm,
  settleProviderSecret,
  settleProviderVariable,
  withoutProviderVariable,
} from "@t3tools/client-runtime/provider-secret-forms";
import {
  type SecretRequestSource,
  type SecretSettingDraft,
  settingSecretSources,
} from "@t3tools/client-runtime/secret-request";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { sessionDeniesScope } from "@t3tools/client-runtime/state/session";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ProviderInstanceConfig,
  ProviderInstanceEnvironmentVariable,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { SecretReference } from "@t3tools/contracts/secretReference";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { type ReactNode, useState } from "react";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession, serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { dismissKeyboard } from "../../ui/uikit.ts";
import { ActionRow, ChoiceRow, FieldRow, SettingsPage, ToggleRow } from "./controls.tsx";
import type { SettingsTarget } from "./EnvironmentPicker.tsx";
import { readProviderEditor } from "./providerEditor.ts";
import { footerOf } from "./ProviderFields.tsx";

type Settled = { readonly next: ProviderInstanceConfig | null } | { readonly problem: string };

/** The form's save, on the latest saved instance: closes it once saved, else shows why not. */
function useFormSave(environmentId: EnvironmentId, instanceId: ProviderInstanceId) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  return {
    saving,
    problem: problem ?? undefined,
    setProblem,
    submit: async (settle: (description: ProviderInstanceDescription) => Settled) => {
      if (saving) return;
      dismissKeyboard();
      const editor = readProviderEditor(environmentId, instanceId);
      if (editor === undefined) {
        setProblem(m(msg("The environment is not connected. Reconnect it and try again.")));
        return;
      }
      const settled = settle(editor.description);
      if ("problem" in settled) {
        setProblem(settled.problem);
        return;
      }
      if (settled.next !== null) {
        setSaving(true);
        setProblem(null);
        const { saved, error } = await editor.save(settled.next);
        setSaving(false);
        if (!saved) {
          const session = appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId));
          const unexplained = sessionDeniesScope(session, AuthProvidersManageScope)
            ? msg`This session can view ${{ environment: editor.environment.label }}'s providers but can't change their settings.`
            : msg("The connection dropped before this finished.");
          setProblem(error ?? m(unexplained));
          return;
        }
      }
      if (navigation.isFocused()) navigation.goBack();
    },
  };
}

function FormPage(props: {
  readonly title: string;
  readonly saving: boolean;
  readonly onSave: () => void;
  readonly children: ReactNode;
}) {
  const m = useMessages();
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: props.title }}
        confirm={{
          label: m(msg("Save")),
          busyLabel: props.saving ? m(msg("Saving…")) : undefined,
          onPress: props.onSave,
        }}
      />
      <SettingsPage lazy>{props.children}</SettingsPage>
    </View>
  );
}

/** Where the value comes from: typed here, or a secret provider the environment has set up. */
function SourceSection(props: {
  readonly draft: SecretSettingDraft;
  readonly sources: ReadonlyArray<SecretRequestSource>;
  readonly disabled: boolean;
  readonly onChange: (draft: SecretSettingDraft) => void;
}) {
  const m = useMessages();
  const { draft, sources, disabled } = props;
  const pick = (sourceId: SecretSettingDraft["sourceId"]) => {
    if (sourceId !== draft.sourceId) props.onChange({ sourceId, text: "" });
  };
  return (
    <GroupedSection
      title={m(msg({ context: "where a secret value comes from" })`Source`)}
      separated
    >
      <ChoiceRow
        title={m(msg({ context: "secret source: a value typed in directly" })`Value`)}
        selected={draft.sourceId === null}
        disabled={disabled}
        onPress={() => pick(null)}
      />
      {sources.map((source) => (
        <ChoiceRow
          key={source.id}
          title={source.label}
          selected={source.id === draft.sourceId}
          disabled={disabled}
          onPress={() => pick(source.id)}
        />
      ))}
    </GroupedSection>
  );
}

function ValueRow(props: {
  readonly draft: SecretSettingDraft;
  readonly sources: ReadonlyArray<SecretRequestSource>;
  readonly secret: boolean;
  readonly stored: boolean;
  readonly placeholder?: string | undefined;
  readonly saving: boolean;
  readonly onChange: (draft: SecretSettingDraft) => void;
}) {
  const m = useMessages();
  const { draft } = props;
  const source = props.sources.find((candidate) => candidate.id === draft.sourceId);
  const placeholder = source ? source.referencePlaceholder : props.placeholder;
  const typed = draft.sourceId === null;
  return (
    <FieldRow
      key={draft.sourceId ?? "value"}
      label={
        typed
          ? m(msg("Value"))
          : m(msg({ context: "points at a value in a secret provider" })`Reference`)
      }
      {...(placeholder === undefined ? {} : { placeholder })}
      defaultValue={draft.text}
      verbatim
      secret={props.secret && typed}
      stored={props.stored && typed}
      disabled={props.saving}
      onChange={(text) => props.onChange({ ...draft, text })}
    />
  );
}

/** Where a secret comes from and its value. Sections are direct children of a page. */
export function secretValueSections(
  m: MessageResolver,
  props: {
    readonly setting: Pick<
      ProviderSecretSetting,
      "label" | "description" | "placeholder" | "secret" | "stored"
    >;
    /** Names the value where the page around it doesn't. */
    readonly title?: string;
    readonly draft: SecretSettingDraft;
    readonly sources: ReadonlyArray<SecretRequestSource>;
    readonly problem: string | undefined;
    readonly saving: boolean;
    readonly onChange: (draft: SecretSettingDraft) => void;
  },
): ReadonlyArray<ReactNode> {
  const { setting, draft, sources, saving, onChange } = props;
  return [
    sources.length === 0 ? null : (
      <SourceSection
        key="source"
        draft={draft}
        sources={sources}
        disabled={saving}
        onChange={onChange}
      />
    ),
    <GroupedSection
      key="value"
      {...(props.title === undefined ? {} : { title: props.title })}
      problem={props.problem}
      {...footerOf(setting.description)}
    >
      <ValueRow
        draft={draft}
        sources={sources}
        secret={setting.secret}
        stored={setting.stored}
        placeholder={setting.placeholder}
        saving={saving}
        onChange={onChange}
      />
    </GroupedSection>,
  ];
}

/** Asks the server to resolve the saved reference, so a typo shows here and not at provider start. */
function SecretCheckSection(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly secret: SecretReference;
}) {
  const m = useMessages();
  const { environmentId } = props;
  const canCheck = useAtomValue(serverEnvironment.checkSecretSource.permissionAtom(environmentId));
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<{
    readonly resolved: boolean;
    readonly text: string;
  } | null>(null);
  const check = async () => {
    setChecking(true);
    setResult(null);
    const response = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.checkSecretSource,
      { environmentId, input: { source: props.secret } },
      { reportFailure: false, reportDefect: false },
    );
    setChecking(false);
    setResult(
      response._tag !== "Success"
        ? { resolved: false, text: m(msg("Could not reach the server")) }
        : response.value._tag === "Resolved"
          ? { resolved: true, text: m(msg("Secret resolved")) }
          : { resolved: false, text: response.value.detail },
    );
  };
  return (
    <GroupedSection
      problem={result?.resolved === false ? result.text : undefined}
      footer={
        !canCheck
          ? m(msg("You cannot check secrets on this environment"))
          : result?.resolved
            ? result.text
            : m(msg("Check that the secret resolves"))
      }
    >
      <ActionRow
        icon="arrow.clockwise"
        title={m(msg`Check ${{ label: props.label }}`)}
        busy={checking}
        busyTitle={m(msg("Checking the secret"))}
        disabled={!canCheck}
        onPress={() => void check()}
      />
    </GroupedSection>
  );
}

const canCheckSecrets = ({ serverConfig }: SettingsTarget) =>
  serverConfig.environment.capabilities.secretSourceCheck === true;

/** One secret of the provider, such as its API key, as a sheet over its page. */
export function ProviderSecretScreen() {
  const { environmentId, instanceId, settingId } = useRoute()
    .params as SettingsRoutes["ProviderSecret"];
  const [opened] = useState(() => {
    const editor = readProviderEditor(environmentId, instanceId);
    const setting =
      editor && providerSecretSettings(editor.description).find(({ id }) => id === settingId);
    return editor && setting ? { environment: editor.environment, setting } : null;
  });
  return opened === null ? (
    <SettingsPage>{null}</SettingsPage>
  ) : (
    <SecretForm {...opened} instanceId={instanceId} />
  );
}

function SecretForm(props: {
  readonly environment: SettingsTarget;
  readonly instanceId: ProviderInstanceId;
  readonly setting: ProviderSecretSetting;
}) {
  const m = useMessages();
  const { environment, setting } = props;
  const { label, saved } = setting;
  const { environmentId } = environment;
  const [draft, setDraft] = useState(() => providerSecretDraft(setting));
  const { saving, problem, setProblem, submit } = useFormSave(environmentId, props.instanceId);
  const sources = setting.acceptsReference
    ? settingSecretSources(environment.serverConfig, saved, m)
    : [];
  const change = (next: SecretSettingDraft) => {
    setDraft(next);
    setProblem(null);
  };
  /** The setting as saved now, which can differ from when the form opened. */
  const settle =
    (run: (latest: ProviderSecretSetting) => Settled) =>
    (description: ProviderInstanceDescription): Settled => {
      const latest = providerSecretSettings(description).find(({ id }) => id === setting.id);
      return latest === undefined
        ? { problem: m(msg("This provider no longer has this setting.")) }
        : run(latest);
    };
  return (
    <FormPage
      title={label}
      saving={saving}
      onSave={() =>
        void submit(settle((latest) => settleProviderSecret(latest, draft, sources, m)))
      }
    >
      {secretValueSections(m, { setting, draft, sources, problem, saving, onChange: change })}
      {isSecretReference(saved) && canCheckSecrets(environment) ? (
        <SecretCheckSection
          key="check"
          environmentId={environmentId}
          label={label}
          secret={saved}
        />
      ) : null}
      {setting.stored || saved ? (
        <GroupedSection key="clear">
          <ActionRow
            icon="trash"
            destructive
            title={m(msg`Clear ${{ field: label }}`)}
            disabled={saving}
            onPress={() => void submit(settle((latest) => ({ next: latest.save("") })))}
          />
        </GroupedSection>
      ) : null}
    </FormPage>
  );
}

/** Where a variable's value comes from, its name and the value, as direct children of a page. */
export function providerVariableSections(
  m: MessageResolver,
  props: {
    readonly original: ProviderInstanceEnvironmentVariable | null;
    readonly form: ProviderVariableForm;
    readonly sources: ReadonlyArray<SecretRequestSource>;
    readonly problem: string | undefined;
    readonly saving: boolean;
    readonly onChange: (patch: Partial<ProviderVariableForm>) => void;
  },
): ReadonlyArray<ReactNode> {
  const { original, form, sources, problem, saving, onChange } = props;
  const keepsStored = keepsStoredVariable(original, form);
  return [
    sources.length === 0 ? null : (
      <SourceSection
        key="source"
        draft={form.value}
        sources={sources}
        disabled={saving}
        onChange={(value) => onChange({ value })}
      />
    ),
    <GroupedSection
      key="variable"
      separated
      problem={problem}
      footer={
        original?.valueRedacted
          ? m(
              msg(
                "Sensitive values are stored separately and never returned to the app. Enter a new value to rename a saved one or make it plain text.",
              ),
            )
          : m(msg("Sensitive values are stored separately and never returned to the app."))
      }
    >
      <FieldRow
        key="name"
        label={m(msg("Name"))}
        placeholder={ENVIRONMENT_VARIABLE_NAME_PLACEHOLDER}
        defaultValue={form.name}
        verbatim
        disabled={saving || keepsStored}
        onChange={(name) => onChange({ name })}
      />
      <ValueRow
        key="value"
        draft={form.value}
        sources={sources}
        secret={form.sensitive}
        stored={keepsStored}
        saving={saving}
        onChange={(value) => onChange({ value })}
      />
      {form.value.sourceId === null ? (
        <ToggleRow
          key="sensitive"
          title={m(msg({ context: "an environment variable whose value is a secret" })`Sensitive`)}
          value={form.sensitive}
          disabled={saving || keepsStored}
          onChange={(sensitive) => onChange({ sensitive })}
        />
      ) : null}
    </GroupedSection>,
  ];
}

/** Adds an environment variable, or edits the one called `name`, as a sheet over the page. */
export function ProviderVariableScreen() {
  const { environmentId, instanceId, name } = useRoute()
    .params as SettingsRoutes["ProviderVariable"];
  const [editor] = useState(() => readProviderEditor(environmentId, instanceId) ?? null);
  return editor === null ? (
    <SettingsPage>{null}</SettingsPage>
  ) : (
    <VariableForm
      environment={editor.environment}
      description={editor.description}
      instanceId={instanceId}
      name={name}
    />
  );
}

function VariableForm(props: {
  readonly environment: SettingsTarget;
  readonly description: ProviderInstanceDescription;
  readonly instanceId: ProviderInstanceId;
  readonly name: string | null;
}) {
  const m = useMessages();
  const { environment } = props;
  const { environmentId } = environment;
  // As it was opened, so a change made elsewhere is noticed on Save and not silently edited.
  const original =
    props.description.environment.find((variable) => variable.name === props.name) ?? null;
  const [form, setForm] = useState(() => providerVariableForm(original));
  const { saving, problem, setProblem, submit } = useFormSave(environmentId, props.instanceId);
  const sources = form.sensitive
    ? settingSecretSources(environment.serverConfig, original?.value, m)
    : [];
  const change = (patch: Partial<typeof form>) => {
    setForm((current) => ({ ...current, ...patch }));
    setProblem(null);
  };
  return (
    <FormPage
      title={original === null ? m(msg("Add variable")) : m(msg("Environment variable"))}
      saving={saving}
      onSave={() =>
        void submit((latest) => settleProviderVariable(latest, original, form, sources, m))
      }
    >
      {providerVariableSections(m, {
        original,
        form,
        sources,
        problem,
        saving,
        onChange: change,
      })}
      {original !== null && isSecretReference(original.value) && canCheckSecrets(environment) ? (
        <SecretCheckSection
          key="check"
          environmentId={environmentId}
          label={original.name}
          secret={original.value}
        />
      ) : null}
      {original === null ? null : (
        <GroupedSection key="remove">
          <ActionRow
            icon="trash"
            destructive
            title={m(msg("Remove variable"))}
            disabled={saving}
            onPress={() =>
              void submit((latest) => ({ next: withoutProviderVariable(latest, original.name) }))
            }
          />
        </GroupedSection>
      )}
    </FormPage>
  );
}
