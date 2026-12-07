import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ProviderInstanceId,
  ProviderInstanceMutation,
  ServerProviderModel,
  ServerSettingsPatch,
} from "@t3tools/contracts";
import type { CustomModelDefinition } from "@t3tools/shared/model";
import {
  modelFavoriteChanges,
  resolveModelFavoriteSlug,
  resolveModelPreferences,
} from "@t3tools/shared/serverSettings";
import { AsyncResult } from "effect/reactivity";
import * as Haptics from "expo-haptics";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { use, useRef, useState } from "react";
import { Pressable, View, type TextInputInstance } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ControlPill } from "../../components/ui/ControlPill";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SearchField } from "../../components/ui/SearchField";
import { Sheet } from "../../components/ui/Sheet";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { m as resolveMessage } from "../../i18n/messages";
import { cn } from "../../lib/cn";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { CustomModelEditorView } from "./CustomModelEditorSheet.halo";
import {
  CUSTOM_MODEL_PLACEHOLDER_BY_KIND,
  MODEL_FILTER_THRESHOLD,
  customModelsKey,
  deriveProviderModelsForDisplay,
  describeModelCapabilities,
  groupModelsForDisplay,
  hasReasoningControl,
  moveModelInGroup,
  nextConfigBlobWithCustomModels,
  nextHiddenModelsForBulkToggle,
  nextInstanceWithEnabled,
  pendingCustomModelSaves,
  settleCustomModelSave,
  validateNewCustomModelSlug,
  type CustomModelSave,
  type ModelGroup,
  type ProviderModelsEntry,
} from "./providerModelsLogic.halo";

const EMPTY_FAVORITES: ReadonlyArray<{
  readonly provider: ProviderInstanceId;
  readonly model: string;
}> = [];

/** The legacy device favorites the server adopts on the first favorite written from here. */
export function useLegacyModelFavorites() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences)
    ? (preferences.value.modelFavorites ?? EMPTY_FAVORITES)
    : EMPTY_FAVORITES;
}

/**
 * Writes model preferences and provider instances on one environment. Each write reads the
 * latest config, so rapid taps build on each other, and a failure shows instead of vanishing.
 */
export function useProviderModelWrites(environmentId: EnvironmentId) {
  const gt = useGT();
  const registry = use(RegistryContext);
  const legacyFavorites = useLegacyModelFavorites();
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
    reportDefect: false,
  });
  const [error, setError] = useState<string | null>(null);
  const currentConfig = () => registry.get(environmentServerConfigsAtom).get(environmentId);
  const run = async (
    patch: ServerSettingsPatch,
    providerInstanceMutation?: ProviderInstanceMutation,
  ): Promise<boolean> => {
    setError(null);
    const result = await updateSettings({
      environmentId,
      input: { patch, ...(providerInstanceMutation ? { providerInstanceMutation } : {}) },
    });
    if (AsyncResult.isSuccess(result)) return true;
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, resolveMessage) ?? failure.message)
          : gt`Could not save the model settings.`,
      );
    }
    return false;
  };
  /** Stars or unstars a model; without `favorite`, flips what the latest config holds. */
  const toggleFavorite = (instanceId: ProviderInstanceId, slug: string, favorite?: boolean) => {
    const config = currentConfig();
    if (!config) return Promise.resolve(false);
    const favorites = resolveModelPreferences(config.settings, {
      favorites: [...legacyFavorites],
    }).favorites;
    const isFavorite = favorites.some(
      (favorite) =>
        favorite.provider === instanceId &&
        resolveModelFavoriteSlug(config.providers, favorite) === slug,
    );
    void Haptics.selectionAsync();
    return run({
      setModelFavorites: modelFavoriteChanges(
        config.providers,
        favorites,
        { provider: instanceId, model: slug },
        favorite ?? !isFavorite,
      ),
      ...(config.settings.favorites === null ? { migrateModelPreferences: { favorites } } : {}),
    });
  };
  const setHidden = (
    instanceId: ProviderInstanceId,
    slugs: ReadonlyArray<string>,
    hidden: (slug: string) => boolean,
  ) => {
    void Haptics.selectionAsync();
    return run({
      setModelsHidden: slugs.map((model) => ({
        provider: instanceId,
        model,
        hidden: hidden(model),
      })),
    });
  };
  const setOrder = (instanceId: ProviderInstanceId, modelOrder: ReadonlyArray<string>) =>
    run({ setProviderModelOrder: { provider: instanceId, modelOrder: [...modelOrder] } });
  const mutateInstance = (mutation: ProviderInstanceMutation) => run({}, mutation);
  return {
    error,
    clearError: () => setError(null),
    toggleFavorite,
    setHidden,
    setOrder,
    mutateInstance,
    currentConfig,
  };
}

/**
 * Every save writes the whole custom list, so the next edit starts from the last list sent until
 * the config stream echoes it, which can land before or after the save's reply.
 */
function useCustomModelSaves(
  stored: ReadonlyArray<CustomModelDefinition>,
  save: (next: ReadonlyArray<CustomModelDefinition>) => Promise<boolean>,
) {
  const [saves, setSaves] = useState<ReadonlyArray<CustomModelSave>>([]);
  const storedKey = customModelsKey(stored);
  const [previousStoredKey, setPreviousStoredKey] = useState(storedKey);
  if (previousStoredKey !== storedKey) {
    setPreviousStoredKey(storedKey);
    setSaves((list) => pendingCustomModelSaves(list, storedKey));
  }
  const current = saves.at(-1)?.models ?? stored;
  const update = async (next: ReadonlyArray<CustomModelDefinition>) => {
    const sent: CustomModelSave = { models: next, key: customModelsKey(next) };
    setSaves((list) => [...list, sent]);
    const saved = await save(next);
    setSaves((list) => settleCustomModelSave(list, sent, saved));
    return saved;
  };
  return [current, update] as const;
}

export function ProviderModelsSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly entry: ProviderModelsEntry;
  readonly canWriteSettings: boolean;
  readonly canManageProviders: boolean;
  readonly onClose: () => void;
  /** Offered on rows the switcher can still take. */
  readonly onAddToSwitcher?: (model: ServerProviderModel) => void;
  readonly canAddToSwitcher?: (model: ServerProviderModel) => boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { entry } = props;
  const writes = useProviderModelWrites(props.environmentId);
  const canWritePreferences = props.canWriteSettings && !entry.preferencesLocked;
  const canWriteFavorites = props.canWriteSettings && !entry.favoritesLocked;
  const canEditInstance =
    props.canManageProviders && !entry.managedInstanceLocked && entry.driverKind !== null;
  const canManageCustomModels = entry.canManageCustomModels && canEditInstance;

  const [customModels, updateCustomModels] = useCustomModelSaves(entry.customModels, (next) => {
    const driverKind = entry.driverKind;
    if (!driverKind) return Promise.resolve(false);
    // The latest stored instance, so a save never rolls back another field written meanwhile.
    const instance = writes.currentConfig()?.settings.providerInstances[entry.instanceId] ??
      entry.explicitInstance ?? { driver: driverKind };
    return writes.mutateInstance({
      operation: "upsert",
      instanceId: entry.instanceId,
      instance: nextConfigBlobWithCustomModels(instance, next),
    });
  });
  const models = entry.canManageCustomModels
    ? deriveProviderModelsForDisplay({ liveModels: entry.liveProvider?.models, customModels })
    : entry.modelsForDisplay;

  const [filter, setFilter] = useState("");
  const filterRef = useRef<TextInputInstance | null>(null);
  const [adding, setAdding] = useState(false);
  const [input, setInput] = useState("");
  const [addError, setAddError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const addAttempt = useRef(0);
  const editAttempt = useRef(0);
  const [editingSlug, setEditingSlug] = useState<string | null>(null);
  const [editSaving, setEditSaving] = useState(false);
  const [enabledPending, setEnabledPending] = useState(false);
  // A row toggled on its own keeps its placement until a bulk toggle or reopen regroups the list.
  const [heldPlacements, setHeldPlacements] = useState<ReadonlyMap<string, boolean>>(
    () => new Map(),
  );

  const hiddenSet = new Set(entry.hiddenModels);
  const favoriteSet = new Set(entry.favoriteModels);
  const grouped = groupModelsForDisplay(models, {
    favoriteModels: entry.favoriteModels,
    hiddenModels: entry.hiddenModels,
    modelOrder: entry.modelOrder,
    heldPlacements,
  });
  const builtInModels = models.filter((model) => !model.isCustom);
  const allBuiltInHidden =
    builtInModels.length > 0 && builtInModels.every((model) => hiddenSet.has(model.slug));
  const flagMissingReasoning = models.some(hasReasoningControl);
  const showFilter = models.length > MODEL_FILTER_THRESHOLD;
  const normalizedFilter = filter.trim().toLowerCase();
  const isFiltering = showFilter && normalizedFilter.length > 0;
  const visibleModels = isFiltering
    ? grouped.displayModels.filter(
        (model) =>
          model.name.toLowerCase().includes(normalizedFilter) ||
          model.slug.toLowerCase().includes(normalizedFilter),
      )
    : grouped.displayModels;
  const editingEntry =
    canManageCustomModels && editingSlug !== null
      ? customModels.find((custom) => custom.slug === editingSlug)
      : undefined;

  const setHidden = (slug: string, hidden: boolean) => {
    if (!canWritePreferences || hidden === hiddenSet.has(slug)) return;
    setHeldPlacements((current) =>
      current.has(slug) ? current : new Map(current).set(slug, hiddenSet.has(slug)),
    );
    void writes.setHidden(entry.instanceId, [slug], () => hidden);
  };
  const bulkToggle = () => {
    if (!canWritePreferences) return;
    setHeldPlacements(new Map());
    const next = new Set(nextHiddenModelsForBulkToggle(models, entry.hiddenModels));
    void writes.setHidden(
      entry.instanceId,
      builtInModels.map((model) => model.slug),
      (slug) => next.has(slug),
    );
  };
  const move = (slug: string, direction: -1 | 1) => {
    if (!canWritePreferences) return;
    const next = moveModelInGroup(grouped.displayModels, grouped.groupOf, slug, direction);
    if (next) void writes.setOrder(entry.instanceId, next);
  };
  const addCustomModel = async () => {
    if (!canManageCustomModels || saving) return;
    const validation = validateNewCustomModelSlug(input, models, customModels, m);
    if (!validation.ok) {
      setAddError(validation.error);
      return;
    }
    const attempt = ++addAttempt.current;
    setSaving(true);
    const saved = await updateCustomModels([
      ...customModels,
      { slug: validation.slug, name: validation.slug, capabilities: null },
    ]);
    setSaving(false);
    // Cancel bumps the attempt, so a late save cannot close a draft opened after it.
    if (!saved || attempt !== addAttempt.current) return;
    setFilter("");
    setInput("");
    setAddError(null);
    setAdding(false);
  };
  const cancelAdd = () => {
    addAttempt.current += 1;
    setInput("");
    setAddError(null);
    setAdding(false);
  };
  const removeCustomModel = async (slug: string) => {
    if (!canManageCustomModels) return;
    if (editingSlug === slug) {
      editAttempt.current += 1;
      setEditingSlug(null);
    }
    const saved = await updateCustomModels(customModels.filter((custom) => custom.slug !== slug));
    if (!saved) return;
    const latestOrder =
      writes.currentConfig()?.settings.providerModelPreferences?.[entry.instanceId]?.modelOrder ??
      entry.modelOrder;
    if (canWritePreferences && latestOrder.includes(slug)) {
      void writes.setOrder(
        entry.instanceId,
        latestOrder.filter((model) => model !== slug),
      );
    }
    if (canWriteFavorites && favoriteSet.has(slug)) {
      void writes.toggleFavorite(entry.instanceId, slug, false);
    }
  };
  const saveEdit = async (next: CustomModelDefinition) => {
    if (!canManageCustomModels) return;
    const attempt = ++editAttempt.current;
    setEditSaving(true);
    const saved = await updateCustomModels(
      customModels.map((custom) => (custom.slug === next.slug ? next : custom)),
    );
    setEditSaving(false);
    if (saved && attempt === editAttempt.current) setEditingSlug(null);
  };
  const setEnabled = async (enabled: boolean) => {
    if (
      !entry.driverKind ||
      !canEditInstance ||
      enabledPending ||
      (enabled && entry.managedDisallowed)
    ) {
      return;
    }
    setEnabledPending(true);
    const instance =
      writes.currentConfig()?.settings.providerInstances[entry.instanceId] ??
      entry.explicitInstance;
    await writes.mutateInstance({
      operation: "upsert",
      instanceId: entry.instanceId,
      instance: nextInstanceWithEnabled(instance, entry.driverKind, enabled),
    });
    setEnabledPending(false);
  };

  const groupTitle = (group: ModelGroup) =>
    group === "favorite"
      ? gt`Favorites`
      : group === "hidden"
        ? gt`Hidden from picker`
        : grouped.favoriteCount > 0
          ? gt({ context: "group of all visible models" })`All`
          : undefined;
  const displayIndexBySlug = new Map(
    grouped.displayModels.map((model, index) => [model.slug, index] as const),
  );
  const sections: Array<{ group: ModelGroup; models: ServerProviderModel[] }> = [];
  for (const model of visibleModels) {
    const group = grouped.groupOf(model);
    const last = sections.at(-1);
    if (last?.group === group) last.models.push(model);
    else sections.push({ group, models: [model] });
  }

  const summary = [
    gt`${plural(
      { count: models.length },
      {
        one: part`${{ count: models.length }} model`,
        other: part`${{ count: models.length }} models`,
      },
    )}`,
    grouped.favoriteCount > 0
      ? gt`${plural(
          { count: grouped.favoriteCount },
          {
            one: part`${{ count: grouped.favoriteCount }} favorite`,
            other: part`${{ count: grouped.favoriteCount }} favorites`,
          },
        )}`
      : null,
    grouped.hiddenCount > 0
      ? gt`${plural(
          { count: grouped.hiddenCount },
          { other: part`${{ count: grouped.hiddenCount }} hidden` },
        )}`
      : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const errorMessage = writes.error;

  return (
    <Sheet title={editingEntry ? editingEntry.name : entry.displayName} onClose={props.onClose}>
      <ScrollView
        key={editingEntry ? "editor" : "models"}
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-4 px-5 pt-2 pb-8"
      >
        {errorMessage ? <ErrorBanner message={errorMessage} /> : null}
        {editingEntry ? (
          <CustomModelEditorView
            key={editingEntry.slug}
            driverKind={entry.driverKind}
            entry={editingEntry}
            builtInModels={builtInModels}
            saving={editSaving}
            onSave={(next) => void saveEdit(next)}
            onDraftChange={() => {
              editAttempt.current += 1;
            }}
            onCancel={() => {
              editAttempt.current += 1;
              setEditingSlug(null);
            }}
          />
        ) : (
          <>
            <SettingsSection
              footer={
                !props.canWriteSettings && !canEditInstance
                  ? gt`This session can view these models but can't change them.`
                  : !canEditInstance
                    ? entry.managedInstanceLocked
                      ? gt`Your organization manages this provider.`
                      : gt`Turning providers on or off and editing custom models needs provider management access.`
                    : !props.canWriteSettings
                      ? gt`This session can view these models but can't change them.`
                      : undefined
              }
            >
              {entry.driver === "grok" ? (
                <View className="gap-0.5 px-4 py-3">
                  <Text className="text-base text-foreground">{entry.displayName}</Text>
                  <Text className="text-sm text-foreground-muted">{entry.statusSummary}</Text>
                </View>
              ) : (
                <SettingsSwitchRow
                  label={gt`Enable provider`}
                  subtitle={entry.statusSummary}
                  value={entry.enabled}
                  disabled={
                    !canEditInstance ||
                    enabledPending ||
                    (entry.managedDisallowed && !entry.enabled)
                  }
                  onValueChange={(value) => void setEnabled(value)}
                />
              )}
            </SettingsSection>

            {showFilter ? (
              <SearchField
                autoFocus={false}
                inputRef={filterRef}
                value={filter}
                onChangeText={setFilter}
                placeholder={gt`Filter models`}
                accessibilityLabel={gt`Filter models`}
                clearAccessibilityLabel={gt`Clear filter`}
                containerClassName="flex-none"
              />
            ) : null}

            <View className="flex-row flex-wrap items-center gap-2 px-1">
              <Text className="min-w-0 flex-1 text-sm text-foreground-muted">{summary}</Text>
              {builtInModels.length > 0 && canWritePreferences ? (
                <ControlPill
                  variant="pill"
                  label={allBuiltInHidden ? gt`Enable all` : gt`Disable all`}
                  onPress={bulkToggle}
                />
              ) : null}
              {canManageCustomModels && !adding ? (
                <ControlPill
                  variant="pill"
                  icon="plus"
                  label={gt`Add custom model`}
                  onPress={() => setAdding(true)}
                />
              ) : null}
            </View>

            {canManageCustomModels && adding ? (
              <View className="gap-2">
                <AppTextInput
                  autoFocus
                  editable={!saving}
                  value={input}
                  onChangeText={(value) => {
                    setInput(value);
                    if (addError) setAddError(null);
                  }}
                  onSubmitEditing={() => void addCustomModel()}
                  placeholder={
                    (entry.driverKind && CUSTOM_MODEL_PLACEHOLDER_BY_KIND[entry.driverKind]) ||
                    "model-slug"
                  }
                  accessibilityLabel={gt`Custom model slug`}
                  autoCapitalize="none"
                  autoCorrect={false}
                  returnKeyType="done"
                  className="font-mono"
                />
                {addError ? (
                  <Text accessibilityRole="alert" className="px-2 text-sm text-danger-foreground">
                    {addError}
                  </Text>
                ) : null}
                <View className="flex-row gap-3">
                  <View className="flex-1">
                    <Button
                      label={gt({ context: "verb, adds a custom model" })`Add`}
                      loading={saving}
                      disabled={saving}
                      onPress={() => void addCustomModel()}
                      fullWidth
                    />
                  </View>
                  <View className="flex-1">
                    <Button label={gt`Cancel`} tone="secondary" onPress={cancelAdd} fullWidth />
                  </View>
                </View>
              </View>
            ) : null}

            {visibleModels.length === 0 ? (
              <Text className="px-2 text-sm text-foreground-muted">
                {isFiltering ? gt`No models match.` : gt`No models reported for this provider yet.`}
              </Text>
            ) : null}
            {sections.map((section) => (
              <SettingsSection key={section.group} title={groupTitle(section.group)}>
                {section.models.map((model, index) => {
                  const displayIndex = displayIndexBySlug.get(model.slug) ?? -1;
                  const previous =
                    displayIndex > 0 ? grouped.displayModels[displayIndex - 1] : undefined;
                  const next =
                    displayIndex >= 0 ? grouped.displayModels[displayIndex + 1] : undefined;
                  return (
                    <ProviderModelRow
                      key={model.slug}
                      model={model}
                      separated={index > 0}
                      isHidden={!model.isCustom && hiddenSet.has(model.slug)}
                      isFavorite={favoriteSet.has(model.slug)}
                      capabilityLabels={describeModelCapabilities(model, flagMissingReasoning, m)}
                      canWritePreferences={canWritePreferences}
                      canWriteFavorites={canWriteFavorites}
                      canMoveUp={
                        !isFiltering &&
                        section.group !== "hidden" &&
                        previous !== undefined &&
                        grouped.groupOf(previous) === section.group
                      }
                      canMoveDown={
                        !isFiltering &&
                        section.group !== "hidden" &&
                        next !== undefined &&
                        grouped.groupOf(next) === section.group
                      }
                      canEditCustom={canManageCustomModels && model.isCustom}
                      onToggleFavorite={() =>
                        void writes.toggleFavorite(entry.instanceId, model.slug)
                      }
                      onSetHidden={(hidden) => setHidden(model.slug, hidden)}
                      onMove={(direction) => move(model.slug, direction)}
                      onEdit={() => {
                        editAttempt.current += 1;
                        setEditingSlug(model.slug);
                      }}
                      onRemove={() => void removeCustomModel(model.slug)}
                      {...(props.onAddToSwitcher && props.canAddToSwitcher?.(model) !== false
                        ? { onAddToSwitcher: () => props.onAddToSwitcher?.(model) }
                        : {})}
                    />
                  );
                })}
              </SettingsSection>
            ))}
          </>
        )}
      </ScrollView>
    </Sheet>
  );
}

export function ProviderModelRow(props: {
  readonly model: ServerProviderModel;
  readonly separated: boolean;
  readonly isHidden: boolean;
  readonly isFavorite: boolean;
  readonly capabilityLabels: ReadonlyArray<string>;
  readonly canWritePreferences: boolean;
  readonly canWriteFavorites: boolean;
  readonly canMoveUp?: boolean;
  readonly canMoveDown?: boolean;
  readonly canEditCustom?: boolean;
  /** Search results name the provider and open its sheet on tap. */
  readonly providerLabel?: string;
  readonly onPress?: () => void;
  readonly onToggleFavorite: () => void;
  readonly onSetHidden: (hidden: boolean) => void;
  readonly onMove?: (direction: -1 | 1) => void;
  readonly onEdit?: () => void;
  readonly onRemove?: () => void;
  readonly onAddToSwitcher?: () => void;
}) {
  const gt = useGT();
  const { model } = props;
  const meta = [
    props.providerLabel,
    model.isCustom ? gt({ context: "badge, user-added model" })`custom` : null,
    ...props.capabilityLabels,
  ]
    .filter(Boolean)
    .join(" · ");
  const actions = [
    ...(props.canWritePreferences && props.canMoveUp
      ? [{ id: "up", title: gt`Move up`, image: "arrow.up" }]
      : []),
    ...(props.canWritePreferences && props.canMoveDown
      ? [{ id: "down", title: gt`Move down`, image: "arrow.down" }]
      : []),
    ...(props.onAddToSwitcher
      ? [{ id: "switcher", title: gt`Add to model switcher`, image: "plus" }]
      : []),
    ...(props.canEditCustom
      ? [
          { id: "edit", title: gt`Edit name and options`, image: "pencil" },
          {
            id: "remove",
            title: gt`Remove custom model`,
            image: "trash",
            attributes: { destructive: true },
          },
        ]
      : []),
  ];
  const body = (
    <View className="min-w-0 flex-1 py-2">
      <Text
        className={cn("text-base", props.isHidden ? "text-foreground-muted" : "text-foreground")}
        numberOfLines={1}
      >
        {model.name}
      </Text>
      {model.name !== model.slug ? (
        <Text className="font-mono text-xs text-foreground-muted" numberOfLines={1}>
          {model.slug}
        </Text>
      ) : null}
      {meta ? (
        <Text className="text-xs text-foreground-muted" numberOfLines={1}>
          {meta}
        </Text>
      ) : null}
    </View>
  );
  return (
    <View
      className={cn(
        "min-h-12 flex-row items-center bg-grouped-card pr-3",
        props.separated && "border-t border-border-subtle",
      )}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={
          props.isFavorite
            ? gt`Remove ${{ name: model.name }} from favorites`
            : gt`Add ${{ name: model.name }} to favorites`
        }
        accessibilityState={{ disabled: !props.canWriteFavorites, selected: props.isFavorite }}
        disabled={!props.canWriteFavorites}
        onPress={props.onToggleFavorite}
        className={cn(
          "h-12 w-11 items-center justify-center active:opacity-60",
          !props.canWriteFavorites && "opacity-50",
        )}
      >
        <SymbolView
          name={props.isFavorite ? "star.fill" : "star"}
          size={16}
          tintColorClassName={props.isFavorite ? "accent-warning-foreground" : "accent-icon-muted"}
        />
      </Pressable>
      {props.onPress ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={[model.name, meta].filter(Boolean).join(", ")}
          onPress={props.onPress}
          className="min-w-0 flex-1 flex-row items-center active:opacity-60"
        >
          {body}
        </Pressable>
      ) : (
        body
      )}
      {actions.length > 0 ? (
        <Menu
          title={model.name}
          actions={actions}
          onPressAction={({ nativeEvent }) => {
            if (nativeEvent.event === "up") props.onMove?.(-1);
            if (nativeEvent.event === "down") props.onMove?.(1);
            if (nativeEvent.event === "switcher") props.onAddToSwitcher?.();
            if (nativeEvent.event === "edit") props.onEdit?.();
            if (nativeEvent.event === "remove") props.onRemove?.();
          }}
        >
          <View
            accessibilityRole="button"
            accessibilityLabel={gt`More actions for ${{ name: model.name }}`}
            className="h-12 w-10 items-center justify-center"
          >
            <SymbolView name="ellipsis" size={16} tintColorClassName="accent-icon-muted" />
          </View>
        </Menu>
      ) : null}
      <ThemedSwitch
        accessibilityLabel={gt`Show ${{ name: model.name }} in the model picker`}
        accessibilityHint={
          model.isCustom ? gt`Custom models are always shown in the picker` : undefined
        }
        disabled={!props.canWritePreferences || model.isCustom}
        value={!props.isHidden}
        onValueChange={(checked) => props.onSetHidden(!checked)}
      />
    </View>
  );
}
