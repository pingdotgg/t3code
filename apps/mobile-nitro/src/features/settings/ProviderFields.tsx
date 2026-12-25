import type { ArgumentRow } from "@t3tools/client-runtime/argument-rows";
import {
  type ProviderInstanceDraft,
  providerArgumentRows,
  type ProviderTextId,
  savedProviderText,
} from "@t3tools/client-runtime/provider-instance-draft";
import {
  type ProviderInstanceDescription,
  withProviderConfig,
} from "@t3tools/client-runtime/provider-instance-settings";
import {
  providerConfigSecret,
  type ProviderSecretSetting,
  providerSignInSecret,
} from "@t3tools/client-runtime/provider-secret-forms";
import {
  nextProviderConfigWithFieldValue,
  type ProviderSettingsFieldModel,
  readProviderConfigBoolean,
  readSelectValue,
} from "@t3tools/client-runtime/provider-settings-form";
import type { ProviderInstanceConfig } from "@t3tools/contracts/providerInstance";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import { msg } from "gt-i18n";
import type { ReactNode } from "react";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { ArgumentsSection } from "./ArgumentsSection.tsx";
import { ActionRow, ChoiceRow, FieldRow, ToggleRow } from "./controls.tsx";
import { MatrixListRow } from "./EnvironmentMatrix.tsx";

const HIDDEN_VALUE = "••••••••";

export const footerOf = (...lines: ReadonlyArray<string | undefined>): { footer?: string } => {
  const footer = lines.filter(Boolean).join("\n");
  return footer === "" ? {} : { footer };
};

/** A secret's row shows that it is set, never the value, and opens its form. */
function SecretRow(props: {
  readonly setting: ProviderSecretSetting;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const m = useMessages();
  const { saved, stored } = props.setting;
  return (
    <MatrixListRow
      title={props.setting.label}
      value={
        isSecretReference(saved)
          ? saved.reference
          : stored
            ? HIDDEN_VALUE
            : saved || m(msg("Not set"))
      }
      chevron
      disabled={props.disabled || props.setting.managedReason !== undefined}
      onPress={props.onPress}
    />
  );
}

export interface ProviderSignInKeyRow {
  readonly row: ReactNode;
  readonly footer?: string;
}

/** The key a provider can use in place of a sign-in, for its Account section. */
export function providerSignInKeyRow(props: {
  readonly description: ProviderInstanceDescription;
  readonly disabled: boolean;
  readonly onOpenSecret: (setting: ProviderSecretSetting) => void;
}): ProviderSignInKeyRow | null {
  const setting = providerSignInSecret(props.description);
  if (setting === null) return null;
  const isSet = setting.stored || setting.saved !== undefined;
  return {
    row: (
      <SecretRow
        key="sign-in-key"
        setting={isSet ? setting : { ...setting, label: setting.action }}
        disabled={props.disabled}
        onPress={() => props.onOpenSecret(setting)}
      />
    ),
    ...footerOf(setting.description, setting.managedReason),
  };
}

/** The driver's own settings, one section each so its footer explains only that setting. */
export function providerConfigSections(
  m: MessageResolver,
  props: {
    readonly description: ProviderInstanceDescription;
    /** Read-only, or locked by a selected project. */
    readonly locked: boolean;
    /** Also while a write is on its way, for what applies at once. */
    readonly disabled: boolean;
    readonly draft: ProviderInstanceDraft;
    readonly problems: ReadonlySet<ProviderTextId>;
    readonly onOpenSecret: (setting: ProviderSecretSetting) => void;
    readonly onChangeText: (id: ProviderTextId, text: string) => void;
    readonly onChangeArguments: (rows: ReadonlyArray<ArgumentRow>) => void;
    readonly onApply: (next: ProviderInstanceConfig) => void;
  },
): ReadonlyArray<ReactNode> {
  const { description, disabled, draft, locked } = props;
  const { instance, locks } = description;
  const applyField = (field: ProviderSettingsFieldModel, value: string | boolean) =>
    props.onApply(
      withProviderConfig(instance, nextProviderConfigWithFieldValue(instance.config, field, value)),
    );
  const sections: ReactNode[] = description.configFields.map((field) => {
    const id: ProviderTextId = `config.${field.key}`;
    const managedReason = locks?.configKeys.has(field.key) ? locks.reason : undefined;
    const footer = footerOf(field.description, managedReason);
    const problem = !props.problems.has(id)
      ? undefined
      : (draft.texts[id] ?? savedProviderText(instance, id)).trim() === "" && !field.secret
        ? m(msg("Enter a value."))
        : m(msg("Enter a valid value. It was not saved."));
    if (field.control === "switch") {
      return (
        <GroupedSection key={id} {...footer}>
          <ToggleRow
            title={field.label}
            value={readProviderConfigBoolean(instance.config, field.key, field.defaultBooleanValue)}
            disabled={disabled || managedReason !== undefined}
            onChange={(value) => applyField(field, value)}
          />
        </GroupedSection>
      );
    }
    if (field.control === "select") {
      const options = field.options ?? [];
      const current = readSelectValue(instance.config, field.key, options);
      return (
        <GroupedSection key={id} title={field.label} separated {...footer}>
          {options.map((option) => (
            <ChoiceRow
              key={option.value}
              title={option.label}
              selected={option.value === current}
              disabled={disabled || managedReason !== undefined}
              onPress={() => {
                // The first option is the default, so choosing it clears the key.
                if (option.value !== current) {
                  applyField(field, option.value === options[0]?.value ? "" : option.value);
                }
              }}
            />
          ))}
        </GroupedSection>
      );
    }
    if (field.secret) {
      const setting = providerConfigSecret(description, field);
      return (
        <GroupedSection key={id} problem={problem} {...footer}>
          <SecretRow
            setting={setting}
            disabled={disabled}
            onPress={() => props.onOpenSecret(setting)}
          />
        </GroupedSection>
      );
    }
    const saved = savedProviderText(instance, id);
    return (
      <GroupedSection key={id} title={field.label} problem={problem} {...footer}>
        <FieldRow
          key={`${draft.revision}:${saved}`}
          {...(field.placeholder === undefined ? {} : { placeholder: field.placeholder })}
          defaultValue={draft.texts[id] ?? saved}
          verbatim
          multiline={field.control === "textarea"}
          disabled={locked || managedReason !== undefined}
          onChange={(text) => props.onChangeText(id, text)}
        />
      </GroupedSection>
    );
  });
  if (!description.hasCommandArguments) return sections;
  return [
    ...sections,
    <ArgumentsSection
      key="arguments"
      rows={providerArgumentRows(draft, instance)}
      keepsBlankRows
      revision={draft.revision}
      managedReason={locks?.configKeys.has("commandArgs") ? locks.reason : undefined}
      locked={locked}
      onChange={props.onChangeArguments}
    />,
  ];
}

export function ProviderEnvironmentSection(props: {
  readonly description: ProviderInstanceDescription;
  readonly disabled: boolean;
  /** Null adds one. */
  readonly onOpenVariable: (name: string | null) => void;
}) {
  const m = useMessages();
  const { environment, locks } = props.description;
  const disabled = props.disabled || locks?.wholeEnvironment === true;
  return (
    <GroupedSection
      title={m(msg("Environment variables"))}
      separated
      {...footerOf(
        m(msg("Set each time this provider starts, for example an API key or a base URL.")),
        locks !== undefined &&
          (locks.wholeEnvironment ||
            environment.some((variable) => locks.environmentNames.has(variable.name)))
          ? locks.reason
          : undefined,
      )}
    >
      {environment.map((variable) => (
        <GroupedRow
          key={variable.name}
          title={variable.name}
          detail={
            isSecretReference(variable.value)
              ? variable.value.reference
              : variable.sensitive
                ? HIDDEN_VALUE
                : variable.value
          }
          chevron
          disabled={disabled || locks?.environmentNames.has(variable.name) === true}
          onPress={() => props.onOpenVariable(variable.name)}
        />
      ))}
      <ActionRow
        icon="plus"
        title={m(msg("Add variable"))}
        disabled={disabled}
        onPress={() => props.onOpenVariable(null)}
      />
    </GroupedSection>
  );
}
