import { useAtomValue } from "@effect/atom-react";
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
  type SecretRequestSource,
  isBlankSecretDraft,
  secretSettingDraft,
  type SecretSettingDraft,
  secretSettingDraftValue,
  settingSecretSources,
} from "@t3tools/client-runtime/secret-request";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  isSecretReference,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
  type SecretProviderId,
  type SecretReference,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { type ReactNode, useRef, useState } from "react";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { SecureTextField } from "../../ui/SecureTextField.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ActionRow, ChoiceRow, TextBlock, ToggleRow } from "./controls.tsx";
import type { SettingsTarget } from "./EnvironmentPicker.tsx";

const HIDDEN_VALUE = "••••••••";

export interface ProviderFieldsProps {
  readonly environment: SettingsTarget;
  readonly description: ProviderInstanceDescription;
  readonly disabled: boolean;
  readonly onSave: (next: ProviderInstanceConfig) => Promise<boolean>;
}

/** A setting's name, help and current value; `onPress` opens its editor below. */
function ValueRow(props: {
  readonly title: string;
  readonly description?: string | undefined;
  readonly value?: string | undefined;
  readonly icon?: string;
  readonly disabled: boolean;
  readonly onPress?: () => void;
}) {
  const theme = useTheme();
  const inert = props.disabled || props.onPress === undefined;
  const content = (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 14,
        minHeight: 48,
        paddingLeft: 18,
        paddingRight: 18,
        paddingTop: 10,
        paddingBottom: 10,
      }}
    >
      {props.icon === undefined ? null : (
        <Icon name={props.icon} size={20} color={inert ? theme.tertiary : theme.icon} />
      )}
      <View layout={{ flex: 1, gap: 2 }}>
        <Text
          fontSize={17}
          color={props.disabled ? theme.tertiary : theme.foreground}
          numberOfLines={0}
        >
          {props.title}
        </Text>
        {props.description ? (
          <Text fontSize={14} color={theme.muted} numberOfLines={0}>
            {props.description}
          </Text>
        ) : null}
      </View>
      {props.value ? (
        <Text
          fontSize={14}
          color={theme.muted}
          numberOfLines={1}
          ellipsizeMode="tail"
          layout={{ maxWidth: "40%", flexShrink: 1 }}
        >
          {props.value}
        </Text>
      ) : null}
    </View>
  );
  return inert ? content : <Pressable onPress={props.onPress!}>{content}</Pressable>;
}

/** The typed text stays in the native field and a ref, never in rendered state. */
function useSecretDraft(initial: SecretSettingDraft) {
  const text = useRef(initial.text);
  const [state, setState] = useState({
    sourceId: initial.sourceId,
    /** Fills a plain or reference field when it mounts; a secure field always starts empty. */
    seed: initial.text,
    mount: 0,
    hasText: initial.text.trim() !== "",
    /** The mounted secure field is empty while the draft still holds a value typed before it. */
    kept: false,
    touched: false,
  });
  return {
    ...state,
    read: (): SecretSettingDraft => ({ sourceId: state.sourceId, text: text.current }),
    changeText: (next: string) => {
      text.current = next;
      const hasText = next.trim() !== "";
      setState((current) =>
        current.touched && !current.kept && current.hasText === hasText
          ? current
          : { ...current, touched: true, hasText, kept: false },
      );
    },
    pickSource: (sourceId: SecretProviderId | null) => {
      text.current = "";
      setState((current) => ({
        sourceId,
        seed: "",
        mount: current.mount + 1,
        hasText: false,
        kept: false,
        touched: true,
      }));
    },
    /** Remounts the field for the other kind of input, keeping what was typed. */
    showAs: (kind: "secret" | "plain") => {
      const seed = kind === "plain" ? text.current : "";
      const kept = kind === "secret" && text.current !== "";
      setState((current) => ({ ...current, seed, kept, mount: current.mount + 1 }));
    },
  };
}

function PlainInput(props: {
  readonly placeholder: string;
  readonly defaultValue: string;
  readonly editable: boolean;
  readonly onChange: (text: string) => void;
}) {
  const theme = useTheme();
  return (
    <TextInput
      placeholder={props.placeholder}
      defaultValue={props.defaultValue}
      onTextChanged={(change) => props.onChange(change.text)}
      onBeforeTextChange={(edit) => (props.editable ? edit.proposedText : edit.text)}
      layout={{ height: 44, paddingLeft: 12, paddingRight: 12, borderWidth: 1 }}
      style={{ cornerRadius: 10, borderColor: theme.borderSubtle }}
    />
  );
}

/** The value itself, or a reference to it once the environment has a secret provider. */
function SecretValueInput(props: {
  readonly placeholder: string;
  readonly draft: ReturnType<typeof useSecretDraft>;
  readonly sources: ReadonlyArray<SecretRequestSource>;
  readonly secret: boolean;
  readonly disabled: boolean;
  readonly onEdit: () => void;
  readonly onSubmit: () => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { draft, sources } = props;
  const source = sources.find((candidate) => candidate.id === draft.sourceId);
  const onChange = (text: string) => {
    draft.changeText(text);
    props.onEdit();
  };
  const chip = (id: SecretProviderId | null, label: string) => {
    const selected = draft.sourceId === id;
    return (
      <Pressable
        key={id ?? "value"}
        disabled={props.disabled}
        onPress={() => {
          if (selected) return;
          draft.pickSource(id);
          props.onEdit();
        }}
        layout={{ paddingLeft: 10, paddingRight: 10, paddingTop: 5, paddingBottom: 5 }}
        style={{ background: selected ? theme.primary : theme.screen, cornerRadius: 12 }}
      >
        <Text fontSize={13} color={selected ? theme.primaryForeground : theme.muted}>
          {label}
        </Text>
      </Pressable>
    );
  };
  return (
    <>
      {sources.length > 0 ? (
        <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {chip(null, m(msg({ context: "secret source: a value typed in directly" })`Value`))}
          {sources.map((candidate) => chip(candidate.id, candidate.label))}
        </View>
      ) : null}
      {props.secret && source === undefined ? (
        <View layout={{ flexDirection: "row", alignItems: "center" }}>
          <View layout={{ flex: 1 }}>
            <SecureTextField
              key={draft.mount}
              placeholder={draft.kept ? HIDDEN_VALUE : props.placeholder}
              editable={!props.disabled}
              onChangeText={onChange}
              onSubmit={props.onSubmit}
            />
          </View>
          {draft.kept ? (
            <Pressable
              disabled={props.disabled}
              onPress={() => onChange("")}
              layout={{ width: 32, height: 44, justifyContent: "center", alignItems: "center" }}
            >
              <Icon name="xmark" size={15} color={theme.muted} />
            </Pressable>
          ) : null}
        </View>
      ) : (
        <PlainInput
          key={draft.mount}
          placeholder={source ? source.referencePlaceholder : props.placeholder}
          defaultValue={draft.seed}
          editable={!props.disabled}
          onChange={onChange}
        />
      )}
    </>
  );
}

function Editor(props: { readonly children: ReactNode }) {
  return (
    <View layout={{ gap: 10, paddingLeft: 18, paddingRight: 18, paddingBottom: 14 }}>
      {props.children}
    </View>
  );
}

function EditorActions(props: {
  readonly disabled: boolean;
  readonly removeLabel?: string | undefined;
  readonly error: string | null;
  readonly onRemove?: () => void;
  readonly onCancel: () => void;
  readonly onSave: () => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  return (
    <>
      {props.error === null ? null : (
        <Text fontSize={15} color={theme.danger} numberOfLines={0}>
          {props.error}
        </Text>
      )}
      <View layout={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 }}>
        {props.removeLabel !== undefined && props.onRemove ? (
          <Button
            label={props.removeLabel}
            tone="danger"
            compact
            disabled={props.disabled}
            onPress={props.onRemove}
          />
        ) : null}
        <Button
          label={m(msg("Cancel"))}
          compact
          disabled={props.disabled}
          onPress={props.onCancel}
        />
        <Button
          label={m(msg("Save"))}
          tone="primary"
          compact
          disabled={props.disabled}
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
  const m = useMessages();
  const { environmentId, serverConfig } = props.environment;
  const { secret } = props;
  const canCheck = useAtomValue(serverEnvironment.checkSecretSource.permissionAtom(environmentId));
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<{
    readonly secret: SecretReference;
    readonly text: string;
  } | null>(null);
  if (serverConfig.environment.capabilities.secretSourceCheck !== true) return null;
  const run = async () => {
    setChecking(true);
    const response = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.checkSecretSource,
      { environmentId, input: { source: secret } },
      { reportFailure: false, reportDefect: false },
    );
    setChecking(false);
    setResult({
      secret,
      text:
        response._tag !== "Success"
          ? m(msg("Could not reach the server"))
          : response.value._tag === "Resolved"
            ? m(msg("Secret resolved"))
            : response.value.detail,
    });
  };
  const status = !canCheck
    ? m(msg("You cannot check secrets on this environment"))
    : result !== null &&
        result.secret.provider === secret.provider &&
        result.secret.reference === secret.reference
      ? result.text
      : null;
  return (
    <>
      <ActionRow
        icon="arrow.clockwise"
        title={m(msg`Check ${{ label: props.label }}`)}
        busy={checking}
        busyTitle={m(msg("Checking the secret"))}
        disabled={!canCheck}
        onPress={() => void run()}
      />
      {status === null ? null : <TextBlock lines={[status]} />}
    </>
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
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const { label, saved } = props;
  const secret = props.secret === true;
  const reference = isSecretReference(saved) ? saved : undefined;
  const text = typeof saved === "string" ? saved : "";
  const stored = props.hasStoredSecret === true || (secret && text !== "");
  const sources = props.acceptsReference
    ? settingSecretSources(props.environment.serverConfig, saved, m)
    : [];
  const value = reference
    ? (sources.find((source) => source.id === reference.provider)?.label ?? reference.provider)
    : stored
      ? HIDDEN_VALUE
      : text || (secret ? m(msg("Not set")) : props.placeholder);
  if (props.managedReason !== undefined) {
    return <ValueRow title={label} description={props.managedReason} value={value} disabled />;
  }
  return (
    <View>
      <ValueRow
        title={label}
        description={props.description}
        value={value}
        disabled={props.disabled}
        onPress={() => setOpen(!open)}
      />
      {open ? (
        <ValueEditor
          initial={secret ? secretSettingDraft(saved) : { sourceId: null, text }}
          placeholder={
            stored
              ? m(msg("Stored secret, enter a new value to replace"))
              : (props.placeholder ?? m(msg("Not set")))
          }
          sources={sources}
          secret={secret}
          clearable={secret && (stored || reference !== undefined)}
          accepts={props.accepts}
          disabled={props.disabled}
          onSave={props.onSave}
          onClose={() => setOpen(false)}
        />
      ) : null}
      {reference ? (
        <SecretCheckRow environment={props.environment} label={label} secret={reference} />
      ) : null}
    </View>
  );
}

function ValueEditor(props: {
  readonly initial: SecretSettingDraft;
  readonly placeholder: string;
  readonly sources: ReadonlyArray<SecretRequestSource>;
  readonly secret: boolean;
  readonly clearable: boolean;
  readonly accepts: ((value: string) => boolean) | undefined;
  readonly disabled: boolean;
  readonly onSave: (value: string | SecretReference) => Promise<boolean>;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const draft = useSecretDraft(props.initial);
  const [error, setError] = useState<string | null>(null);
  const save = (value: string | SecretReference) =>
    void props.onSave(value).then((done) => {
      if (done) props.onClose();
    });
  const submit = () => {
    if (props.disabled) return;
    const value = secretSettingDraftValue(draft.read(), props.sources);
    if (value === undefined) {
      setError(
        props.sources.find((source) => source.id === draft.sourceId)?.invalidReferenceMessage ??
          m(msg("Enter a valid secret reference.")),
      );
      return;
    }
    // An empty secret field keeps the stored one; Clear removes it.
    if (props.secret && isBlankSecretDraft(draft.read())) return props.onClose();
    if (typeof value === "string" && value.trim() !== "" && props.accepts?.(value) === false) {
      setError(m(msg("Enter a valid value. It was not saved.")));
      return;
    }
    save(value);
  };
  return (
    <Editor>
      <SecretValueInput
        placeholder={props.placeholder}
        draft={draft}
        sources={props.sources}
        secret={props.secret}
        disabled={props.disabled}
        onEdit={() => setError(null)}
        onSubmit={submit}
      />
      <EditorActions
        disabled={props.disabled}
        error={error}
        removeLabel={
          props.clearable ? m(msg({ context: "verb, remove a saved value" })`Clear`) : undefined
        }
        onRemove={() => save("")}
        onCancel={props.onClose}
        onSave={submit}
      />
    </Editor>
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
  const value = options.find((option) => option.value === current)?.label ?? current;
  if (props.managedReason !== undefined) {
    return (
      <ValueRow title={field.label} description={props.managedReason} value={value} disabled />
    );
  }
  return (
    <View>
      <ValueRow
        title={field.label}
        description={field.description}
        value={value}
        disabled={props.disabled}
        onPress={() => setOpen(!open)}
      />
      {open
        ? options.map((option) => (
            <ChoiceRow
              key={option.value}
              title={option.label}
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
export function ProviderConfigRows(props: ProviderFieldsProps) {
  const { environment, description, disabled, onSave } = props;
  const m = useMessages();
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
          const help = managedReason ?? field.description;
          return (
            <ToggleRow
              key={field.key}
              title={field.label}
              {...(help === undefined ? {} : { description: help })}
              value={readProviderConfigBoolean(
                instance.config,
                field.key,
                field.defaultBooleanValue,
              )}
              disabled={disabled || managedReason !== undefined}
              onChange={(value) => void saveField(field, value)}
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
          label={m(msg`Argument ${{ number: index + 1 }}`)}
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
          label={m(msg("Add argument"))}
          description={m(msg("One literal argument per row, in launch order."))}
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
export function ProviderEnvironmentFieldRows(props: ProviderFieldsProps) {
  const { environment, description, disabled, onSave } = props;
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

export function ProviderEnvironmentSection(props: ProviderFieldsProps) {
  const { environment, description, onSave } = props;
  const m = useMessages();
  const { locks } = description;
  const variables = description.environment;
  const [editing, setEditing] = useState<string | null>(null);
  const disabled = props.disabled || locks?.wholeEnvironment === true;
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
    <GroupedSection
      title={m(msg("Environment"))}
      footer={
        locks?.wholeEnvironment
          ? locks.reason
          : variables.some((variable) => variable.valueRedacted === true)
            ? m(
                msg(
                  "Sensitive values are stored separately and never returned to the app. Enter a new value to rename a saved one or make it plain text.",
                ),
              )
            : m(msg("Sensitive values are stored separately and never returned to the app."))
      }
    >
      {variables.map((variable, index) => {
        if (locks?.environmentNames.has(variable.name)) {
          return (
            <ValueRow
              key={variable.name}
              title={variable.name}
              description={locks.reason}
              disabled
            />
          );
        }
        const id = `variable:${index}:${variable.name}`;
        return (
          <View key={id}>
            <ValueRow
              {...(variable.sensitive ? { icon: "lock" } : {})}
              title={variable.name}
              value={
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
      <ValueRow
        key="add"
        icon="plus"
        title={m(msg("Add variable"))}
        description={m(msg("API keys, base URLs, and other per-instance CLI settings."))}
        disabled={disabled}
        onPress={() => setEditing(editing === "new" ? null : "new")}
      />
      {editing === "new" ? <View key="new">{editor(null)}</View> : null}
    </GroupedSection>
  );
}

function EnvironmentVariableForm(
  props: ProviderFieldsProps & {
    readonly original: ProviderInstanceEnvironmentVariable | null;
    readonly onClose: () => void;
  },
) {
  const m = useMessages();
  const { description, disabled, original } = props;
  const [name, setName] = useState(original?.name ?? "");
  const [sensitive, setSensitive] = useState(original?.sensitive ?? true);
  const draft = useSecretDraft(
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
    original?.sensitive === true &&
    typeof original.value === "string" &&
    draft.sourceId === null &&
    !draft.hasText;
  const keepsStored = keepsValue && original.valueRedacted === true;
  const save = () => {
    const value =
      keepsValue || (original !== null && !draft.touched)
        ? null
        : secretSettingDraftValue(draft.read(), sources);
    if (value === undefined) {
      setError(
        sources.find((source) => source.id === draft.sourceId)?.invalidReferenceMessage ??
          m(msg("Enter a valid secret reference.")),
      );
      return;
    }
    const edited = editProviderEnvironmentVariable(
      description.environment,
      original,
      { name, sensitive, value },
      {
        fieldNames: description.environmentFieldNames,
        managedNames: description.locks?.environmentNames,
      },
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
    <>
      <Editor>
        <PlainInput
          placeholder={ENVIRONMENT_VARIABLE_NAME_PLACEHOLDER}
          defaultValue={name}
          editable={!disabled && !keepsStored}
          onChange={(next) => {
            setName(next);
            setError(null);
          }}
        />
        <SecretValueInput
          placeholder={
            original?.valueRedacted
              ? m(msg("Stored secret, enter a new value to replace"))
              : m(msg({ context: "placeholder for an environment variable value" })`value`)
          }
          draft={draft}
          sources={sources}
          secret={sensitive}
          disabled={disabled}
          onEdit={() => setError(null)}
          onSubmit={save}
        />
      </Editor>
      {draft.sourceId === null ? (
        <ToggleRow
          title={m(msg({ context: "an environment variable whose value is a secret" })`Sensitive`)}
          description={sensitive ? m(msg("Sensitive, stored separately")) : m(msg("Plain text"))}
          value={sensitive}
          disabled={disabled || keepsStored}
          onChange={(next) => {
            setSensitive(next);
            draft.showAs(next ? "secret" : "plain");
          }}
        />
      ) : null}
      {isSecretReference(original?.value) ? (
        <SecretCheckRow
          environment={props.environment}
          label={original.name}
          secret={original.value}
        />
      ) : null}
      <Editor>
        <EditorActions
          disabled={disabled}
          error={error}
          removeLabel={original === null ? undefined : m(msg("Remove"))}
          onRemove={() =>
            void props
              .onSave(
                description.withEnvironment(
                  description.environment.filter((variable) => variable !== original),
                ),
              )
              .then((done) => {
                if (done) props.onClose();
              })
          }
          onCancel={props.onClose}
          onSave={save}
        />
      </Editor>
    </>
  );
}
