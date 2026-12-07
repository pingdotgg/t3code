import type { ServerProviderModel } from "@t3tools/contracts";
import type { CustomModelDefinition } from "@t3tools/shared/model";
import { useGT, useMessages } from "gt-react-native";
import { useState, type SetStateAction } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { Menu } from "../../components/ui/Menu";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { SettingsSection } from "./components/SettingsSection";
import {
  DESCRIPTOR_PRESETS_BY_KIND,
  choiceFromPreset,
  definitionFromDraft,
  descriptorFromPreset,
  descriptorsFromCapabilities,
  draftFromDefinition,
  emptyEditorChoice,
  emptyEditorDescriptor,
  resolveDescriptorPreset,
  validateCustomModelDraft,
  type CustomModelDraft,
  type EditorChoice,
  type EditorDescriptor,
} from "./providerModelsLogic.halo";

const CUSTOM_ID_VALUE = "__custom__";
const INPUT_CLASS = "min-h-11 px-3 py-2 text-base";

/** Web's custom model editor: a name and the options the composer offers for the model. */
export function CustomModelEditorView(props: {
  readonly driverKind: string | null;
  readonly entry: CustomModelDefinition;
  readonly builtInModels: ReadonlyArray<ServerProviderModel>;
  readonly saving: boolean;
  readonly onSave: (next: CustomModelDefinition) => void;
  readonly onCancel: () => void;
  readonly onDraftChange: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [draft, setDraft] = useState<CustomModelDraft>(() => draftFromDefinition(props.entry));
  const [error, setError] = useState<string | null>(null);
  const presets = (
    props.driverKind ? (DESCRIPTOR_PRESETS_BY_KIND[props.driverKind] ?? []) : []
  ).map((preset) => resolveDescriptorPreset(preset, m));
  const startFromCandidates = props.builtInModels.filter(
    (model) => (model.capabilities?.optionDescriptors?.length ?? 0) > 0,
  );
  const updateDraft = (next: SetStateAction<CustomModelDraft>) => {
    props.onDraftChange();
    setError(null);
    setDraft(next);
  };
  const updateDescriptor = (key: string, patch: Partial<EditorDescriptor>) =>
    updateDraft((current) => ({
      ...current,
      descriptors: current.descriptors.map((descriptor) =>
        descriptor.key === key ? { ...descriptor, ...patch } : descriptor,
      ),
    }));
  const updateChoice = (descriptorKey: string, choiceKey: string, patch: Partial<EditorChoice>) =>
    updateDraft((current) => ({
      ...current,
      descriptors: current.descriptors.map((descriptor) =>
        descriptor.key !== descriptorKey
          ? descriptor
          : {
              ...descriptor,
              choices: descriptor.choices.map((choice) =>
                choice.key === choiceKey
                  ? { ...choice, ...patch }
                  : patch.isDefault
                    ? { ...choice, isDefault: false }
                    : choice,
              ),
            },
      ),
    }));
  const addDescriptor = (descriptor: EditorDescriptor) =>
    updateDraft((current) => ({ ...current, descriptors: [...current.descriptors, descriptor] }));
  const isPresetId = (descriptor: EditorDescriptor) =>
    presets.some((preset) => preset.id === descriptor.id);
  const [customIdKeys, setCustomIdKeys] = useState<ReadonlySet<string>>(
    () =>
      new Set(
        draft.descriptors
          .filter((descriptor) => !presets.some((preset) => preset.id === descriptor.id))
          .map((descriptor) => descriptor.key),
      ),
  );
  const showsCustomId = (descriptor: EditorDescriptor) =>
    presets.length === 0 || customIdKeys.has(descriptor.key) || !isPresetId(descriptor);
  const applyPresetId = (descriptor: EditorDescriptor, value: string) => {
    if (value === CUSTOM_ID_VALUE) {
      setCustomIdKeys((current) => new Set(current).add(descriptor.key));
      updateDescriptor(descriptor.key, { id: "" });
      return;
    }
    const preset = presets.find((candidate) => candidate.id === value);
    if (!preset) return;
    setCustomIdKeys((current) => {
      const next = new Set(current);
      next.delete(descriptor.key);
      return next;
    });
    updateDescriptor(descriptor.key, {
      id: preset.id,
      label: preset.label,
      type: preset.type,
      choices: (preset.choices ?? []).map(choiceFromPreset),
      currentBooleanValue: undefined,
      description: undefined,
    });
  };
  const save = () => {
    const problem = validateCustomModelDraft(draft, m);
    if (problem) {
      setError(problem);
      return;
    }
    props.onSave(definitionFromDraft(draft));
  };

  const renderChoice = (descriptor: EditorDescriptor, choice: EditorChoice) => (
    <View key={choice.key} className="gap-2 border-t border-border-subtle pt-2">
      <View className="flex-row items-center gap-2">
        <AppTextInput
          value={choice.id}
          onChangeText={(value) => updateChoice(descriptor.key, choice.key, { id: value })}
          placeholder={gt({ context: "placeholder for a choice's stored value" })`value`}
          accessibilityLabel={gt`Choice value`}
          autoCapitalize="none"
          autoCorrect={false}
          className={`${INPUT_CLASS} w-28 font-mono`}
        />
        <AppTextInput
          value={choice.label}
          onChangeText={(value) => updateChoice(descriptor.key, choice.key, { label: value })}
          placeholder={gt({ context: "noun, display name" })`Label`}
          accessibilityLabel={gt`Choice label`}
          className={`${INPUT_CLASS} min-w-0 flex-1`}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Remove choice`}
          onPress={() =>
            updateDescriptor(descriptor.key, {
              choices: descriptor.choices.filter((candidate) => candidate.key !== choice.key),
            })
          }
          className="h-11 w-9 items-center justify-center active:opacity-60"
        >
          <SymbolView name="xmark" size={13} tintColorClassName="accent-icon-muted" />
        </Pressable>
      </View>
      <View className="flex-row items-center justify-between">
        <Text className="text-sm text-foreground-muted">
          {gt({ context: "marks the default choice" })`Default`}
        </Text>
        <ThemedSwitch
          accessibilityLabel={gt`Default choice`}
          value={choice.isDefault}
          onValueChange={(checked) =>
            updateChoice(descriptor.key, choice.key, { isDefault: checked })
          }
        />
      </View>
    </View>
  );

  const renderDescriptor = (descriptor: EditorDescriptor, index: number) => (
    <SettingsSection key={descriptor.key} title={gt`Option ${{ number: index + 1 }}`}>
      <View className="gap-3 p-4">
        <View className="flex-row items-center gap-2">
          {presets.length > 0 ? (
            <Menu
              title={gt`Option id`}
              actions={[
                ...presets.map((preset) => ({
                  id: preset.id,
                  title: preset.id,
                  subtitle: preset.label,
                  state:
                    !showsCustomId(descriptor) && descriptor.id === preset.id
                      ? ("on" as const)
                      : undefined,
                })),
                {
                  id: CUSTOM_ID_VALUE,
                  title: gt`Custom…`,
                  state: showsCustomId(descriptor) ? ("on" as const) : undefined,
                },
              ]}
              onPressAction={({ nativeEvent }) => applyPresetId(descriptor, nativeEvent.event)}
            >
              <View
                accessibilityRole="button"
                accessibilityLabel={gt`Option id`}
                className="min-h-11 flex-row items-center gap-2 rounded-2xl bg-subtle px-3"
              >
                <Text className="font-mono text-sm text-foreground" numberOfLines={1}>
                  {showsCustomId(descriptor) ? gt`Custom…` : descriptor.id}
                </Text>
                <SymbolView
                  name="chevron.down"
                  size={12}
                  tintColorClassName="accent-chevron"
                  weight="semibold"
                />
              </View>
            </Menu>
          ) : null}
          <View className="flex-1" />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Remove option ${{ number: index + 1 }}`}
            onPress={() =>
              updateDraft((current) => ({
                ...current,
                descriptors: current.descriptors.filter((entry) => entry.key !== descriptor.key),
              }))
            }
            className="h-11 w-9 items-center justify-center active:opacity-60"
          >
            <SymbolView name="trash" size={15} tintColorClassName="accent-danger-foreground" />
          </Pressable>
        </View>
        {showsCustomId(descriptor) ? (
          <AppTextInput
            value={descriptor.id}
            onChangeText={(value) => updateDescriptor(descriptor.key, { id: value })}
            placeholder="optionId"
            accessibilityLabel={gt`Option id`}
            autoCapitalize="none"
            autoCorrect={false}
            className={`${INPUT_CLASS} font-mono`}
          />
        ) : null}
        <AppTextInput
          value={descriptor.label}
          onChangeText={(value) => updateDescriptor(descriptor.key, { label: value })}
          placeholder={gt({ context: "noun, display name" })`Label`}
          accessibilityLabel={gt`Option label`}
          className={INPUT_CLASS}
        />
        <SegmentedControl
          size="compact"
          options={[
            { value: "select" as const, label: gt`Choices` },
            {
              value: "boolean" as const,
              label: gt({ context: "noun, on/off option type" })`Toggle`,
            },
          ]}
          selected={descriptor.type}
          onSelect={(type) => updateDescriptor(descriptor.key, { type })}
        />
        {descriptor.type === "select" ? (
          <View className="gap-2">
            {descriptor.choices.map((choice) => renderChoice(descriptor, choice))}
            <Pressable
              accessibilityRole="button"
              onPress={() =>
                updateDescriptor(descriptor.key, {
                  choices: [...descriptor.choices, emptyEditorChoice()],
                })
              }
              className="min-h-10 flex-row items-center gap-2 self-start active:opacity-60"
            >
              <SymbolView name="plus" size={13} tintColorClassName="accent-primary-text" />
              <Text className="text-sm text-primary-text">{gt`Add choice`}</Text>
            </Pressable>
          </View>
        ) : null}
      </View>
    </SettingsSection>
  );

  const unusedPresets = presets.filter(
    (preset) => !draft.descriptors.some((descriptor) => descriptor.id === preset.id),
  );

  return (
    <View className="gap-4">
      <SettingsSection title={gt`Display name`}>
        <AppTextInput
          accessibilityLabel={gt`Display name`}
          value={draft.name}
          onChangeText={(name) => updateDraft((current) => ({ ...current, name }))}
          placeholder={draft.slug}
          autoCapitalize="none"
          autoCorrect={false}
          className="min-h-12 px-4 py-3 text-base text-foreground"
        />
      </SettingsSection>
      <View className="flex-row items-center justify-between gap-3 px-2">
        <Text textRole="footnote" className="shrink text-foreground-muted">
          {gt`Options shown in the composer`}
        </Text>
        {startFromCandidates.length > 0 ? (
          <Menu
            title={gt`Copy options from a built-in model`}
            actions={startFromCandidates.map((model) => ({ id: model.slug, title: model.name }))}
            onPressAction={({ nativeEvent }) => {
              const model = startFromCandidates.find(
                (candidate) => candidate.slug === nativeEvent.event,
              );
              if (!model) return;
              setCustomIdKeys(new Set());
              updateDraft((current) => ({
                ...current,
                descriptors: descriptorsFromCapabilities(model.capabilities, props.driverKind),
              }));
            }}
          >
            <View
              accessibilityRole="button"
              accessibilityLabel={gt`Copy options from a built-in model`}
              className="min-h-10 flex-row items-center gap-1 px-2"
            >
              <Text className="text-sm text-primary-text">{gt`Copy from…`}</Text>
              <SymbolView
                name="chevron.down"
                size={11}
                tintColorClassName="accent-primary-text"
                weight="semibold"
              />
            </View>
          </Menu>
        ) : null}
      </View>
      {draft.descriptors.length === 0 ? (
        <Text textRole="footnote" className="px-2 text-foreground-muted">
          {gt`No custom options. The composer uses the provider's default options.`}
        </Text>
      ) : null}
      {draft.descriptors.map(renderDescriptor)}
      <View className="flex-row flex-wrap gap-2 px-1">
        {unusedPresets.map((preset) => (
          <Chip
            key={preset.id}
            icon="plus"
            label={preset.label}
            onPress={() => addDescriptor(descriptorFromPreset(preset))}
          />
        ))}
        <Chip
          icon="plus"
          label={gt`Custom option`}
          onPress={() => {
            const next = emptyEditorDescriptor();
            setCustomIdKeys((current) => new Set(current).add(next.key));
            addDescriptor(next);
          }}
        />
      </View>
      {error ? (
        <Text accessibilityRole="alert" className="px-2 text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
      <View className="flex-row gap-3">
        <View className="flex-1">
          <Button
            label={gt({ context: "verb" })`Save`}
            loading={props.saving}
            disabled={props.saving}
            onPress={save}
            fullWidth
          />
        </View>
        <View className="flex-1">
          <Button label={gt`Cancel`} tone="secondary" onPress={props.onCancel} fullWidth />
        </View>
      </View>
    </View>
  );
}
