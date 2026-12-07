import { useAtomValue } from "@effect/atom-react";
import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  resolveEnvironmentMachineKind,
  type EnvironmentId,
  type ModelSelection,
  type ProviderInstanceId,
  type ProviderOptionDescriptor,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { getProviderOptionCurrentValue } from "@t3tools/shared/model";
import { AsyncResult } from "effect/reactivity";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Pressable, View, type TextInputInstance } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ENVIRONMENT_MACHINE_SYMBOLS } from "../../components/EnvironmentMachineSymbol";
import { ModelBrandIcon } from "../../components/ModelBrandIcon";
import { ProviderIcon } from "../../components/ProviderIcon";
import type { AppBarAction, AppBarMenu } from "../../components/ui/AppBar.types";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SearchField } from "../../components/ui/SearchField";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { Sheet } from "../../components/ui/Sheet";
import { cn } from "../../lib/cn";
import { buildModelOptions, type ModelOption } from "../../lib/modelOptions";
import {
  describeModelPresetEffort,
  MAX_MODEL_PRESETS,
  modelPresetEffortChoices,
  presetSelectionKey,
  resolveModelPreset,
  type ModelPreset,
} from "../../lib/modelPresets";
import { uuidv4 } from "../../lib/uuid";
import { useEnvironmentServerConfig } from "../../state/entities";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsDragHandle } from "./components/SettingsDragHandle";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import {
  ProviderModelRow,
  ProviderModelsSheet,
  useLegacyModelFavorites,
  useProviderModelWrites,
} from "./ProviderModelsSheet.halo";
import {
  applyModelPresetOptionChange,
  buildEnvironmentProviderEntries,
  describeModelCapabilities,
  describeModelPresetOptions,
  hasReasoningControl,
  modelPresetOptionDescriptors,
  type ProviderModelsEntry,
} from "./providerModelsLogic.halo";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";

type Tab = "switcher" | "catalog";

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
  const { availableTargets } = useSettingsEnvironmentFilter();
  const [environmentId, setEnvironmentId] = useState<EnvironmentId | null>(null);
  const [tab, setTab] = useState<Tab>("switcher");
  const environment =
    availableTargets.find((target) => target.environmentId === environmentId) ??
    availableTargets[0];
  const machineMenu: AppBarMenu | null =
    availableTargets.length > 1
      ? {
          title: gt`Choose environment`,
          icon: ENVIRONMENT_MACHINE_SYMBOLS[
            resolveEnvironmentMachineKind((environment ?? availableTargets[0]!).serverConfig)
          ],
          items: availableTargets.map((target) => ({
            id: target.environmentId,
            title: target.label,
            icon: ENVIRONMENT_MACHINE_SYMBOLS[resolveEnvironmentMachineKind(target.serverConfig)],
            selected: environment?.environmentId === target.environmentId,
            onPress: () => setEnvironmentId(target.environmentId),
          })),
        }
      : null;

  if (!environment) {
    return (
      <SettingsScreen title={gt`Models`}>
        <View className="px-7 pt-4">
          <Text className="text-foreground-muted">
            {gt`Connect an environment to choose your models.`}
          </Text>
        </View>
      </SettingsScreen>
    );
  }
  return (
    <EnvironmentModelsScreen
      key={environment.environmentId}
      environment={environment}
      showEnvironmentLabel={availableTargets.length > 1}
      machineMenu={machineMenu}
      tab={tab}
      onTabChange={setTab}
    />
  );
}

function EnvironmentModelsScreen(props: {
  readonly environment: SettingsTarget;
  readonly showEnvironmentLabel: boolean;
  readonly machineMenu: AppBarMenu | null;
  readonly tab: Tab;
  readonly onTabChange: (tab: Tab) => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { environment } = props;
  const environmentId = environment.environmentId;
  const canRefreshProviders = useAtomValue(
    serverEnvironment.refreshProviders.permissionAtom(environmentId),
  );
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders);
  const [refreshing, setRefreshing] = useState(false);
  const refresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    await refreshProviders({ environmentId, input: { refreshModels: true } });
    setRefreshing(false);
  };
  const connected = environment.connection.phase === "connected";
  const actions: AppBarAction[] =
    connected && canRefreshProviders
      ? [
          {
            accessibilityLabel: gt`Refresh models`,
            icon: "arrow.clockwise",
            loading: refreshing,
            disabled: refreshing,
            onPress: () => void refresh(),
          },
        ]
      : [];
  const switcher = useModelSwitcher(environment);

  return (
    <SettingsScreen
      title={gt`Models`}
      {...(props.machineMenu ? { menus: [props.machineMenu] } : {})}
      {...(actions.length > 0 ? { actions } : {})}
    >
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-3 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SegmentedControl
          variant="card"
          options={[
            { value: "switcher" as const, label: gt`Model switcher` },
            { value: "catalog" as const, label: gt`All models` },
          ]}
          selected={props.tab}
          onSelect={props.onTabChange}
        />
        {props.tab === "switcher" ? (
          <ModelSwitcherSection
            environment={environment}
            showEnvironmentLabel={props.showEnvironmentLabel}
            switcher={switcher}
          />
        ) : (
          <AllModelsSection environment={environment} switcher={switcher} />
        )}
      </ScrollView>
      {switcher.draftSheet}
    </SettingsScreen>
  );
}

function useModelSwitcher(environment: SettingsTarget) {
  const gt = useGT();
  const m = useMessages();
  const environmentId = environment.environmentId;
  const [draft, setDraft] = useState<Draft | null>(null);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const ready = AsyncResult.isSuccess(preferences) && !preferences.waiting;
  const allPresets = AsyncResult.isSuccess(preferences)
    ? (preferences.value.modelPresets ?? [])
    : [];
  const presets = allPresets.filter((preset) => preset.environmentId === environmentId);
  const serverConfig = useEnvironmentServerConfig(environmentId);
  const options = buildModelOptions(serverConfig, null, undefined, null);
  const selectedOption = draft?.selection
    ? options.find(
        (option) =>
          option.selection.instanceId === draft.selection?.instanceId &&
          option.selection.model === draft.selection?.model,
      )
    : undefined;
  const optionDescriptors =
    selectedOption && draft?.selection
      ? modelPresetOptionDescriptors(selectedOption, draft.selection)
      : [];

  const updatePresets = (transform: (current: readonly ModelPreset[]) => readonly ModelPreset[]) =>
    savePreferences({
      transform: (current) => ({ modelPresets: transform(current.modelPresets ?? []) }),
    });
  const isResolvable = (selection: ModelSelection, id: string) =>
    resolveModelPreset({ id, environmentId, selection }, options) !== null;
  const save = () => {
    if (!draft?.selection || !selectedOption || !isResolvable(draft.selection, draft.id)) return;
    const preset: ModelPreset = {
      id: draft.id,
      environmentId,
      selection: draft.selection,
      ...(draft.label.trim() ? { label: draft.label.trim() } : {}),
    };
    void updatePresets((current) => {
      if (draft.isNew) {
        return current.filter((entry) => entry.environmentId === environmentId).length <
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
  const canSave =
    draft !== null &&
    !draft.choosingModel &&
    ready &&
    selectedOption !== undefined &&
    draft.selection !== null &&
    isResolvable(draft.selection, draft.id);
  const optionFor = (model: ServerProviderModel, instanceId: ProviderInstanceId) =>
    options.find(
      (option) =>
        !option.isUnavailable &&
        option.selection.instanceId === instanceId &&
        option.slug === model.slug,
    );
  const canAddPreset = ready && presets.length < MAX_MODEL_PRESETS;
  const addPresetFor = (option: ModelOption) => {
    if (!canAddPreset) return;
    void updatePresets((current) =>
      current.filter((entry) => entry.environmentId === environmentId).length < MAX_MODEL_PRESETS
        ? [...current, { id: uuidv4(), environmentId, selection: option.selection }]
        : current,
    );
  };
  const changeOption = (descriptor: ProviderOptionDescriptor, value: string | boolean) => {
    if (!draft?.selection || !selectedOption) return;
    setDraft({
      ...draft,
      selection: applyModelPresetOptionChange(selectedOption, draft.selection, {
        id: descriptor.id,
        value,
      }),
    });
  };

  const draftSheet = draft ? (
    <Sheet title={draft.isNew ? gt`Add model` : gt`Edit model`} onClose={() => setDraft(null)}>
      <ScrollView
        key={draft.choosingModel ? "models" : "form"}
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-4 px-5 pt-2 pb-8"
      >
        {draft.choosingModel ? (
          <SettingsSection
            footer={
              options.length === 0 ? gt`No models are available on this environment.` : undefined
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
                    setDraft({ ...draft, choosingModel: false });
                    return;
                  }
                  const variants = modelPresetEffortChoices(option);
                  const current = describeModelPresetEffort(option, option.selection);
                  setDraft({
                    ...draft,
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
            <SettingsSection title={gt`Model`}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Change model, ${{ model: selectedOption?.label ?? draft.selection?.model ?? "" }}`}
                onPress={() => setDraft({ ...draft, choosingModel: true })}
                className="min-h-12 flex-row items-center gap-3 bg-grouped-card px-4 py-2 active:opacity-60"
              >
                {draft.selection ? (
                  <ModelBrandIcon
                    model={draft.selection.model}
                    driver={selectedOption?.providerDriver}
                    iconUrl={selectedOption?.providerIconUrl}
                    size={20}
                  />
                ) : null}
                <Text className="min-w-0 flex-1 text-base text-foreground" numberOfLines={1}>
                  {selectedOption?.label ?? draft.selection?.model ?? gt`Choose model`}
                </Text>
                <SymbolView
                  name="chevron.right"
                  size={14}
                  tintColorClassName="accent-chevron"
                  weight="semibold"
                />
              </Pressable>
            </SettingsSection>
            {draft.selection && selectedOption ? (
              <PresetOptionControls
                descriptors={optionDescriptors}
                selection={draft.selection}
                onChange={changeOption}
              />
            ) : null}
            <SettingsSection title={gt`Display name (optional)`}>
              <AppTextInput
                accessibilityLabel={gt`Display name (optional)`}
                value={draft.label}
                onChangeText={(label) => setDraft({ ...draft, label })}
                placeholder={selectedOption?.label ?? gt`Use model name`}
                className="min-h-12 px-4 py-3 text-base text-foreground"
              />
            </SettingsSection>
            <Button label={gt`Save`} disabled={!canSave} onPress={save} fullWidth />
          </>
        )}
      </ScrollView>
    </Sheet>
  ) : null;

  return {
    ready,
    presets,
    options,
    draft,
    setDraft,
    updatePresets,
    draftSheet,
    optionFor,
    canAddPreset,
    addPresetFor,
    describe: (option: ModelOption, selection: ModelSelection) =>
      describeModelPresetOptions(option, selection, m),
  };
}

type ModelSwitcher = ReturnType<typeof useModelSwitcher>;

/** Every option the preset can pin: effort first, then any other choice or toggle. */
function PresetOptionControls(props: {
  readonly descriptors: ReadonlyArray<ProviderOptionDescriptor>;
  readonly selection: ModelSelection;
  readonly onChange: (descriptor: ProviderOptionDescriptor, value: string | boolean) => void;
}) {
  const gt = useGT();
  const selects = props.descriptors.filter(
    (descriptor): descriptor is Extract<ProviderOptionDescriptor, { type: "select" }> =>
      descriptor.type === "select" && descriptor.options.length > 1,
  );
  const toggles = props.descriptors.filter((descriptor) => descriptor.type === "boolean");
  return (
    <>
      {selects.map((descriptor) => {
        const current = getProviderOptionCurrentValue(descriptor, props.selection);
        const currentLabel =
          descriptor.options.find((choice) => choice.id === current)?.label ?? "";
        const isEffort =
          descriptor.role === "reasoning" ||
          descriptor.id === "reasoningEffort" ||
          descriptor.id === "effort";
        const title = isEffort ? gt`Effort` : descriptor.label;
        return (
          <SettingsSection key={descriptor.id} title={title}>
            {descriptor.options.length <= 4 ? (
              <SegmentedControl
                variant="card"
                options={descriptor.options.map((choice) => ({
                  value: choice.id,
                  label: choice.label,
                }))}
                selected={typeof current === "string" ? current : ""}
                onSelect={(value) => props.onChange(descriptor, value)}
              />
            ) : (
              <Menu
                title={title}
                actions={descriptor.options.map((choice) => ({
                  id: choice.id,
                  title: choice.label,
                  state: choice.id === current ? ("on" as const) : undefined,
                }))}
                onPressAction={({ nativeEvent }) => props.onChange(descriptor, nativeEvent.event)}
              >
                <View
                  accessibilityRole="button"
                  accessibilityLabel={`${title}: ${currentLabel}`}
                  className="min-h-12 flex-row items-center gap-2 px-4 py-3"
                >
                  <Text className="flex-1 text-base text-foreground">{currentLabel}</Text>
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
        );
      })}
      {toggles.length > 0 ? (
        <SettingsSection title={gt`Options`}>
          {toggles.map((descriptor, index) => (
            <View
              key={descriptor.id}
              className={index > 0 ? "border-t border-border-subtle" : undefined}
            >
              <SettingsSwitchRow
                label={descriptor.label}
                {...(descriptor.description ? { subtitle: descriptor.description } : {})}
                value={getProviderOptionCurrentValue(descriptor, props.selection) === true}
                onValueChange={(value) => props.onChange(descriptor, value)}
              />
            </View>
          ))}
        </SettingsSection>
      ) : null}
    </>
  );
}

function ModelSwitcherSection(props: {
  readonly environment: SettingsTarget;
  readonly showEnvironmentLabel: boolean;
  readonly switcher: ModelSwitcher;
}) {
  const gt = useGT();
  const { environment, switcher } = props;
  const { ready, presets, options, updatePresets, setDraft } = switcher;
  const environmentId = environment.environmentId;
  const [drag, setDrag] = useState<{ id: string; from: number; translation: number } | null>(null);
  const [heights, setHeights] = useState<ReadonlyMap<string, number>>(() => new Map());

  const move = (id: string, to: number) =>
    updatePresets((current) => {
      const indexes = current.flatMap((preset, index) =>
        preset.environmentId === environmentId ? [index] : [],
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

  const presetName = (preset: ModelPreset, option: ModelOption | null) =>
    preset.label || option?.shortName || option?.label || preset.selection.model;
  const remove = (preset: ModelPreset) => {
    void updatePresets((current) =>
      current.filter((entry) => entry.id !== preset.id || entry.environmentId !== environmentId),
    );
    if (switcher.draft?.id === preset.id) setDraft(null);
  };
  const toggleDefault = (preset: ModelPreset) => {
    const nextDefault = !preset.isDefault;
    void updatePresets((current) =>
      current.map((entry) => {
        if (entry.environmentId !== environmentId) return entry;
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

  return (
    <SettingsSection
      title={props.showEnvironmentLabel ? environment.label : undefined}
      footer={gt`The composer's model slider shows these, in this order. New chats start on your default. Without one, they start on the model you used last.`}
    >
      {presets.map((preset, index) => {
        const option = resolveModelPreset(preset, options);
        const name = presetName(preset, option);
        const effort = option ? switcher.describe(option, preset.selection) : "";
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
            <View className="min-h-12 flex-row items-center bg-grouped-card">
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Remove ${{ name }}`}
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
                    title: preset.isDefault ? gt`Remove default` : gt`Set as default`,
                    image: preset.isDefault ? "star.slash" : "star",
                  },
                  { id: "edit", title: gt`Edit`, image: "pencil" },
                  {
                    id: "remove",
                    title: gt`Remove`,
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
                    preset.isDefault ? gt({ context: "badge on the default model" })`Default` : "",
                  ]
                    .filter(Boolean)
                    .join(", ")}
                  accessibilityHint={gt`Edits this model. Touch and hold for more.`}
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
                        {gt`Unavailable on this environment`}
                      </Text>
                    ) : preset.label && preset.label !== option.label ? (
                      <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                        {option.label}
                      </Text>
                    ) : null}
                  </View>
                  {preset.isDefault ? (
                    <Text className="text-xs text-foreground-muted">
                      {gt({ context: "badge on the default model" })`Default`}
                    </Text>
                  ) : null}
                  {effort ? (
                    <Text className="max-w-[45%] text-sm text-foreground-muted" numberOfLines={1}>
                      {effort}
                    </Text>
                  ) : null}
                </Pressable>
              </Menu>
              {ready && presets.length > 1 ? (
                <SettingsDragHandle
                  title={name}
                  canMoveUp={index > 0}
                  canMoveDown={index < presets.length - 1}
                  onStart={() => setDrag({ id: preset.id, from: index, translation: 0 })}
                  onMove={(translation) => setDrag({ id: preset.id, from: index, translation })}
                  onEnd={(translation, cancelled) => {
                    const to = cancelled ? index : dropIndex(index, translation);
                    if (to === index) {
                      setDrag(null);
                      return;
                    }
                    const drop = { id: preset.id, from: index, translation };
                    setDrag(drop);
                    void move(preset.id, to).finally(() => {
                      setDrag((current) => (current === drop ? null : current));
                    });
                  }}
                  onStep={(direction) => {
                    void move(preset.id, index + (direction === "up" ? -1 : 1));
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
            environmentId,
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
        <Text className="flex-1 text-base text-primary-text">{gt`Add model`}</Text>
        <Text className="text-sm text-foreground-muted">
          {gt`${{ count: presets.length }} of ${{ max: MAX_MODEL_PRESETS }}`}
        </Text>
      </Pressable>
    </SettingsSection>
  );
}

function AllModelsSection(props: {
  readonly environment: SettingsTarget;
  readonly switcher: ModelSwitcher;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environment, switcher } = props;
  const environmentId = environment.environmentId;
  const serverConfig = useEnvironmentServerConfig(environmentId);
  const legacyFavorites = useLegacyModelFavorites();
  const entries = buildEnvironmentProviderEntries(serverConfig, { legacyFavorites, resolve: m });
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const writes = useProviderModelWrites(environmentId);
  const [query, setQuery] = useState("");
  const searchRef = useRef<TextInputInstance | null>(null);
  const [openInstanceId, setOpenInstanceId] = useState<ProviderInstanceId | null>(null);
  const openEntry = entries.find((entry) => entry.instanceId === openInstanceId);
  const normalizedQuery = query.trim().toLowerCase();

  const providerSummary = (entry: ProviderModelsEntry) => {
    const hidden = entry.modelsForDisplay.filter(
      (model) => !model.isCustom && entry.hiddenModels.includes(model.slug),
    ).length;
    return [
      gt`${plural(
        { count: entry.modelsForDisplay.length },
        {
          one: part`${{ count: entry.modelsForDisplay.length }} model`,
          other: part`${{ count: entry.modelsForDisplay.length }} models`,
        },
      )}`,
      hidden > 0
        ? gt`${plural({ count: hidden }, { other: part`${{ count: hidden }} hidden` })}`
        : null,
      entry.statusSummary,
    ]
      .filter(Boolean)
      .join(" · ");
  };
  const matches = normalizedQuery
    ? entries.flatMap((entry) => {
        const models = entry.modelsForDisplay.filter(
          (model) =>
            model.name.toLowerCase().includes(normalizedQuery) ||
            model.slug.toLowerCase().includes(normalizedQuery),
        );
        return models.length > 0 ? [{ entry, models }] : [];
      })
    : [];
  const addToSwitcher = (entry: ProviderModelsEntry) => ({
    onAddToSwitcher: (model: ServerProviderModel) => {
      const option = switcher.optionFor(model, entry.instanceId);
      if (option) switcher.addPresetFor(option);
    },
    canAddToSwitcher: (model: ServerProviderModel) => {
      if (!switcher.canAddPreset) return false;
      const option = switcher.optionFor(model, entry.instanceId);
      if (!option) return false;
      const targetKey = presetSelectionKey(option.selection, option);
      return !switcher.presets.some(
        (preset) => presetSelectionKey(preset.selection, option) === targetKey,
      );
    },
  });

  return (
    <>
      <SearchField
        autoFocus={false}
        inputRef={searchRef}
        value={query}
        onChangeText={setQuery}
        placeholder={gt`Search models`}
        accessibilityLabel={gt`Search models`}
        clearAccessibilityLabel={gt`Clear search`}
        containerClassName="flex-none"
      />
      {writes.error ? <ErrorBanner message={writes.error} /> : null}
      {normalizedQuery ? (
        matches.length === 0 ? (
          <Text className="px-2 text-sm text-foreground-muted">{gt`No models match.`}</Text>
        ) : (
          matches.map(({ entry, models }) => {
            const flagMissingReasoning = entry.modelsForDisplay.some(hasReasoningControl);
            return (
              <SettingsSection key={entry.instanceId} title={entry.displayName}>
                {models.map((model, index) => (
                  <ProviderModelRow
                    key={model.slug}
                    model={model}
                    separated={index > 0}
                    isHidden={!model.isCustom && entry.hiddenModels.includes(model.slug)}
                    isFavorite={entry.favoriteModels.includes(model.slug)}
                    capabilityLabels={describeModelCapabilities(model, flagMissingReasoning, m)}
                    canWritePreferences={canWriteSettings && !entry.preferencesLocked}
                    canWriteFavorites={canWriteSettings && !entry.favoritesLocked}
                    onPress={() => setOpenInstanceId(entry.instanceId)}
                    onToggleFavorite={() =>
                      void writes.toggleFavorite(entry.instanceId, model.slug)
                    }
                    onSetHidden={(hidden) =>
                      void writes.setHidden(entry.instanceId, [model.slug], () => hidden)
                    }
                  />
                ))}
              </SettingsSection>
            );
          })
        )
      ) : (
        <SettingsSection
          title={gt`Providers`}
          footer={gt`Model visibility, favorites, order, and custom models are saved on the selected environment and shared across connected devices.`}
        >
          {entries.length === 0 ? (
            <Text className="px-4 py-3 text-sm text-foreground-muted">
              {gt`No providers are available on this environment.`}
            </Text>
          ) : (
            entries.map((entry, index) => (
              <Pressable
                key={entry.instanceId}
                accessibilityRole="button"
                accessibilityLabel={`${entry.displayName}, ${providerSummary(entry)}`}
                onPress={() => setOpenInstanceId(entry.instanceId)}
                className={cn(
                  "min-h-14 flex-row items-center gap-3 bg-grouped-card px-4 py-2 active:opacity-60",
                  index > 0 && "border-t border-border-subtle",
                  !entry.enabled && "opacity-70",
                )}
              >
                <ProviderIcon provider={entry.driver} iconUrl={entry.iconUrl} size={20} />
                <View className="min-w-0 flex-1">
                  <Text className="text-base text-foreground" numberOfLines={1}>
                    {entry.displayName}
                  </Text>
                  <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                    {providerSummary(entry)}
                  </Text>
                </View>
                <SymbolView
                  name="chevron.right"
                  size={14}
                  tintColorClassName="accent-chevron"
                  weight="semibold"
                />
              </Pressable>
            ))
          )}
        </SettingsSection>
      )}
      {openEntry ? (
        <ProviderModelsSheet
          environmentId={environmentId}
          entry={openEntry}
          canWriteSettings={canWriteSettings}
          canManageProviders={canManageProviders}
          onClose={() => setOpenInstanceId(null)}
          {...addToSwitcher(openEntry)}
        />
      ) : null}
    </>
  );
}
