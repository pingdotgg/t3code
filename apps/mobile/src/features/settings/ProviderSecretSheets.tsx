import { useAtomValue } from "@effect/atom-react";
import { ENVIRONMENT_VARIABLE_NAME_PLACEHOLDER } from "@t3tools/client-runtime/provider-environment-variables";
import type { ProviderInstanceDescription } from "@t3tools/client-runtime/provider-instance-settings";
import {
  keepsStoredVariable,
  providerSecretDraft,
  type ProviderSecretSetting,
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
import type {
  ProviderInstanceConfig,
  ProviderInstanceEnvironmentVariable,
} from "@t3tools/contracts/providerInstance";
import type { SecretReference } from "@t3tools/contracts/secretReference";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Keyboard } from "react-native";

import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { Sheet } from "../../components/ui/Sheet";
import { SheetFormScrollView } from "../../components/ui/SheetFormScrollView";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import type { SettingsTarget } from "./settings-environment-filter";
import type { useProviderInstanceEditor } from "./useProviderInstanceEditor";

type Save = ReturnType<typeof useProviderInstanceEditor>["save"];

/** A form's save: closes it once saved, and otherwise shows why under the value. */
function useFormSave(save: Save, onClose: () => void) {
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  return {
    saving,
    problem: problem ?? undefined,
    setProblem,
    submit: async (next: ProviderInstanceConfig) => {
      if (saving) return;
      Keyboard.dismiss();
      setSaving(true);
      setProblem(null);
      const { saved, error } = await save(next);
      setSaving(false);
      if (saved) onClose();
      else setProblem(error);
    },
  };
}

/** No secret provider has this id: theirs have no colon. */
const TYPED_SOURCE = ":typed";

/** Where the value comes from: typed here, or a secret provider the environment has set up. */
function SourceSection(props: {
  readonly draft: SecretSettingDraft;
  readonly sources: ReadonlyArray<SecretRequestSource>;
  readonly disabled: boolean;
  readonly onChange: (draft: SecretSettingDraft) => void;
}) {
  const gt = useGT();
  const { draft, sources, disabled } = props;
  if (sources.length === 0) return null;
  const typed = gt({ context: "secret source: a value typed in directly" })`Value`;
  const options = [
    { id: TYPED_SOURCE, title: typed },
    ...sources.map((source) => ({ id: source.id as string, title: source.label })),
  ];
  const selected = draft.sourceId ?? TYPED_SOURCE;
  return (
    <ListSection>
      <SettingsSelectRow
        label={gt({ context: "where a secret value comes from" })`Source`}
        value={options.find(({ id }) => id === selected)?.title ?? selected}
        disabled={disabled}
        actions={options.map((option) => ({
          ...option,
          state: option.id === selected ? "on" : "off",
        }))}
        onSelect={(id) => {
          const sourceId = sources.find((source) => source.id === id)?.id ?? null;
          if (sourceId !== draft.sourceId) props.onChange({ sourceId, text: "" });
        }}
      />
    </ListSection>
  );
}

function ValueRow(props: {
  readonly name: string;
  readonly draft: SecretSettingDraft;
  readonly sources: ReadonlyArray<SecretRequestSource>;
  readonly secret: boolean;
  readonly stored: boolean;
  readonly placeholder?: string | undefined;
  readonly saving: boolean;
  readonly disabled: boolean;
  readonly onChange: (draft: SecretSettingDraft) => void;
}) {
  const gt = useGT();
  const { draft, name } = props;
  const source = props.sources.find((candidate) => candidate.id === draft.sourceId);
  return (
    <ListInputRow
      key={draft.sourceId ?? "value"}
      label={
        draft.sourceId === null
          ? gt`Value`
          : gt({ context: "points at a value in a secret provider" })`Reference`
      }
      accessibilityLabel={
        draft.sourceId === null ? gt`Value of ${{ name }}` : gt`${{ label: name }} reference`
      }
      keyboard="verbatim"
      secret={props.secret && draft.sourceId === null}
      stored={props.stored && draft.sourceId === null}
      placeholder={source ? source.referencePlaceholder : props.placeholder}
      value={draft.text}
      saving={props.saving}
      disabled={props.disabled}
      onChangeText={(text) => props.onChange({ ...draft, text })}
    />
  );
}

/** Asks the server to resolve the saved reference, so a typo shows here and not at provider start. */
export function SecretCheckSection(props: {
  readonly environment: SettingsTarget;
  readonly label: string;
  readonly secret: SecretReference;
}) {
  const gt = useGT();
  const { environmentId, serverConfig } = props.environment;
  const canCheck = useAtomValue(serverEnvironment.checkSecretSource.permissionAtom(environmentId));
  const checkSecret = useAtomCommand(serverEnvironment.checkSecretSource, {
    reportFailure: false,
    reportDefect: false,
  });
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<{
    readonly resolved: boolean;
    readonly text: string;
  } | null>(null);
  if (serverConfig.environment.capabilities.secretSourceCheck !== true) return null;
  return (
    <ListSection
      problem={result?.resolved === false ? result.text : undefined}
      footer={
        !canCheck
          ? gt`You cannot check secrets on this environment`
          : result?.resolved
            ? result.text
            : gt`Check that the secret resolves`
      }
    >
      <ListActionRow
        icon="arrow.clockwise"
        label={gt`Check ${{ label: props.label }}`}
        disabled={!canCheck}
        loading={checking}
        onPress={() => {
          setChecking(true);
          setResult(null);
          void checkSecret({ environmentId, input: { source: props.secret } }).then((response) => {
            setChecking(false);
            setResult(
              response._tag !== "Success"
                ? { resolved: false, text: gt`Could not reach the server` }
                : response.value._tag === "Resolved"
                  ? { resolved: true, text: gt`Secret resolved` }
                  : { resolved: false, text: response.value.detail },
            );
          });
        }}
      />
    </ListSection>
  );
}

/** Where a secret comes from and its value. */
export function SecretValueSections(props: {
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
  /** Follows `saving`, unless the form around it already takes no edits meanwhile. */
  readonly disabled?: boolean;
  readonly onChange: (draft: SecretSettingDraft) => void;
}) {
  const { setting, draft, sources, saving, onChange } = props;
  const disabled = props.disabled ?? saving;
  return (
    <>
      <SourceSection draft={draft} sources={sources} disabled={disabled} onChange={onChange} />
      <ListSection title={props.title} problem={props.problem} footer={setting.description}>
        <ValueRow
          name={setting.label}
          draft={draft}
          sources={sources}
          secret={setting.secret}
          stored={setting.stored}
          placeholder={setting.placeholder}
          saving={saving}
          disabled={disabled}
          onChange={onChange}
        />
      </ListSection>
    </>
  );
}

/** One secret of the provider, such as its API key. */
export function ProviderSecretSheet(props: {
  readonly environment: SettingsTarget;
  readonly setting: ProviderSecretSetting;
  readonly onSave: Save;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environment, setting } = props;
  const { label, saved } = setting;
  const [draft, setDraft] = useState(() => providerSecretDraft(setting));
  const { saving, problem, setProblem, submit } = useFormSave(props.onSave, props.onClose);
  const sources = setting.acceptsReference
    ? settingSecretSources(environment.serverConfig, saved, m)
    : [];
  const change = (next: SecretSettingDraft) => {
    setDraft(next);
    setProblem(null);
  };
  return (
    <Sheet
      title={label}
      dismissDisabled={saving}
      confirm={{
        label: gt`Save`,
        loading: saving,
        onPress: () => {
          const settled = settleProviderSecret(setting, draft, sources, m);
          if ("problem" in settled) setProblem(settled.problem);
          else if (settled.next === null) props.onClose();
          else void submit(settled.next);
        },
      }}
      onClose={props.onClose}
    >
      <SheetFormScrollView>
        <SecretValueSections
          setting={setting}
          draft={draft}
          sources={sources}
          problem={problem}
          saving={saving}
          onChange={change}
        />
        {isSecretReference(saved) ? (
          <SecretCheckSection environment={environment} label={label} secret={saved} />
        ) : null}
        {setting.stored || saved ? (
          <ListSection>
            <ListActionRow
              icon="trash"
              tone="danger"
              label={gt`Clear ${{ field: label }}`}
              disabled={saving}
              onPress={() => void submit(setting.save(""))}
            />
          </ListSection>
        ) : null}
      </SheetFormScrollView>
    </Sheet>
  );
}

/** Where a variable's value comes from, its name and the value. */
export function ProviderVariableSections(props: {
  readonly original: ProviderInstanceEnvironmentVariable | null;
  readonly form: ProviderVariableForm;
  readonly sources: ReadonlyArray<SecretRequestSource>;
  readonly problem: string | undefined;
  readonly saving: boolean;
  readonly onChange: (patch: Partial<ProviderVariableForm>) => void;
}) {
  const gt = useGT();
  const { original, form, sources, problem, saving, onChange } = props;
  const keepsStored = keepsStoredVariable(original, form);
  return (
    <>
      <SourceSection
        draft={form.value}
        sources={sources}
        disabled={saving}
        onChange={(value) => onChange({ value })}
      />
      <ListSection
        separated
        problem={problem}
        footer={
          original?.valueRedacted
            ? gt`To rename a saved secret or make it plain text, enter its value again.`
            : undefined
        }
      >
        <ListInputRow
          label={gt`Name`}
          accessibilityLabel={gt`Variable name`}
          value={form.name}
          keyboard="verbatim"
          placeholder={ENVIRONMENT_VARIABLE_NAME_PLACEHOLDER}
          disabled={saving || keepsStored}
          onChangeText={(next) => onChange({ name: next })}
        />
        <ValueRow
          name={form.name}
          draft={form.value}
          sources={sources}
          secret={form.sensitive}
          stored={keepsStored}
          saving={saving}
          disabled={saving}
          onChange={(value) => onChange({ value })}
        />
        {form.value.sourceId === null ? (
          <ListToggleRow
            label={gt({ context: "an environment variable whose value is a secret" })`Sensitive`}
            value={form.sensitive}
            disabled={saving || keepsStored}
            onValueChange={(sensitive) => onChange({ sensitive })}
          />
        ) : null}
      </ListSection>
    </>
  );
}

/** Adds an environment variable, or edits the one called `name`. */
export function ProviderVariableSheet(props: {
  readonly environment: SettingsTarget;
  readonly description: ProviderInstanceDescription;
  readonly name: string | null;
  readonly onSave: Save;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environment, description, name } = props;
  // As it was opened, so a change made elsewhere is noticed on Save and not silently edited.
  const [original] = useState(
    () => description.environment.find((variable) => variable.name === name) ?? null,
  );
  const [form, setForm] = useState(() => providerVariableForm(original));
  const { saving, problem, setProblem, submit } = useFormSave(props.onSave, props.onClose);
  const sources = form.sensitive
    ? settingSecretSources(environment.serverConfig, original?.value, m)
    : [];
  const change = (patch: Partial<typeof form>) => {
    setForm((current) => ({ ...current, ...patch }));
    setProblem(null);
  };
  return (
    <Sheet
      title={original === null ? gt`Add variable` : gt`Environment variable`}
      fullHeight
      dismissDisabled={saving}
      confirm={{
        label: gt`Save`,
        loading: saving,
        onPress: () => {
          const settled = settleProviderVariable(description, original, form, sources, m);
          if ("problem" in settled) setProblem(settled.problem);
          else void submit(settled.next);
        },
      }}
      onClose={props.onClose}
    >
      <SheetFormScrollView>
        <ProviderVariableSections
          original={original}
          form={form}
          sources={sources}
          problem={problem}
          saving={saving}
          onChange={change}
        />
        {original !== null && isSecretReference(original.value) ? (
          <SecretCheckSection
            environment={environment}
            label={original.name}
            secret={original.value}
          />
        ) : null}
        {original !== null ? (
          <ListSection>
            <ListActionRow
              icon="trash"
              tone="danger"
              label={gt`Remove variable`}
              disabled={saving}
              onPress={() => void submit(withoutProviderVariable(description, original.name))}
            />
          </ListSection>
        ) : null}
      </SheetFormScrollView>
    </Sheet>
  );
}
