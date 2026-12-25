import type { ArgumentRow } from "@t3tools/client-runtime/argument-rows";
import {
  type ProviderInstanceDescription,
  withProviderConfig,
} from "@t3tools/client-runtime/provider-instance-settings";
import {
  type ProviderInstanceDraft,
  providerArgumentRows,
  type ProviderTextId,
  savedProviderText,
} from "@t3tools/client-runtime/provider-instance-draft";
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
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";
import { View } from "react-native";

import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListRow } from "../../components/ui/ListRow";
import { ArgumentsSection } from "./ArgumentsSection";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

export const HIDDEN_VALUE = "••••••••";

const footerOf = (...lines: ReadonlyArray<string | undefined>) =>
  lines.filter(Boolean).join("\n") || undefined;

interface SectionsProps {
  readonly description: ProviderInstanceDescription;
  /** Read-only, or locked by a selected project. */
  readonly locked: boolean;
  /** Also while a write is on its way, for what applies at once. */
  readonly disabled: boolean;
  readonly onOpenSecret: (setting: ProviderSecretSetting) => void;
}

/** A secret's row shows that it is set, never the value, and opens its form. */
function SecretRow(props: {
  readonly setting: ProviderSecretSetting;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const { saved, stored } = props.setting;
  return (
    <ListRow
      label={props.setting.label}
      detail={
        isSecretReference(saved) ? saved.reference : stored ? HIDDEN_VALUE : saved || gt`Not set`
      }
      disabled={props.disabled || props.setting.managedReason !== undefined}
      onPress={props.onPress}
    />
  );
}

export interface ProviderSignInKeyRow {
  readonly row: ReactNode;
  readonly footer: string | undefined;
}

/** The key a provider can use in place of a sign-in, for its Account section. */
export function providerSignInKeyRow({
  description,
  disabled,
  onOpenSecret,
}: Pick<SectionsProps, "description" | "disabled" | "onOpenSecret">): ProviderSignInKeyRow | null {
  const setting = providerSignInSecret(description);
  if (setting === null) return null;
  const isSet = setting.stored || setting.saved !== undefined;
  return {
    row: (
      <SecretRow
        key="sign-in-key"
        setting={isSet ? setting : { ...setting, label: setting.action }}
        disabled={disabled}
        onPress={() => onOpenSecret(setting)}
      />
    ),
    footer: footerOf(setting.description, setting.managedReason),
  };
}

/** The driver's own settings, one section each so its footer explains only that setting. */
export function ProviderConfigSections({
  description,
  locked,
  disabled,
  onOpenSecret,
  draft,
  problems,
  onChangeText,
  onChangeArguments,
  onApply,
  onPlaceSection,
}: SectionsProps & {
  readonly draft: ProviderInstanceDraft;
  readonly problems: ReadonlySet<ProviderTextId>;
  readonly onChangeText: (id: ProviderTextId, text: string) => void;
  readonly onChangeArguments: (rows: ReadonlyArray<ArgumentRow>) => void;
  readonly onApply: (next: ProviderInstanceConfig) => void;
  /** Lets the page scroll to the section when its text cannot be saved. */
  readonly onPlaceSection: (id: ProviderTextId, top: number) => void;
}) {
  const gt = useGT();
  const { instance, locks } = description;
  const applyField = (field: ProviderSettingsFieldModel, value: string | boolean) =>
    onApply(
      withProviderConfig(instance, nextProviderConfigWithFieldValue(instance.config, field, value)),
    );
  return (
    <>
      {description.configFields.map((field) => {
        const managedReason = locks?.configKeys.has(field.key) ? locks.reason : undefined;
        const footer = footerOf(field.description, managedReason);
        if (field.control === "switch") {
          return (
            <SettingsSection key={field.key} footer={footer}>
              <SettingsSwitchRow
                label={field.label}
                value={readProviderConfigBoolean(
                  instance.config,
                  field.key,
                  field.defaultBooleanValue,
                )}
                disabled={disabled || managedReason !== undefined}
                onValueChange={(value) => applyField(field, value)}
              />
            </SettingsSection>
          );
        }
        if (field.control === "select") {
          const options = field.options ?? [];
          const current = readSelectValue(instance.config, field.key, options);
          return (
            <SettingsSection key={field.key} title={field.label} footer={footer} separated>
              {options.map((option) => (
                <ListChoiceRow
                  key={option.value}
                  label={option.label}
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
            </SettingsSection>
          );
        }
        const id: ProviderTextId = `config.${field.key}`;
        const problem = !problems.has(id)
          ? undefined
          : (draft.texts[id] ?? savedProviderText(instance, id)).trim() === "" && !field.secret
            ? gt`Enter a value.`
            : gt`Enter a valid value. It was not saved.`;
        if (field.secret) {
          const setting = providerConfigSecret(description, field);
          return (
            <View
              key={field.key}
              onLayout={({ nativeEvent }) => onPlaceSection(id, nativeEvent.layout.y)}
            >
              <SettingsSection footer={footer} problem={problem}>
                <SecretRow
                  setting={setting}
                  disabled={disabled}
                  onPress={() => onOpenSecret(setting)}
                />
              </SettingsSection>
            </View>
          );
        }
        return (
          <View
            key={field.key}
            onLayout={({ nativeEvent }) => onPlaceSection(id, nativeEvent.layout.y)}
          >
            <SettingsSection title={field.label} footer={footer} problem={problem}>
              <ListInputRow
                accessibilityLabel={field.label}
                placeholder={field.placeholder}
                value={draft.texts[id] ?? savedProviderText(instance, id)}
                keyboard="verbatim"
                multiline={field.control === "textarea"}
                disabled={locked || managedReason !== undefined}
                onChangeText={(text) => onChangeText(id, text)}
              />
            </SettingsSection>
          </View>
        );
      })}
      {description.hasCommandArguments ? (
        <ArgumentsSection
          rows={providerArgumentRows(draft, instance)}
          keepsBlankRows
          managedReason={locks?.configKeys.has("commandArgs") ? locks.reason : undefined}
          locked={locked}
          onChange={onChangeArguments}
        />
      ) : null}
    </>
  );
}

export function ProviderEnvironmentSection({
  description,
  disabled: pageDisabled,
  onOpenVariable,
}: Pick<SectionsProps, "description" | "disabled"> & {
  /** Null adds one. */
  readonly onOpenVariable: (name: string | null) => void;
}) {
  const gt = useGT();
  const { environment, locks } = description;
  const disabled = pageDisabled || locks?.wholeEnvironment === true;
  return (
    <SettingsSection
      title={gt`Environment variables`}
      separated
      footer={footerOf(
        gt`Set each time this provider starts, for example an API key or a base URL.`,
        locks !== undefined &&
          (locks.wholeEnvironment ||
            environment.some((variable) => locks.environmentNames.has(variable.name)))
          ? locks.reason
          : undefined,
      )}
    >
      {environment.map((variable) => (
        <ListRow
          key={variable.name}
          label={variable.name}
          detail={
            isSecretReference(variable.value)
              ? variable.value.reference
              : variable.sensitive
                ? HIDDEN_VALUE
                : variable.value
          }
          disabled={disabled || locks?.environmentNames.has(variable.name)}
          onPress={() => onOpenVariable(variable.name)}
        />
      ))}
      <ListActionRow
        icon="plus"
        label={gt`Add variable`}
        disabled={disabled}
        onPress={() => onOpenVariable(null)}
      />
    </SettingsSection>
  );
}
