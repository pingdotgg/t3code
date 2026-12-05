import { useAtomValue } from "@effect/atom-react";
import {
  resolveEnvironmentMachineKind,
  type EnvironmentId,
  type ModelSelection,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ENVIRONMENT_MACHINE_SYMBOLS } from "../../components/EnvironmentMachineSymbol";
import { ModelBrandIcon } from "../../components/ModelBrandIcon";
import type { AppBarMenu } from "../../components/ui/AppBar.types";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { Sheet } from "../../components/ui/Sheet";
import { cn } from "../../lib/cn";
import { buildModelOptions, type ModelOption } from "../../lib/modelOptions";
import {
  describeModelPresetEffort,
  MAX_MODEL_PRESETS,
  modelPresetEffortChoices,
  resolveModelPreset,
  type ModelPreset,
} from "../../lib/modelPresets";
import { uuidv4 } from "../../lib/uuid";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsDragHandle } from "./components/SettingsDragHandle";
import { SettingsSection } from "./components/SettingsSection";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";

type Draft = {
  readonly id: string;
  readonly environmentId: EnvironmentId;
  readonly selection: ModelSelection | null;
  readonly label: string;
  readonly isNew: boolean;
  readonly choosingModel: boolean;
};

export function SettingsModelSwitcherRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { availableTargets } = useSettingsEnvironmentFilter();
  const [environmentId, setEnvironmentId] = useState<EnvironmentId | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [drag, setDrag] = useState<{
    environmentId: EnvironmentId;
    id: string;
    from: number;
    translation: number;
  } | null>(null);
  const [heights, setHeights] = useState<ReadonlyMap<string, number>>(() => new Map());
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const ready = AsyncResult.isSuccess(preferences) && !preferences.waiting;
  const allPresets = AsyncResult.isSuccess(preferences)
    ? (preferences.value.modelPresets ?? [])
    : [];
  const environment =
    availableTargets.find((target) => target.environmentId === environmentId) ??
    availableTargets[0];
  const activeDraft = draft && draft.environmentId === environment?.environmentId ? draft : null;
  const activeDrag = drag && drag.environmentId === environment?.environmentId ? drag : null;
  const presets = allPresets.filter(
    (preset) => preset.environmentId === environment?.environmentId,
  );
  const serverConfig = useEnvironmentServerConfig(environment?.environmentId ?? null);
  const options = buildModelOptions(serverConfig, null, undefined, null);
  const selectedOption = activeDraft?.selection
    ? options.find(
        (option) =>
          option.selection.instanceId === activeDraft.selection?.instanceId &&
          option.selection.model === activeDraft.selection?.model,
      )
    : undefined;
  const choices = selectedOption
    ? modelPresetEffortChoices(selectedOption, activeDraft?.selection ?? selectedOption.selection)
    : [];
  const currentEffort =
    selectedOption && activeDraft?.selection
      ? describeModelPresetEffort(selectedOption, activeDraft.selection)
      : "";
  const chooseEffort = (label: string) => {
    const choice = choices.find((entry) => entry.label === label);
    if (activeDraft && choice) setDraft({ ...activeDraft, selection: choice.selection });
  };

  const updatePresets = (
    transform: (current: readonly ModelPreset[]) => readonly ModelPreset[],
  ) => {
    return savePreferences({
      transform: (current) => ({ modelPresets: transform(current.modelPresets ?? []) }),
    });
  };
  const move = (targetEnvironmentId: EnvironmentId, id: string, to: number) => {
    return updatePresets((current) => {
      const indexes = current.flatMap((preset, index) =>
        preset.environmentId === targetEnvironmentId ? [index] : [],
      );
      const ordered = indexes.map((index) => current[index]!);
      const from = ordered.findIndex((preset) => preset.id === id);
      if (from < 0 || to < 0 || to >= ordered.length || from === to) return current;
      const [item] = ordered.splice(from, 1);
      ordered.splice(to, 0, item!);
      const next = [...current];
      indexes.forEach((index, position) => {
        next[index] = ordered[position]!;
      });
      return next;
    });
  };
  const dropIndex = (from: number, translation: number) => {
    const step = translation > 0 ? 1 : -1;
    let to = from;
    let remaining = Math.abs(translation);
    while (to + step >= 0 && to + step < presets.length) {
      const height = heights.get(presets[to + step]!.id) ?? 0;
      if (!height || remaining < height / 2) break;
      remaining -= height;
      to += step;
    }
    return to;
  };
  // Once the new order appears, the row already occupies its new slot without a drag offset.
  const dragFrom =
    activeDrag && presets[activeDrag.from]?.id === activeDrag.id ? activeDrag.from : -1;
  const dragTo = activeDrag && dragFrom >= 0 ? dropIndex(dragFrom, activeDrag.translation) : -1;
  const save = () => {
    if (
      !activeDraft?.selection ||
      !environment ||
      !selectedOption ||
      !resolveModelPreset(
        {
          id: activeDraft.id,
          environmentId: environment.environmentId,
          selection: activeDraft.selection,
        },
        options,
      )
    )
      return;
    const preset: ModelPreset = {
      id: activeDraft.id,
      environmentId: environment.environmentId,
      selection: activeDraft.selection,
      ...(activeDraft.label.trim() ? { label: activeDraft.label.trim() } : {}),
    };
    void updatePresets((current) => {
      if (activeDraft.isNew) {
        return current.filter((entry) => entry.environmentId === environment.environmentId).length <
          MAX_MODEL_PRESETS
          ? [...current, preset]
          : current;
      }
      return current.map((entry) =>
        entry.id === preset.id && entry.environmentId === preset.environmentId
          ? { ...preset, ...(entry.isDefault ? { isDefault: true } : {}) }
          : entry,
      );
    });
    setDraft(null);
  };

  const presetName = (preset: ModelPreset, option: ModelOption | null) =>
    preset.label || option?.shortName || option?.label || preset.selection.model;
  const remove = (preset: ModelPreset) => {
    if (!environment) return;
    void updatePresets((current) =>
      current.filter(
        (entry) => entry.id !== preset.id || entry.environmentId !== environment.environmentId,
      ),
    );
    if (activeDraft?.id === preset.id) setDraft(null);
  };
  const toggleDefault = (preset: ModelPreset) => {
    if (!environment) return;
    const nextDefault = !preset.isDefault;
    void updatePresets((current) =>
      current.map((entry) => {
        if (entry.environmentId !== environment.environmentId) return entry;
        const { isDefault: _, ...rest } = entry;
        return nextDefault && entry.id === preset.id ? { ...rest, isDefault: true } : rest;
      }),
    );
  };
  const edit = (preset: ModelPreset) =>
    setDraft({
      id: preset.id,
      environmentId: preset.environmentId,
      selection: preset.selection,
      label: preset.label ?? "",
      isNew: false,
      choosingModel: false,
    });
  const machineMenu: AppBarMenu | null =
    availableTargets.length > 1
      ? {
          title: gt("Choose environment"),
          icon: ENVIRONMENT_MACHINE_SYMBOLS[
            resolveEnvironmentMachineKind((environment ?? availableTargets[0]!).serverConfig)
          ],
          items: availableTargets.map((target) => ({
            id: target.environmentId,
            title: target.label,
            icon: ENVIRONMENT_MACHINE_SYMBOLS[resolveEnvironmentMachineKind(target.serverConfig)],
            selected: environment?.environmentId === target.environmentId,
            onPress: () => {
              setEnvironmentId(target.environmentId);
              setDraft(null);
              setDrag(null);
            },
          })),
        }
      : null;
  const canSave =
    !activeDraft?.choosingModel &&
    ready &&
    selectedOption !== undefined &&
    activeDraft?.selection != null &&
    environment !== undefined &&
    resolveModelPreset(
      {
        id: activeDraft.id,
        environmentId: environment.environmentId,
        selection: activeDraft.selection,
      },
      options,
    ) !== null;

  return (
    <SettingsScreen title={gt("Models")} {...(machineMenu ? { menus: [machineMenu] } : {})}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-3 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {!environment ? (
          <Text className="px-2 text-foreground-muted">
            {gt("Connect an environment to choose your models.")}
          </Text>
        ) : (
          <SettingsSection
            title={availableTargets.length > 1 ? environment.label : undefined}
            footer={gt(
              "The composer's model slider shows these, in this order. New chats start on your default. Without one, they start on the model you used last.",
            )}
          >
            {presets.map((preset, index) => {
              const option = resolveModelPreset(preset, options);
              const name = presetName(preset, option);
              const effort = option ? describeModelPresetEffort(option, preset.selection) : "";
              return (
                <View
                  key={preset.id}
                  className={index > 0 ? "border-t border-border-subtle" : undefined}
                  onLayout={(event) => {
                    const height = event.nativeEvent.layout.height;
                    setHeights((current) =>
                      current.get(preset.id) === height
                        ? current
                        : new Map(current).set(preset.id, height),
                    );
                  }}
                  style={{
                    zIndex: index === dragFrom ? 1 : 0,
                    transform: [
                      {
                        translateY:
                          index === dragFrom
                            ? (activeDrag?.translation ?? 0)
                            : dragFrom < dragTo && index > dragFrom && index <= dragTo
                              ? -(heights.get(activeDrag!.id) ?? 0)
                              : dragFrom > dragTo && index < dragFrom && index >= dragTo
                                ? (heights.get(activeDrag!.id) ?? 0)
                                : 0,
                      },
                    ],
                  }}
                >
                  <View className="min-h-12 flex-row items-center bg-grouped-card">
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={gt("Remove {name}", { name })}
                      disabled={!ready}
                      onPress={() => remove(preset)}
                      className="h-12 w-11 items-center justify-center active:opacity-60"
                    >
                      <SymbolView
                        name="xmark.circle.fill"
                        size={18}
                        tintColorClassName="accent-danger-foreground"
                        type="monochrome"
                      />
                    </Pressable>
                    <Menu
                      style={{ flex: 1 }}
                      shouldOpenOnLongPress
                      title={name}
                      actions={[
                        {
                          id: "toggleDefault",
                          title: preset.isDefault ? gt("Remove default") : gt("Set as default"),
                          image: preset.isDefault ? "star.slash" : "star",
                        },
                        { id: "edit", title: gt("Edit"), image: "pencil" },
                        {
                          id: "remove",
                          title: gt("Remove"),
                          image: "trash",
                          attributes: { destructive: true },
                        },
                      ]}
                      onPressAction={({ nativeEvent }) => {
                        if (nativeEvent.event === "toggleDefault") toggleDefault(preset);
                        if (nativeEvent.event === "edit") edit(preset);
                        if (nativeEvent.event === "remove") remove(preset);
                      }}
                    >
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={[
                          name,
                          effort,
                          preset.isDefault
                            ? gt("Default", { $context: "badge on the default model" })
                            : "",
                        ]
                          .filter(Boolean)
                          .join(", ")}
                        accessibilityHint={gt("Edits this model. Touch and hold for more.")}
                        disabled={!ready}
                        onPress={() => edit(preset)}
                        className="min-h-12 flex-row items-center gap-3 py-2 pr-2 active:opacity-60"
                      >
                        <ModelBrandIcon
                          model={preset.selection.model}
                          driver={option?.providerDriver}
                          iconUrl={option?.providerIconUrl}
                          size={20}
                        />
                        <View className="min-w-0 flex-1">
                          <Text className="text-base text-foreground" numberOfLines={1}>
                            {name}
                          </Text>
                          {option === null ? (
                            <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                              {gt("Unavailable on this environment")}
                            </Text>
                          ) : preset.label && preset.label !== option.label ? (
                            <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                              {option.label}
                            </Text>
                          ) : null}
                        </View>
                        {preset.isDefault ? (
                          <Text className="text-xs text-foreground-muted">
                            {gt("Default", { $context: "badge on the default model" })}
                          </Text>
                        ) : null}
                        {effort ? (
                          <Text className="text-sm text-foreground-muted">{effort}</Text>
                        ) : null}
                      </Pressable>
                    </Menu>
                    {ready && presets.length > 1 ? (
                      <SettingsDragHandle
                        title={name}
                        canMoveUp={index > 0}
                        canMoveDown={index < presets.length - 1}
                        onStart={() =>
                          setDrag({
                            environmentId: environment.environmentId,
                            id: preset.id,
                            from: index,
                            translation: 0,
                          })
                        }
                        onMove={(translation) =>
                          setDrag({
                            environmentId: environment.environmentId,
                            id: preset.id,
                            from: index,
                            translation,
                          })
                        }
                        onEnd={(translation, cancelled) => {
                          const to = cancelled ? index : dropIndex(index, translation);
                          if (to === index) {
                            setDrag(null);
                            return;
                          }
                          const drop = {
                            environmentId: environment.environmentId,
                            id: preset.id,
                            from: index,
                            translation,
                          };
                          setDrag(drop);
                          void move(environment.environmentId, preset.id, to).finally(() => {
                            setDrag((current) => (current === drop ? null : current));
                          });
                        }}
                        onStep={(direction) => {
                          void move(
                            environment.environmentId,
                            preset.id,
                            index + (direction === "up" ? -1 : 1),
                          );
                        }}
                      />
                    ) : (
                      <View className="w-3" />
                    )}
                  </View>
                </View>
              );
            })}
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ disabled: !ready || presets.length >= MAX_MODEL_PRESETS }}
              disabled={!ready || presets.length >= MAX_MODEL_PRESETS}
              onPress={() =>
                setDraft({
                  id: uuidv4(),
                  environmentId: environment.environmentId,
                  selection: null,
                  label: "",
                  isNew: true,
                  choosingModel: true,
                })
              }
              className={cn(
                "min-h-12 flex-row items-center bg-grouped-card pr-4 active:opacity-60",
                presets.length > 0 && "border-t border-border-subtle",
                (!ready || presets.length >= MAX_MODEL_PRESETS) && "opacity-50",
              )}
            >
              <View className="h-12 w-11 items-center justify-center">
                <SymbolView name="plus" size={16} tintColorClassName="accent-primary-text" />
              </View>
              <Text className="flex-1 text-base text-primary-text">{gt("Add model")}</Text>
              <Text className="text-sm text-foreground-muted">
                {gt("{count} of {max}", { count: presets.length, max: MAX_MODEL_PRESETS })}
              </Text>
            </Pressable>
          </SettingsSection>
        )}
      </ScrollView>
      {activeDraft && environment ? (
        <Sheet
          title={activeDraft.isNew ? gt("Add model") : gt("Edit model")}
          onClose={() => setDraft(null)}
        >
          <ScrollView
            key={activeDraft.choosingModel ? "models" : "form"}
            contentInsetAdjustmentBehavior="automatic"
            keyboardShouldPersistTaps="handled"
            contentContainerClassName="gap-4 px-5 pt-2 pb-8"
          >
            {activeDraft.choosingModel ? (
              <SettingsSection
                footer={
                  options.length === 0
                    ? gt("No models are available on this environment.")
                    : undefined
                }
              >
                {options.map((option, index) => (
                  <Pressable
                    key={option.key}
                    accessibilityRole="button"
                    accessibilityState={{ selected: selectedOption?.key === option.key }}
                    accessibilityLabel={`${option.label}, ${option.providerLabel}`}
                    onPress={() => {
                      if (selectedOption?.key === option.key) {
                        setDraft({ ...activeDraft, choosingModel: false });
                        return;
                      }
                      const variants = modelPresetEffortChoices(option);
                      const current = describeModelPresetEffort(option, option.selection);
                      setDraft({
                        ...activeDraft,
                        choosingModel: false,
                        selection:
                          (variants.find((choice) => choice.label === current) ?? variants[0])
                            ?.selection ?? option.selection,
                      });
                    }}
                    className={cn(
                      "min-h-11 flex-row items-center gap-3 bg-grouped-card px-4 py-2 active:opacity-60",
                      index > 0 && "border-t border-border-subtle",
                    )}
                  >
                    <ModelBrandIcon
                      model={option.selection.model}
                      driver={option.providerDriver}
                      iconUrl={option.providerIconUrl}
                      size={18}
                    />
                    <Text className="min-w-0 flex-1 text-base text-foreground" numberOfLines={1}>
                      {option.label}
                    </Text>
                    <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                      {option.providerLabel}
                    </Text>
                    {selectedOption?.key === option.key ? (
                      <SymbolView
                        name="checkmark"
                        size={15}
                        tintColorClassName="accent-primary-text"
                        weight="semibold"
                      />
                    ) : null}
                  </Pressable>
                ))}
              </SettingsSection>
            ) : (
              <>
                <SettingsSection title={gt("Model")}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt("Change model, {model}", {
                      model: selectedOption?.label ?? activeDraft.selection?.model ?? "",
                    })}
                    onPress={() => setDraft({ ...activeDraft, choosingModel: true })}
                    className="min-h-12 flex-row items-center gap-3 bg-grouped-card px-4 py-2 active:opacity-60"
                  >
                    {activeDraft.selection ? (
                      <ModelBrandIcon
                        model={activeDraft.selection.model}
                        driver={selectedOption?.providerDriver}
                        iconUrl={selectedOption?.providerIconUrl}
                        size={20}
                      />
                    ) : null}
                    <Text className="min-w-0 flex-1 text-base text-foreground" numberOfLines={1}>
                      {selectedOption?.label ?? activeDraft.selection?.model ?? gt("Choose model")}
                    </Text>
                    <SymbolView
                      name="chevron.right"
                      size={14}
                      tintColorClassName="accent-chevron"
                      weight="semibold"
                    />
                  </Pressable>
                </SettingsSection>
                {choices.length > 1 && activeDraft.selection && selectedOption ? (
                  <SettingsSection title={gt("Effort")}>
                    {choices.length <= 4 ? (
                      <SegmentedControl
                        variant="card"
                        options={choices.map((choice) => ({
                          value: choice.label,
                          label: choice.label,
                        }))}
                        selected={currentEffort}
                        onSelect={chooseEffort}
                      />
                    ) : (
                      <Menu
                        title={gt("Effort")}
                        actions={choices.map((choice) => ({
                          id: choice.label,
                          title: choice.label,
                          state: choice.label === currentEffort ? ("on" as const) : undefined,
                        }))}
                        onPressAction={({ nativeEvent }) => chooseEffort(nativeEvent.event)}
                      >
                        <View
                          accessibilityRole="button"
                          accessibilityLabel={gt("Effort: {effort}", { effort: currentEffort })}
                          className="min-h-12 flex-row items-center gap-2 px-4 py-3"
                        >
                          <Text className="flex-1 text-base text-foreground">{currentEffort}</Text>
                          <SymbolView
                            name="chevron.down"
                            size={13}
                            tintColorClassName="accent-chevron"
                            weight="semibold"
                          />
                        </View>
                      </Menu>
                    )}
                  </SettingsSection>
                ) : null}
                <SettingsSection title={gt("Display name (optional)")}>
                  <AppTextInput
                    accessibilityLabel={gt("Display name (optional)")}
                    value={activeDraft.label}
                    onChangeText={(label) => setDraft({ ...activeDraft, label })}
                    placeholder={selectedOption?.label ?? gt("Use model name")}
                    className="min-h-12 px-4 py-3 text-base text-foreground"
                  />
                </SettingsSection>
                <Button label={gt("Save")} disabled={!canSave} onPress={save} fullWidth />
              </>
            )}
          </ScrollView>
        </Sheet>
      ) : null}
    </SettingsScreen>
  );
}
