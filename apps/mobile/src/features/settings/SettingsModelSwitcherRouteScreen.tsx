import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ModelSelection } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRow } from "../../components/ui/ListRow";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { buildModelOptions } from "../../lib/modelOptions";
import {
  describeModelPresetEffort,
  MAX_MODEL_PRESETS,
  modelPresetEffortChoices,
  resolveModelPreset,
  SUGGESTED_MODEL_PRESETS,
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
  const [drag, setDrag] = useState<{ id: string; from: number; translation: number } | null>(null);
  const [heights, setHeights] = useState<ReadonlyMap<string, number>>(() => new Map());
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const ready = AsyncResult.isSuccess(preferences) && !preferences.waiting;
  const allPresets = AsyncResult.isSuccess(preferences)
    ? (preferences.value.modelPresets ?? [])
    : [];
  const environment =
    availableTargets.find((target) => target.environmentId === environmentId) ??
    (environmentId === null ? availableTargets[0] : undefined);
  const presets = allPresets.filter(
    (preset) => preset.environmentId === environment?.environmentId,
  );
  const serverConfig = useEnvironmentServerConfig(environment?.environmentId ?? null);
  const options = buildModelOptions(serverConfig, null, undefined, null);
  const selectedOption = draft?.selection
    ? options.find(
        (option) =>
          option.selection.instanceId === draft.selection?.instanceId &&
          option.selection.model === draft.selection?.model,
      )
    : undefined;
  const choices = selectedOption ? modelPresetEffortChoices(selectedOption) : [];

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
  const dragFrom = drag && presets[drag.from]?.id === drag.id ? drag.from : -1;
  const dragTo = drag && dragFrom >= 0 ? dropIndex(dragFrom, drag.translation) : -1;
  const save = () => {
    if (
      !draft?.selection ||
      !environment ||
      !selectedOption ||
      !resolveModelPreset(
        { id: draft.id, environmentId: environment.environmentId, selection: draft.selection },
        options,
      )
    )
      return;
    const preset: ModelPreset = {
      id: draft.id,
      environmentId: environment.environmentId,
      selection: draft.selection,
      ...(draft.label.trim() ? { label: draft.label.trim() } : {}),
    };
    void updatePresets((current) => {
      if (draft.isNew) {
        return current.filter((entry) => entry.environmentId === environment.environmentId).length <
          MAX_MODEL_PRESETS
          ? [...current, preset]
          : current;
      }
      return current.map((entry) =>
        entry.id === preset.id && entry.environmentId === preset.environmentId ? preset : entry,
      );
    });
    setDraft(null);
  };

  return (
    <SettingsScreen title={gt("Model Switcher")}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-3 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {availableTargets.length === 0 ? (
          <Text className="px-2 text-foreground-muted">
            {gt("Connect an environment to configure model presets.")}
          </Text>
        ) : (
          <SettingsSection title={gt("Environment")}>
            {availableTargets.map((target, index) => (
              <ListChoiceRow
                key={target.environmentId}
                label={target.label}
                selected={environment?.environmentId === target.environmentId}
                separated={index > 0}
                onPress={() => {
                  setEnvironmentId(target.environmentId);
                  setDraft(null);
                  setDrag(null);
                }}
              />
            ))}
          </SettingsSection>
        )}
        {environment ? (
          <>
            <SettingsSection
              title={gt("Presets")}
              footer={gt("Choose up to {max} presets per environment. We recommend {suggested}.", {
                max: MAX_MODEL_PRESETS,
                suggested: SUGGESTED_MODEL_PRESETS,
              })}
            >
              {presets.map((preset, index) => {
                const option = resolveModelPreset(preset, options);
                const effort = option ? describeModelPresetEffort(option, preset.selection) : "";
                const description = option
                  ? [option.providerLabel, option.label, effort].filter(Boolean).join(" · ")
                  : gt("Unavailable: {provider} · {model}", {
                      provider: preset.selection.instanceId,
                      model: preset.selection.model,
                    });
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
                              ? (drag?.translation ?? 0)
                              : dragFrom < dragTo && index > dragFrom && index <= dragTo
                                ? -(heights.get(drag!.id) ?? 0)
                                : dragFrom > dragTo && index < dragFrom && index >= dragTo
                                  ? (heights.get(drag!.id) ?? 0)
                                  : 0,
                        },
                      ],
                    }}
                  >
                    <View className="flex-row items-center bg-grouped-card">
                      <View className="min-w-0 flex-1">
                        <ListRow
                          label={preset.label || option?.label || preset.selection.model}
                          description={description}
                          disabled={!ready}
                          onPress={() =>
                            setDraft({
                              id: preset.id,
                              selection: preset.selection,
                              label: preset.label ?? "",
                              isNew: false,
                              choosingModel: false,
                            })
                          }
                        />
                      </View>
                      {ready && presets.length > 1 ? (
                        <SettingsDragHandle
                          title={preset.label || option?.label || preset.selection.model}
                          canMoveUp={index > 0}
                          canMoveDown={index < presets.length - 1}
                          onStart={() => setDrag({ id: preset.id, from: index, translation: 0 })}
                          onMove={(translation) =>
                            setDrag({ id: preset.id, from: index, translation })
                          }
                          onEnd={(translation, cancelled) => {
                            const to = cancelled ? index : dropIndex(index, translation);
                            if (to === index) {
                              setDrag(null);
                              return;
                            }
                            const drop = { id: preset.id, from: index, translation };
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
                      ) : null}
                    </View>
                    <ListActionRow
                      tone="danger"
                      label={gt("Remove {name}", {
                        name: preset.label || option?.label || preset.selection.model,
                      })}
                      disabled={!ready}
                      onPress={() => {
                        void updatePresets((current) =>
                          current.filter(
                            (entry) =>
                              entry.id !== preset.id ||
                              entry.environmentId !== environment.environmentId,
                          ),
                        );
                        if (draft?.id === preset.id) setDraft(null);
                      }}
                    />
                  </View>
                );
              })}
              {presets.length > 0 ? <View className="border-t border-border-subtle" /> : null}
              <ListRow
                label={gt("Add preset")}
                icon="plus"
                disabled={!ready || presets.length >= MAX_MODEL_PRESETS}
                onPress={() =>
                  setDraft({
                    id: uuidv4(),
                    selection: null,
                    label: "",
                    isNew: true,
                    choosingModel: false,
                  })
                }
              />
            </SettingsSection>
            {draft ? (
              <>
                <SettingsSection title={gt("Display name (optional)")}>
                  <AppTextInput
                    accessibilityLabel={gt("Display name (optional)")}
                    value={draft.label}
                    onChangeText={(label) => setDraft({ ...draft, label })}
                    placeholder={gt("Use model name")}
                    className="min-h-12 px-4 py-3 text-base text-foreground"
                  />
                </SettingsSection>
                <SettingsSection
                  title={gt("Model")}
                  footer={
                    options.length === 0
                      ? gt("No models are available on this environment.")
                      : undefined
                  }
                >
                  {draft.choosingModel ? (
                    options.map((option, index) => (
                      <ListChoiceRow
                        key={option.key}
                        label={option.label}
                        description={option.providerLabel}
                        selected={selectedOption?.key === option.key}
                        separated={index > 0}
                        onPress={() => {
                          const variants = modelPresetEffortChoices(option);
                          const effort = describeModelPresetEffort(option, option.selection);
                          setDraft({
                            ...draft,
                            choosingModel: false,
                            selection:
                              (variants.find((choice) => choice.label === effort) ?? variants[0])
                                ?.selection ?? option.selection,
                          });
                        }}
                      />
                    ))
                  ) : (
                    <ListRow
                      label={selectedOption?.label ?? draft.selection?.model ?? gt("Choose model")}
                      description={selectedOption?.providerLabel}
                      disabled={options.length === 0}
                      onPress={() => setDraft({ ...draft, choosingModel: true })}
                    />
                  )}
                </SettingsSection>
                {!draft.choosingModel && choices.length > 1 ? (
                  <SettingsSection title={gt("Effort")}>
                    {choices.map((choice, index) => (
                      <ListChoiceRow
                        key={choice.label}
                        label={choice.label}
                        selected={
                          draft.selection !== null &&
                          describeModelPresetEffort(selectedOption!, draft.selection) ===
                            choice.label
                        }
                        separated={index > 0}
                        onPress={() => setDraft({ ...draft, selection: choice.selection })}
                      />
                    ))}
                  </SettingsSection>
                ) : null}
                <SettingsSection>
                  <ListRow
                    label={gt("Save preset")}
                    disabled={
                      draft.choosingModel ||
                      !ready ||
                      !selectedOption ||
                      !draft.selection ||
                      !resolveModelPreset(
                        {
                          id: draft.id,
                          environmentId: environment.environmentId,
                          selection: draft.selection,
                        },
                        options,
                      )
                    }
                    onPress={save}
                  />
                  <ListRow label={gt("Cancel")} onPress={() => setDraft(null)} />
                </SettingsSection>
              </>
            ) : null}
          </>
        ) : null}
      </ScrollView>
    </SettingsScreen>
  );
}
