import type {
  ProviderInstanceConfig,
  ProviderInstanceEnvironmentVariable,
} from "@t3tools/contracts/providerInstance";
import type { SecretReference } from "@t3tools/contracts/secretReference";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import { mSource, msg, type M } from "gt-i18n";

import {
  editProviderEnvironmentVariable,
  environmentVariableIssueText,
  nextProviderEnvironmentWithFieldSecret,
  nextProviderEnvironmentWithFieldValue,
} from "./providerEnvironmentVariables.ts";
import {
  type ProviderInstanceDescription,
  withProviderConfig,
  withProviderEnvironment,
} from "./providerInstanceSettings.ts";
import { nextProviderConfigWithFieldValue } from "./providerSettingsForm.ts";
import {
  isBlankSecretDraft,
  type SecretRequestSource,
  type SecretSettingDraft,
  secretSettingDraft,
  secretSettingDraftValue,
} from "./secretRequest.ts";

/** One secret of an instance, edited in its own form: a driver field, or a variable under Setup. */
export interface ProviderSecretSetting {
  readonly id: string;
  readonly label: string;
  readonly description: string | undefined;
  readonly placeholder: string | undefined;
  /** False for a Setup variable that is plain text. */
  readonly secret: boolean;
  /** Only a reference or plain text; of a stored secret the client knows just that it is there. */
  readonly saved: string | SecretReference | undefined;
  readonly stored: boolean;
  readonly acceptsReference: boolean;
  readonly managedReason: string | undefined;
  /** An empty value clears it. */
  readonly save: (value: string | SecretReference) => ProviderInstanceConfig;
}

export function providerConfigSecret(
  { instance, locks }: ProviderInstanceDescription,
  field: ProviderInstanceDescription["configFields"][number],
): ProviderSecretSetting {
  const saved = (instance.config as Record<string, unknown> | undefined)?.[field.key];
  const reference = isSecretReference(saved) ? saved : undefined;
  return {
    id: `config.${field.key}`,
    label: field.label,
    description: field.description,
    placeholder: field.placeholder,
    secret: true,
    saved: reference,
    stored: typeof saved === "string" && saved !== "",
    acceptsReference: field.acceptsSecretReference === true,
    managedReason: locks?.configKeys.has(field.key) ? locks.reason : undefined,
    save: (value) =>
      withProviderConfig(instance, nextProviderConfigWithFieldValue(instance.config, field, value)),
  };
}

export const providerSetupSecrets = ({
  environmentFields,
  instance,
  locks,
}: ProviderInstanceDescription): ReadonlyArray<ProviderSecretSetting> =>
  environmentFields.map((field) => {
    const variable = instance.environment?.find((candidate) => candidate.name === field.name);
    const secret = field.sensitive !== false;
    const text = typeof variable?.value === "string" ? variable.value : "";
    return {
      id: `environment.${field.name}`,
      label: field.label,
      description: field.description,
      placeholder: field.placeholder,
      secret,
      saved: isSecretReference(variable?.value) ? variable.value : secret ? undefined : text,
      stored: variable?.valueRedacted === true || (secret && text !== ""),
      acceptsReference: secret,
      managedReason:
        locks?.wholeEnvironment || locks?.environmentNames.has(field.name)
          ? locks.reason
          : undefined,
      save: (value) =>
        withProviderEnvironment(
          instance,
          typeof value === "string"
            ? nextProviderEnvironmentWithFieldValue(instance.environment, field, value)
            : nextProviderEnvironmentWithFieldSecret(instance.environment, field, value),
        ),
    };
  });

/** Every secret of the instance, for a form that outlives the description it was opened from. */
export const providerSecretSettings = (
  description: ProviderInstanceDescription,
): ReadonlyArray<ProviderSecretSetting> => [
  ...providerSetupSecrets(description),
  ...description.configFields
    .filter((field) => field.secret === true)
    .map((field) => providerConfigSecret(description, field)),
];

export const providerSecretDraft = (setting: ProviderSecretSetting): SecretSettingDraft =>
  setting.secret
    ? secretSettingDraft(setting.saved)
    : { sourceId: null, text: typeof setting.saved === "string" ? setting.saved : "" };

const invalidReference = (
  draft: SecretSettingDraft,
  sources: ReadonlyArray<SecretRequestSource>,
  resolve: M,
) =>
  sources.find((source) => source.id === draft.sourceId)?.invalidReferenceMessage ??
  resolve(msg("Enter a valid secret reference."));

/** What saving the form does; `next` is null when nothing was typed, which keeps what is stored. */
export function settleProviderSecret(
  setting: ProviderSecretSetting,
  draft: SecretSettingDraft,
  sources: ReadonlyArray<SecretRequestSource>,
  resolve: M = mSource,
): { readonly next: ProviderInstanceConfig | null } | { readonly problem: string } {
  if (setting.secret && isBlankSecretDraft(draft)) return { next: null };
  const value = secretSettingDraftValue(draft, sources);
  return value === undefined
    ? { problem: invalidReference(draft, sources, resolve) }
    : { next: setting.save(value) };
}

export interface ProviderVariableForm {
  readonly name: string;
  readonly sensitive: boolean;
  readonly value: SecretSettingDraft;
}

export const providerVariableForm = (
  original: ProviderInstanceEnvironmentVariable | null,
): ProviderVariableForm => ({
  name: original?.name ?? "",
  sensitive: original?.sensitive ?? true,
  value:
    original?.sensitive === false && typeof original.value === "string"
      ? { sourceId: null, text: original.value }
      : secretSettingDraft(original?.value),
});

const keepsSavedValue = (
  original: ProviderInstanceEnvironmentVariable | null,
  form: ProviderVariableForm,
) =>
  original?.sensitive === true &&
  typeof original.value === "string" &&
  isBlankSecretDraft(form.value);

/** A stored secret keeps its name and lock until a new value is typed with them. */
export const keepsStoredVariable = (
  original: ProviderInstanceEnvironmentVariable | null,
  form: ProviderVariableForm,
): boolean => keepsSavedValue(original, form) && original?.valueRedacted === true;

export function settleProviderVariable(
  description: ProviderInstanceDescription,
  original: ProviderInstanceEnvironmentVariable | null,
  form: ProviderVariableForm,
  sources: ReadonlyArray<SecretRequestSource>,
  resolve: M = mSource,
): { readonly next: ProviderInstanceConfig } | { readonly problem: string } {
  const value = keepsSavedValue(original, form)
    ? null
    : secretSettingDraftValue(form.value, sources);
  if (value === undefined) return { problem: invalidReference(form.value, sources, resolve) };
  const { environment, environmentFieldNames, locks } = description;
  const edited = editProviderEnvironmentVariable(
    environment,
    original,
    { name: form.name, sensitive: form.sensitive, value },
    { fieldNames: environmentFieldNames, managedNames: locks?.environmentNames },
  );
  return "issue" in edited
    ? { problem: environmentVariableIssueText(edited.issue, locks?.reason, resolve) }
    : { next: description.withEnvironment(edited.environment) };
}

export const withoutProviderVariable = (
  { environment, withEnvironment }: ProviderInstanceDescription,
  name: string,
): ProviderInstanceConfig =>
  withEnvironment(environment.filter((variable) => variable.name !== name));
