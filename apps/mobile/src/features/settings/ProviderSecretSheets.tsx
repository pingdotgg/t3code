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
import {
  isSecretReference,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
  type SecretReference,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Keyboard } from "react-native";

import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { Sheet } from "../../components/ui/Sheet";
import { SheetFormScrollView } from "../../components/ui/SheetFormScrollView";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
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
  const pick = (sourceId: SecretSettingDraft["sourceId"]) => {
    if (sourceId !== draft.sourceId) props.onChange({ sourceId, text: "" });
  };
  return (
    <ListSection title={gt("Source", { $context: "where a secret value comes from" })} separated>
      <ListChoiceRow
        label={gt("Value", { $context: "secret source: a value typed in directly" })}
        selected={draft.sourceId === null}
        disabled={disabled}
        onPress={() => pick(null)}
      />
      {sources.map((source) => (
        <ListChoiceRow
          key={source.id}
          label={source.label}
          selected={source.id === draft.sourceId}
          disabled={disabled}
          onPress={() => pick(source.id)}
        />
      ))}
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
          ? gt("Value")
          : gt("Reference", { $context: "points at a value in a secret provider" })
      }
      accessibilityLabel={
        draft.sourceId === null
          ? gt("Value of {name}", { name })
          : gt("{label} reference", { label: name })
      }
      keyboard="verbatim"
      secret={props.secret && draft.sourceId === null}
      stored={props.stored && draft.sourceId === null}
      placeholder={source ? source.referencePlaceholder : props.placeholder}
      value={draft.text}
      saving={props.saving}
      disabled={props.saving}
      onChangeText={(text) => props.onChange({ ...draft, text })}
    />
  );
}

/** Asks the server to resolve the saved reference, so a typo shows here and not at provider start. */
function SecretCheckSection(props: {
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
          ? gt("You cannot check secrets on this environment")
          : result?.resolved
            ? result.text
            : gt("Check that the secret resolves")
      }
    >
      <ListActionRow
        icon="arrow.clockwise"
        label={gt("Check {label}", { label: props.label })}
        disabled={!canCheck}
        loading={checking}
        onPress={() => {
          setChecking(true);
          setResult(null);
          void checkSecret({ environmentId, input: { source: props.secret } }).then((response) => {
            setChecking(false);
            setResult(
              response._tag !== "Success"
                ? { resolved: false, text: gt("Could not reach the server") }
                : response.value._tag === "Resolved"
                  ? { resolved: true, text: gt("Secret resolved") }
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
  readonly onChange: (draft: SecretSettingDraft) => void;
}) {
  const { setting, draft, sources, saving, onChange } = props;
  return (
    <>
      <SourceSection draft={draft} sources={sources} disabled={saving} onChange={onChange} />
      <ListSection title={props.title} problem={props.problem} footer={setting.description}>
        <ValueRow
          name={setting.label}
          draft={draft}
          sources={sources}
          secret={setting.secret}
          stored={setting.stored}
          placeholder={setting.placeholder}
          saving={saving}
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
  /** What an earlier sheet was left with when its connection dropped. */
  readonly typed: SecretSettingDraft | undefined;
  readonly onType: (draft: SecretSettingDraft) => void;
  readonly onSave: Save;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environment, setting } = props;
  const { label, saved } = setting;
  const [draft, setDraft] = useState(() => props.typed ?? providerSecretDraft(setting));
  const { saving, problem, setProblem, submit } = useFormSave(props.onSave, props.onClose);
  const sources = setting.acceptsReference
    ? settingSecretSources(environment.serverConfig, saved, m)
    : [];
  const change = (next: SecretSettingDraft) => {
    setDraft(next);
    props.onType(next);
    setProblem(null);
  };
  return (
    <Sheet
      title={label}
      dismissDisabled={saving}
      confirm={{
        label: gt("Save"),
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
              label={gt("Clear {field}", { field: label })}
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
            ? gt(
                "Sensitive values are stored separately and never returned to the app. Enter a new value to rename a saved one or make it plain text.",
              )
            : gt("Sensitive values are stored separately and never returned to the app.")
        }
      >
        <ListInputRow
          label={gt("Name")}
          accessibilityLabel={gt("Variable name")}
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
          onChange={(value) => onChange({ value })}
        />
        {form.value.sourceId === null ? (
          <ListToggleRow
            label={gt("Sensitive", { $context: "an environment variable whose value is a secret" })}
            value={form.sensitive}
            disabled={saving || keepsStored}
            onValueChange={(sensitive) => onChange({ sensitive })}
          />
        ) : null}
      </ListSection>
    </>
  );
}

export interface TypedVariable {
  readonly original: ProviderInstanceEnvironmentVariable | null;
  readonly form: ProviderVariableForm;
}

/** Adds an environment variable, or edits the one called `name`. */
export function ProviderVariableSheet(props: {
  readonly environment: SettingsTarget;
  readonly description: ProviderInstanceDescription;
  readonly name: string | null;
  /** What an earlier sheet was left with when its connection dropped. */
  readonly typed: TypedVariable | undefined;
  readonly onType: (typed: TypedVariable) => void;
  readonly onSave: Save;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environment, description, name, typed } = props;
  // As it was opened, so a change made elsewhere is noticed on Save and not silently edited.
  const [original] = useState(() =>
    typed === undefined
      ? (description.environment.find((variable) => variable.name === name) ?? null)
      : typed.original,
  );
  const [form, setForm] = useState(() => typed?.form ?? providerVariableForm(original));
  const { saving, problem, setProblem, submit } = useFormSave(props.onSave, props.onClose);
  const sources = form.sensitive
    ? settingSecretSources(environment.serverConfig, original?.value, m)
    : [];
  const change = (patch: Partial<typeof form>) => {
    const next = { ...form, ...patch };
    setForm(next);
    props.onType({ original, form: next });
    setProblem(null);
  };
  return (
    <Sheet
      title={original === null ? gt("Add variable") : gt("Environment variable")}
      fullHeight
      dismissDisabled={saving}
      confirm={{
        label: gt("Save"),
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
              label={gt("Remove variable")}
              disabled={saving}
              onPress={() => void submit(withoutProviderVariable(description, original.name))}
            />
          </ListSection>
        ) : null}
      </SheetFormScrollView>
    </Sheet>
  );
}
