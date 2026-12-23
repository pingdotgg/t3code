import {
  type ProviderInstanceDescription,
  withProviderConfig,
} from "@t3tools/client-runtime/provider-instance-settings";
import {
  newProviderArgument,
  type ProviderArgumentRow,
  type ProviderInstanceDraft,
  providerArgumentRows,
  type ProviderTextId,
  savedProviderText,
} from "@t3tools/client-runtime/provider-instance-draft";
import {
  providerConfigSecret,
  type ProviderSecretSetting,
  providerSetupSecrets,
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
import { useState } from "react";
import { View } from "react-native";

import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListRow } from "../../components/ui/ListRow";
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

/** Variables the driver names itself, such as an API key. */
export function ProviderSetupSections({ description, disabled, onOpenSecret }: SectionsProps) {
  const gt = useGT();
  return providerSetupSecrets(description).map((setting, index) => (
    <SettingsSection
      key={setting.id}
      title={index === 0 ? gt`Setup` : undefined}
      footer={footerOf(setting.description, setting.managedReason)}
    >
      <SecretRow setting={setting} disabled={disabled} onPress={() => onOpenSecret(setting)} />
    </SettingsSection>
  ));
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
  readonly onChangeArguments: (rows: ReadonlyArray<ProviderArgumentRow>) => void;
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
          managedReason={locks?.configKeys.has("commandArgs") ? locks.reason : undefined}
          locked={locked}
          onChange={onChangeArguments}
        />
      ) : null}
    </>
  );
}

function ArgumentsSection(props: {
  readonly rows: ReadonlyArray<ProviderArgumentRow>;
  readonly managedReason: string | undefined;
  readonly locked: boolean;
  readonly onChange: (rows: ReadonlyArray<ProviderArgumentRow>) => void;
}) {
  const gt = useGT();
  const { rows } = props;
  const [addedId, setAddedId] = useState<string | null>(null);
  const locked = props.locked || props.managedReason !== undefined;
  return (
    <SettingsSection
      title={gt`Arguments`}
      footer={footerOf(gt`One literal argument per row, in launch order.`, props.managedReason)}
      separated
    >
      {rows.map((row, index) => (
        <ListInputRow
          key={row.id}
          accessibilityLabel={gt`Argument ${{ number: index + 1 }}`}
          value={row.value}
          keyboard="verbatim"
          autoFocus={row.id === addedId}
          disabled={locked}
          remove={{
            label: gt`Remove argument ${{ number: index + 1 }}`,
            onPress: () => props.onChange(rows.filter(({ id }) => id !== row.id)),
          }}
          onChangeText={(value) =>
            props.onChange(rows.map((entry) => (entry.id === row.id ? { ...entry, value } : entry)))
          }
        />
      ))}
      <ListActionRow
        icon="plus"
        label={gt`Add argument`}
        disabled={locked}
        onPress={() => {
          const added = newProviderArgument();
          setAddedId(added.id);
          props.onChange([...rows, added]);
        }}
      />
    </SettingsSection>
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
        gt`API keys, base URLs, and other per-instance CLI settings.`,
        gt`Sensitive values are stored separately and never returned to the app.`,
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
