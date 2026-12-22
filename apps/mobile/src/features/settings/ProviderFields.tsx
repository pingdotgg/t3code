import {
  editProviderEnvironmentVariable,
  ENVIRONMENT_VARIABLE_NAME_PLACEHOLDER,
  environmentVariableIssueText,
  nextProviderEnvironmentWithFieldSecret,
  nextProviderEnvironmentWithFieldValue,
} from "@t3tools/client-runtime/provider-environment-variables";
import {
  type ProviderInstanceDescription,
  withProviderConfig,
  withProviderEnvironment,
} from "@t3tools/client-runtime/provider-instance-settings";
import {
  configuredCommandArgs,
  nextProviderConfigWithFieldValue,
  type ProviderSettingsFieldModel,
  readProviderConfigBoolean,
  readProviderConfigString,
  readSelectValue,
} from "@t3tools/client-runtime/provider-settings-form";
import {
  isBlankSecretDraft,
  secretSettingDraft,
  secretSettingDraftValue,
  settingSecretSources,
  type SecretRequestSource,
  type SecretSettingDraft,
} from "@t3tools/client-runtime/secret-request";
import {
  isSecretReference,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
  type SecretReference,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Chip } from "../../components/ui/Chip";
import { ControlPill } from "../../components/ui/ControlPill";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { SecretTextInput } from "../../components/ui/SecretTextInput";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import type { SettingsTarget } from "./settings-environment-filter";

const HIDDEN_VALUE = "••••••••";

export interface ProviderFieldsProps {
  readonly environment: SettingsTarget;
  readonly description: ProviderInstanceDescription;
  readonly disabled: boolean;
  readonly onSave: (next: ProviderInstanceConfig) => Promise<boolean>;
}

/** The value itself, or a reference to it once the environment has a secret provider. */
function SecretValueInput(props: {
  readonly label: string;
  readonly placeholder: string;
  readonly draft: SecretSettingDraft;
  readonly sources: ReadonlyArray<SecretRequestSource>;
  readonly secret: boolean;
  readonly disabled: boolean;
  readonly onChange: (draft: SecretSettingDraft) => void;
  readonly onSubmit: () => void;
}) {
  const gt = useGT();
  const { draft, sources } = props;
  const source = sources.find((candidate) => candidate.id === draft.sourceId);
  return (
    <>
      {sources.length > 0 ? (
        <View className="flex-row flex-wrap gap-2">
          <Chip
            size="small"
            label={gt({ context: "secret source: a value typed in directly" })`Value`}
            selected={draft.sourceId === null}
            disabled={props.disabled}
            onPress={() => props.onChange({ sourceId: null, text: "" })}
          />
          {sources.map((candidate) => (
            <Chip
              key={candidate.id}
              size="small"
              label={candidate.label}
              selected={candidate.id === draft.sourceId}
              disabled={props.disabled}
              onPress={() => props.onChange({ sourceId: candidate.id, text: "" })}
            />
          ))}
        </View>
      ) : null}
      <SecretTextInput
        key={draft.sourceId ?? "value"}
        accessibilityLabel={source ? gt`${{ label: props.label }} reference` : props.label}
        placeholder={source ? source.referencePlaceholder : props.placeholder}
        secret={props.secret && source === undefined}
        value={draft.text}
        editable={!props.disabled}
        onChangeText={(text) => props.onChange({ ...draft, text })}
        onSubmitEditing={props.onSubmit}
      />
    </>
  );
}

function EditorActions(props: {
  readonly disabled: boolean;
  readonly saveDisabled?: boolean;
  readonly removeLabel?: string | undefined;
  readonly removeAccessibilityLabel?: string;
  readonly error: string | null;
  readonly onRemove?: () => void;
  readonly onCancel: () => void;
  readonly onSave: () => void;
}) {
  const gt = useGT();
  return (
    <>
      {props.error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {props.error}
        </Text>
      ) : null}
      <View className="flex-row flex-wrap justify-end gap-2">
        {props.removeLabel !== undefined && props.onRemove ? (
          <ControlPill
            variant="pill"
            label={props.removeLabel}
            accessibilityLabel={props.removeAccessibilityLabel}
            disabled={props.disabled}
            onPress={props.onRemove}
          />
        ) : null}
        <ControlPill
          variant="pill"
          label={gt`Cancel`}
          disabled={props.disabled}
          onPress={props.onCancel}
        />
        <ControlPill
          variant="primary"
          label={gt`Save`}
          disabled={props.disabled || props.saveDisabled === true}
          onPress={props.onSave}
        />
      </View>
    </>
  );
}

/** Asks the server to resolve the saved reference, so a typo shows here and not at provider start. */
function SecretCheckRow(props: {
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
    readonly secret: SecretReference;
    readonly text: string;
  } | null>(null);
  if (serverConfig.environment.capabilities.secretSourceCheck !== true) return null;
  const { secret } = props;
  const description = !canCheck
    ? gt`You cannot check secrets on this environment`
    : checking
      ? gt`Checking the secret`
      : result !== null &&
          result.secret.provider === secret.provider &&
          result.secret.reference === secret.reference
        ? result.text
        : gt`Check that the secret resolves`;
  return (
    <ListActionRow
      icon="arrow.clockwise"
      label={gt`Check ${{ label: props.label }}`}
      description={description}
      disabled={!canCheck}
      loading={checking}
      onPress={() => {
        setChecking(true);
        void checkSecret({ environmentId, input: { source: secret } }).then((response) => {
          setChecking(false);
          setResult({
            secret,
            text:
              response._tag !== "Success"
                ? gt`Could not reach the server`
                : response.value._tag === "Resolved"
                  ? gt`Secret resolved`
                  : response.value.detail,
          });
        });
      }}
    />
  );
}

/** A text or secret setting: a row with what is saved, which opens an editor under it. */
export function ProviderValueRow(props: {
  readonly environment: SettingsTarget;
  readonly label: string;
  readonly description?: string | undefined;
  readonly placeholder?: string | undefined;
  /** Never a stored secret: `hasStoredSecret` says one exists. */
  readonly saved: string | SecretReference | undefined;
  readonly hasStoredSecret?: boolean;
  readonly secret?: boolean;
  readonly acceptsReference?: boolean;
  readonly accepts?: ((value: string) => boolean) | undefined;
  readonly managedReason?: string | undefined;
  readonly disabled: boolean;
  readonly onSave: (value: string | SecretReference) => Promise<boolean>;
}) {
  const gt = useGT();
  const m = useMessages();
  const [draft, setDraft] = useState<SecretSettingDraft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { label, saved } = props;
  const secret = props.secret === true;
  const reference = isSecretReference(saved) ? saved : undefined;
  const text = typeof saved === "string" ? saved : "";
  const stored = props.hasStoredSecret === true || (secret && text !== "");
  const sources = props.acceptsReference
    ? settingSecretSources(props.environment.serverConfig, saved, m)
    : [];
  const detail = reference
    ? (sources.find((source) => source.id === reference.provider)?.label ?? reference.provider)
    : stored
      ? HIDDEN_VALUE
      : text || (secret ? gt`Not set` : props.placeholder);
  if (props.managedReason !== undefined) {
    return (
      <ListRowLayout label={label} description={props.managedReason} detail={detail} disabled />
    );
  }
  const close = () => {
    setDraft(null);
    setError(null);
  };
  const save = (value: string | SecretReference) => {
    void props.onSave(value).then((done) => {
      if (done) close();
    });
  };
  const submit = () => {
    if (draft === null || props.disabled) return;
    const value = secretSettingDraftValue(draft, sources);
    if (value === undefined) {
      setError(
        sources.find((source) => source.id === draft.sourceId)?.invalidReferenceMessage ??
          gt`Enter a valid secret reference.`,
      );
      return;
    }
    // An empty secret field keeps the stored one; Clear removes it.
    if (secret && isBlankSecretDraft(draft)) return close();
    if (typeof value === "string" && value.trim() !== "" && props.accepts?.(value) === false) {
      setError(gt`Enter a valid value. It was not saved.`);
      return;
    }
    save(value);
  };
  return (
    <View>
      <ListActionRow
        label={label}
        description={props.description}
        detail={detail}
        disabled={props.disabled}
        onPress={() => {
          if (draft !== null) close();
          else setDraft(secret ? secretSettingDraft(saved) : { sourceId: null, text });
        }}
      />
      {draft !== null ? (
        <View className="gap-3 px-4 pb-4">
          <SecretValueInput
            label={label}
            placeholder={
              stored
                ? gt`Stored secret, enter a new value to replace`
                : (props.placeholder ?? gt`Not set`)
            }
            draft={draft}
            sources={sources}
            secret={secret}
            disabled={props.disabled}
            onChange={(next) => {
              setDraft(next);
              setError(null);
            }}
            onSubmit={submit}
          />
          <EditorActions
            disabled={props.disabled}
            error={error}
            removeLabel={
              secret && (stored || reference)
                ? gt({ context: "verb, remove a saved value" })`Clear`
                : undefined
            }
            removeAccessibilityLabel={gt`Clear ${{ field: label }}`}
            onRemove={() => save("")}
            onCancel={close}
            onSave={submit}
          />
        </View>
      ) : null}
      {reference ? (
        <SecretCheckRow environment={props.environment} label={label} secret={reference} />
      ) : null}
    </View>
  );
}

function ProviderSelectRow(props: {
  readonly field: ProviderSettingsFieldModel;
  readonly config: unknown;
  readonly managedReason: string | undefined;
  readonly disabled: boolean;
  readonly onSelect: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const { field } = props;
  const options = field.options ?? [];
  const current = readSelectValue(props.config, field.key, options);
  const detail = options.find((option) => option.value === current)?.label ?? current;
  if (props.managedReason !== undefined) {
    return (
      <ListRowLayout
        label={field.label}
        description={props.managedReason}
        detail={detail}
        disabled
      />
    );
  }
  return (
    <View>
      <ListActionRow
        label={field.label}
        description={field.description}
        detail={detail}
        disabled={props.disabled}
        onPress={() => setOpen(!open)}
      />
      {open
        ? options.map((option) => (
            <ListChoiceRow
              key={option.value}
              label={option.label}
              separated
              selected={option.value === current}
              disabled={props.disabled}
              onPress={() => {
                setOpen(false);
                // The first option is the default, so choosing it clears the key.
                if (option.value !== current) {
                  props.onSelect(option.value === options[0]?.value ? "" : option.value);
                }
              }}
            />
          ))
        : null}
    </View>
  );
}

/** The driver's own settings, such as its binary path and home folder. */
export function ProviderConfigRows({
  environment,
  description,
  disabled,
  onSave,
}: ProviderFieldsProps) {
  const gt = useGT();
  const { instance, locks } = description;
  const saveField = (
    field: ProviderSettingsFieldModel,
    value: string | boolean | SecretReference,
  ) =>
    onSave(
      withProviderConfig(instance, nextProviderConfigWithFieldValue(instance.config, field, value)),
    );
  const args = description.hasCommandArguments ? configuredCommandArgs(instance.config) : null;
  const saveArguments = (commandArgs: ReadonlyArray<string>) =>
    onSave(
      withProviderConfig(instance, {
        ...(instance.config as Record<string, unknown> | undefined),
        commandArgs,
      }),
    );
  const argumentsReason = locks?.configKeys.has("commandArgs") ? locks.reason : undefined;
  return (
    <>
      {description.configFields.map((field) => {
        const managedReason = locks?.configKeys.has(field.key) ? locks.reason : undefined;
        if (field.control === "switch") {
          return (
            <SettingsSwitchRow
              key={field.key}
              label={field.label}
              subtitle={managedReason ?? field.description}
              value={readProviderConfigBoolean(
                instance.config,
                field.key,
                field.defaultBooleanValue,
              )}
              disabled={disabled || managedReason !== undefined}
              onValueChange={(value) => void saveField(field, value)}
            />
          );
        }
        if (field.control === "select") {
          return (
            <ProviderSelectRow
              key={field.key}
              field={field}
              config={instance.config}
              managedReason={managedReason}
              disabled={disabled}
              onSelect={(value) => void saveField(field, value)}
            />
          );
        }
        const reference = (instance.config as Record<string, unknown> | undefined)?.[field.key];
        const text = readProviderConfigString(instance.config, field.key);
        return (
          <ProviderValueRow
            key={field.key}
            environment={environment}
            label={field.label}
            description={field.description}
            placeholder={field.placeholder}
            saved={isSecretReference(reference) ? reference : field.secret ? undefined : text}
            hasStoredSecret={field.secret === true && text.length > 0}
            secret={field.secret === true}
            acceptsReference={field.acceptsSecretReference === true}
            accepts={field.accepts}
            managedReason={managedReason}
            disabled={disabled}
            onSave={(value) => saveField(field, value)}
          />
        );
      })}
      {args?.map((argument, index) => (
        <ProviderValueRow
          // oxlint-disable-next-line react/no-array-index-key -- arguments are positional and may repeat
          key={`${index}:${argument}`}
          environment={environment}
          label={gt`Argument ${{ number: index + 1 }}`}
          saved={argument}
          managedReason={argumentsReason}
          disabled={disabled}
          onSave={(value) =>
            saveArguments(
              value === ""
                ? args.filter((_, at) => at !== index)
                : args.map((current, at) => (at === index ? String(value) : current)),
            )
          }
        />
      ))}
      {args && argumentsReason === undefined ? (
        <ProviderValueRow
          key={`add-argument-${args.length}`}
          environment={environment}
          label={gt`Add argument`}
          description={gt`One literal argument per row, in launch order.`}
          saved=""
          disabled={disabled}
          onSave={(value) =>
            value === "" ? Promise.resolve(true) : saveArguments([...args, String(value)])
          }
        />
      ) : null}
    </>
  );
}

/** Variables the driver names itself, such as an API key. */
export function ProviderEnvironmentFieldRows({
  environment,
  description,
  disabled,
  onSave,
}: ProviderFieldsProps) {
  const { instance, locks } = description;
  return description.environmentFields.map((field) => {
    const variable = instance.environment?.find((candidate) => candidate.name === field.name);
    const secret = field.sensitive !== false;
    return (
      <ProviderValueRow
        key={field.name}
        environment={environment}
        label={field.label}
        description={field.description}
        placeholder={field.placeholder}
        saved={variable?.valueRedacted ? undefined : variable?.value}
        hasStoredSecret={variable?.valueRedacted === true}
        secret={secret}
        acceptsReference={secret}
        managedReason={
          locks?.wholeEnvironment || locks?.environmentNames.has(field.name)
            ? locks.reason
            : undefined
        }
        disabled={disabled}
        onSave={(value) =>
          onSave(
            withProviderEnvironment(
              instance,
              typeof value === "string"
                ? nextProviderEnvironmentWithFieldValue(instance.environment, field, value)
                : nextProviderEnvironmentWithFieldSecret(instance.environment, field, value),
            ),
          )
        }
      />
    );
  });
}

export function ProviderEnvironmentSection({
  environment,
  description,
  disabled: pageDisabled,
  onSave,
}: ProviderFieldsProps) {
  const gt = useGT();
  const { locks } = description;
  const variables = description.environment;
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const disabled = pageDisabled || locks?.wholeEnvironment === true;
  const editor = (original: ProviderInstanceEnvironmentVariable | null) => (
    <EnvironmentVariableForm
      environment={environment}
      description={description}
      original={original}
      disabled={disabled}
      onSave={onSave}
      onClose={() => setEditing(null)}
    />
  );
  return (
    <SettingsSection
      title={gt`Environment`}
      footer={
        locks?.wholeEnvironment
          ? locks.reason
          : variables.some((variable) => variable.valueRedacted === true)
            ? gt`Sensitive values are stored separately and never returned to the app. Enter a new value to rename a saved one or make it plain text.`
            : gt`Sensitive values are stored separately and never returned to the app.`
      }
    >
      {variables.map((variable, index) => {
        if (locks?.environmentNames.has(variable.name)) {
          return (
            <ListRowLayout
              key={variable.name}
              label={variable.name}
              description={locks.reason}
              disabled
            />
          );
        }
        const id = `variable:${index}:${variable.name}`;
        return (
          <View key={id}>
            <ListActionRow
              icon={variable.sensitive ? "lock" : undefined}
              label={variable.name}
              detail={
                isSecretReference(variable.value)
                  ? variable.value.reference
                  : variable.sensitive
                    ? HIDDEN_VALUE
                    : variable.value
              }
              disabled={disabled}
              onPress={() => setEditing(editing === id ? null : id)}
            />
            {editing === id ? editor(variable) : null}
          </View>
        );
      })}
      <ListActionRow
        icon="plus"
        label={gt`Add variable`}
        description={gt`API keys, base URLs, and other per-instance CLI settings.`}
        disabled={disabled}
        onPress={() => setEditing(editing === "new" ? null : "new")}
      />
      {editing === "new" ? editor(null) : null}
    </SettingsSection>
  );
}

function EnvironmentVariableForm(
  props: ProviderFieldsProps & {
    readonly original: ProviderInstanceEnvironmentVariable | null;
    readonly onClose: () => void;
  },
) {
  const gt = useGT();
  const m = useMessages();
  const { description, disabled, original } = props;
  const [name, setName] = useState(original?.name ?? "");
  const [sensitive, setSensitive] = useState(original?.sensitive ?? true);
  const [draft, setDraft] = useState<SecretSettingDraft>(() =>
    original?.sensitive === false && typeof original.value === "string"
      ? { sourceId: null, text: original.value }
      : secretSettingDraft(original?.value),
  );
  const [error, setError] = useState<string | null>(null);
  const sources = sensitive
    ? settingSecretSources(props.environment.serverConfig, original?.value, m)
    : [];
  // The server only lets a stored secret be renamed or unlocked along with a new value.
  const keepsValue =
    original?.sensitive === true && typeof original.value === "string" && isBlankSecretDraft(draft);
  const keepsStored = keepsValue && original.valueRedacted === true;
  const managedNames = description.locks?.environmentNames;
  const save = () => {
    const value = keepsValue ? null : secretSettingDraftValue(draft, sources);
    if (value === undefined) {
      setError(
        sources.find((source) => source.id === draft.sourceId)?.invalidReferenceMessage ??
          gt`Enter a valid secret reference.`,
      );
      return;
    }
    const edited = editProviderEnvironmentVariable(
      description.environment,
      original,
      { name, sensitive, value },
      { fieldNames: description.environmentFieldNames, managedNames },
    );
    if ("issue" in edited) {
      setError(environmentVariableIssueText(edited.issue, description.locks?.reason, m));
      return;
    }
    void props.onSave(description.withEnvironment(edited.environment)).then((done) => {
      if (done) props.onClose();
    });
  };
  return (
    <View className="gap-3 px-4 pb-4">
      <SecretTextInput
        accessibilityLabel={gt`Variable name`}
        placeholder={ENVIRONMENT_VARIABLE_NAME_PLACEHOLDER}
        secret={false}
        value={name}
        editable={!disabled && !keepsStored}
        onChangeText={(next) => {
          setName(next);
          setError(null);
        }}
        onSubmitEditing={save}
      />
      <SecretValueInput
        label={gt`Variable value`}
        placeholder={
          original?.valueRedacted
            ? gt`Stored secret, enter a new value to replace`
            : gt({ context: "placeholder for an environment variable value" })`value`
        }
        draft={draft}
        sources={sources}
        secret={sensitive}
        disabled={disabled}
        onChange={(next) => {
          setDraft(next);
          setError(null);
        }}
        onSubmit={save}
      />
      {draft.sourceId === null ? (
        <View className="-mx-4">
          <SettingsSwitchRow
            label={gt({ context: "an environment variable whose value is a secret" })`Sensitive`}
            subtitle={sensitive ? gt`Sensitive, stored separately` : gt`Plain text`}
            value={sensitive}
            disabled={disabled || keepsStored}
            onValueChange={setSensitive}
          />
        </View>
      ) : null}
      {isSecretReference(original?.value) ? (
        <View className="-mx-4">
          <SecretCheckRow
            environment={props.environment}
            label={original.name}
            secret={original.value}
          />
        </View>
      ) : null}
      <EditorActions
        disabled={disabled}
        error={error}
        removeLabel={original ? gt`Remove` : undefined}
        removeAccessibilityLabel={
          original ? gt`Remove environment variable ${{ name: original.name }}` : undefined
        }
        onRemove={() => {
          if (!original) return;
          void props
            .onSave(
              description.withEnvironment(
                description.environment.filter((variable) => variable !== original),
              ),
            )
            .then((done) => {
              if (done) props.onClose();
            });
        }}
        onCancel={props.onClose}
        onSave={save}
      />
    </View>
  );
}
