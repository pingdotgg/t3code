import {
  getPinPromptChange,
  getPromptControlledTraits,
  getTraitSelectChange,
} from "@t3tools/client-runtime/model-traits";
import { Menu } from "../../components/ui/Menu";
import { T, useGT, useLocale, useMessages, plural, part } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { createV5StackNavigator as createNativeStackNavigator } from "../../native/createV5StackNavigator";
import { useSheetStackOptions } from "../layout/nested-stacks";
import { DEFAULT_SERVER_SETTINGS, ProviderInstanceId } from "@t3tools/contracts";
import type { ModelPin } from "@t3tools/contracts/settings";
import {
  modelFavoriteChanges,
  modelPinsEqual,
  modelPreferencesMigrationPatch,
  resolveModelFavoriteSlug,
  resolveModelPreferences,
} from "@t3tools/shared/serverSettings";
import type {
  EnvironmentId,
  ModelSelection,
  ProjectId,
  ProviderOptionDescriptor,
  ProviderOptionSelection,
  RuntimeMode,
  ServerSettings,
  ThreadId,
} from "@t3tools/contracts";
import type { LegendListRenderItemProps } from "@legendapp/list/react-native";
import { RegistryContext, useAtomMount, useAtomValue } from "@effect/atom-react";
import { AnimatedLegendList } from "@legendapp/list/reanimated";
import {
  getProviderOptionCurrentLabel,
  getProviderOptionCurrentValue,
} from "@t3tools/shared/model";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { type NativeStackNavigationProp } from "@react-navigation/native-stack";
import * as Haptics from "expo-haptics";
import { AsyncResult } from "effect/reactivity";
import {
  createContext,
  use,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Pressable, ScrollView, View } from "react-native";
import { READABLE_WIDTH_STYLE, ROW_MIN_HEIGHT } from "../../components/ui/listMetrics";
import { RefreshControl } from "../../components/ui/RefreshControl";
import Animated, {
  FadeIn,
  FadeOut,
  LinearTransition,
  useReducedMotion,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { AppBar } from "../../components/ui/AppBar";
import { ProviderIcon, ProviderInstanceIcon } from "../../components/ProviderIcon";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { themeColorWithAlpha } from "../../lib/mobileTheme";
import { withUniwind } from "uniwind";
import { cn } from "../../lib/cn";
import { uuidv4 } from "../../lib/uuid";
import { useReduceMotionEnabled } from "../../lib/appState";
import {
  buildModelOptions,
  groupByProvider,
  serverConfigForCwd,
  type ModelOption,
  type ProviderGroup,
  withStoredThreadModelOptions,
} from "../../lib/modelOptions";
import { groupModelsBySubProvider } from "@t3tools/client-runtime/providerSubProviders";
import { applyProviderOptionSelection } from "../../lib/providerOptions";
import { resolveProviderOptionDescriptors } from "../../lib/providerOptions";
import {
  rememberModelOptions,
  withRememberedModelOptions,
} from "../../state/use-model-option-memory";
import { ChatGptSharingStatus } from "./ChatGptSharingStatus";
import { environmentCatalog } from "../../connection/catalog";
import { useEnvironmentQuery } from "../../state/query";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useThreadReportedModelSelection } from "../../state/entities";
import {
  setComposerDraftText,
  updateComposerDraftSettings,
  useComposerDraft,
  useComposerDraftSettings,
} from "../../state/use-composer-drafts";
import { useQuietThreadStructure } from "../../state/use-thread-detail";
import { activeComposerDraftKey, useQueuedRunEdit } from "../../state/queued-run-edit";
import { selectThreadModel } from "../../state/thread-model-selection";
import { useThreadSelection } from "../../state/use-thread-selection";
import { useSelectedThreadWorktree } from "../../state/use-selected-thread-worktree";
import { providerWorkspaceSnapshotRefresh } from "../../state/provider-workspace-snapshot-refresh";
import { threadAllowsProviderSwitch } from "../../state/thread-provider-switching";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { mobilePreferencesAtom } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { useNewTaskFlow } from "./new-task-flow-provider";
import { ScreenContent } from "../../components/ui/ScreenContent";
import {
  createProviderCatalogRefreshRunner,
  providerCatalogRefreshError,
} from "./provider-catalog-refresh";
import { useBarOverlap, useSearchToolbarInset } from "../../components/ui/useBarInset";
import type { AppBarSearch } from "../../components/ui/AppBar";
import { ModelRow } from "./ThreadSettingsRows";
import {
  buildEffectivePinOptions,
  resolveVisiblePinnedModels,
  ThreadSettingsPinnedModelsSection,
  type ResolvedPinnedModel,
} from "./ThreadSettingsPinnedModels";
import {
  compatibleRuntimeModeForChoices,
  runtimeModeChoicesForSupportedModes,
  withManagedRuntimeModeLimits,
  withProviderRuntimeModeLimits,
  type RuntimeModeChoice,
  selectableChoices,
} from "./thread-settings-options";
import {
  canCommitPendingModel,
  favoriteCatalogModels,
  isCatalogModelVisible,
  modelFavoriteKey,
  pendingModelAfterPress,
  searchCatalogModels,
  providerSectionIsCollapsed,
} from "./thread-settings-sheet-state";
import { formatProviderUpdateRequiredNotice } from "@t3tools/client-runtime/providerUpdateRequiredModels";
import type { MessageResolver } from "../../i18n/messages";

/** Keep measured size changes stable; let catalog mutations return underflowing filtered lists to the top. */
const THREAD_SETTINGS_MAINTAIN_VISIBLE_CONTENT_POSITION = {
  data: false,
  size: true,
} as const;
const THREAD_SETTINGS_CATALOG_LAYOUT_TRANSITION = LinearTransition.duration(180);
const THREAD_SETTINGS_OPTIONS_LAYOUT_TRANSITION = LinearTransition.duration(180);
const THREAD_SETTINGS_OPTION_ENTER_TRANSITION = FadeIn.duration(140);
const THREAD_SETTINGS_OPTION_EXIT_TRANSITION = FadeOut.duration(100);
const EMPTY_MODEL_FAVORITES: ReadonlyArray<{
  readonly provider: ProviderInstanceId;
  readonly model: string;
}> = [];
const FAVORITES_SECTION_KEY = "section:favorites";
// Servers that predate `migrateModelPreferences` drop it and keep reporting null favorites.
const attemptedMigrationGenerations = new Map<EnvironmentId, number>();
function ProviderHeader(props: {
  readonly label: string;
  /** Why the section has no usable models, such as a signed-out backend. */
  readonly detail?: string | undefined;
  readonly collapsible: boolean;
  readonly collapsed: boolean;
  readonly modelCount: number;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const content = (
    <>
      {props.detail ? (
        <View className="min-w-0 flex-1 py-1">
          <Text className="text-sm font-t3-medium text-foreground-muted">{props.label}</Text>
          <Text className="text-xs text-foreground-muted">{props.detail}</Text>
        </View>
      ) : (
        <Text className="text-sm font-t3-medium text-foreground-muted">{props.label}</Text>
      )}
      {props.collapsible ? (
        <>
          <View className="flex-1" />
          {props.collapsed ? (
            <Text className="text-2xs font-t3-medium text-foreground-muted">
              {props.modelCount}
            </Text>
          ) : null}
          <SymbolView
            name={props.collapsed ? "chevron.down" : "chevron.up"}
            size={12}
            tintColorClassName="accent-icon-subtle"
            type="monochrome"
          />
        </>
      ) : null}
    </>
  );

  if (props.collapsible) {
    return (
      <Pressable
        accessibilityLabel={gt`${{ provider: props.label }}, ${plural(
          { count: props.modelCount },
          {
            one: part`${{ count: props.modelCount }} model`,
            other: part`${{ count: props.modelCount }} models`,
          },
        )}`}
        accessibilityRole="button"
        accessibilityState={{ expanded: !props.collapsed }}
        className="mx-4 mt-1 flex-row items-center gap-2 rounded-xl px-1 pt-2 active:opacity-60"
        style={{ minHeight: ROW_MIN_HEIGHT.control }}
        onPress={props.onToggle}
      >
        {content}
      </Pressable>
    );
  }

  return (
    <View
      accessibilityRole="header"
      className="mx-4 mt-1 min-h-9 flex-row items-center gap-2 px-1 pt-1"
    >
      {content}
    </View>
  );
}

function OptionMenu(props: {
  readonly label: string;
  readonly value: string | undefined;
  readonly choices: ReadonlyArray<{
    id: string;
    label: string;
    description?: string | undefined;
    disabled?: boolean;
    selected: boolean;
    onPress: () => void;
  }>;
  readonly isLast?: boolean;
}) {
  return (
    <Menu
      accessible
      accessibilityRole="button"
      accessibilityLabel={[props.label, props.value].filter(Boolean).join(", ")}
      actions={props.choices.map((item) => ({
        id: item.id,
        title: item.label,
        ...(item.description ? { subtitle: item.description } : {}),
        state: item.selected ? "on" : "off",
        attributes: { disabled: !!item.disabled },
      }))}
      onPressAction={({ nativeEvent }) => {
        const choice = props.choices.find((item) => item.id === nativeEvent.event);
        if (choice && !choice.disabled) {
          void Haptics.selectionAsync();
          choice.onPress();
        }
      }}
    >
      <View
        className={cn(
          "min-h-[48px] flex-row items-center gap-2 ml-[16px] pr-[14px] py-[10px]",
          !props.isLast && "border-b border-border-subtle",
        )}
      >
        <Text className="shrink text-base text-foreground" numberOfLines={1}>
          {props.label}
        </Text>
        <View className="grow" />
        <Text className="shrink text-[15px] text-foreground-muted" numberOfLines={1}>
          {props.value}
        </Text>
        <SymbolView
          name={{ ios: "chevron.up.chevron.down", android: "keyboard_arrow_down" }}
          size={12}
          tintColorClassName="accent-icon-subtle"
          type="monochrome"
        />
      </View>
    </Menu>
  );
}

function SwitchRow(props: {
  readonly label: string;
  readonly value: boolean;
  readonly onValueChange: (value: boolean) => void;
}) {
  return (
    <View className="ml-4 min-h-[48px] flex-row items-center justify-between gap-2 border-b border-border-subtle pr-3.5 py-2">
      <Text className="shrink text-base text-foreground" numberOfLines={1}>
        {props.label}
      </Text>
      <ThemedSwitch
        accessibilityLabel={props.label}
        onValueChange={props.onValueChange}
        value={props.value}
      />
    </View>
  );
}

type ThreadSettingsSessionProps = {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly cwd: string | null;
  readonly lockedProviderInstanceId?: ProviderInstanceId;
  readonly providerGroups: ReadonlyArray<ProviderGroup>;
  readonly selectedModel: ModelSelection | null;
  readonly prompt: string;
  readonly onPromptChange: (prompt: string) => void;
  readonly reportedModelSelection?: ModelSelection | null;
  readonly onSelectModel: (option: ModelOption, remember?: boolean) => void;
  /** A queued message's model is its own, so its picks never feed the remembered per-model options. */
  readonly editingQueuedRun?: boolean;
  readonly onClose: () => void;
  readonly restoreSelection?: (selection: ModelSelection) => ModelSelection;
  readonly onUpdateOptionSelections: (
    selections: ReadonlyArray<ProviderOptionSelection>,
    remember?: boolean,
  ) => void;
  readonly runtimeMode: RuntimeMode;
  readonly onUpdateRuntimeMode: (mode: RuntimeMode) => void;
};

/** The composer draft the sheet edits: the thread's own, or a queued message being edited. */
export type ExistingThreadSettingsRouteParams = {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly draftKey: string;
};

type ThreadSettingsSessionValue = {
  readonly environmentId: EnvironmentId | null;
  readonly providerInstanceId?: ProviderInstanceId;
  readonly providerGroups: ReadonlyArray<ProviderGroup>;
  readonly favoriteKeys: ReadonlySet<string>;
  readonly favoritesLoaded: boolean;
  readonly modelPins: ReadonlyArray<ModelPin>;
  readonly pinsLoaded: boolean;
  readonly toggleFavorite: (option: ModelOption) => void;
  readonly pinCurrentModel: () => void;
  readonly renamePin: (pin: ModelPin, label: string | null) => void;
  readonly unpinModel: (pin: ModelPin) => void;
  readonly selectPinnedModel: (item: ResolvedPinnedModel) => void;
  readonly runtimeMode: RuntimeMode;
  readonly runtimeModeChoices: ReadonlyArray<RuntimeModeChoice>;
  readonly onUpdateRuntimeMode: (mode: RuntimeMode) => void;
  readonly displayedDescriptors: ReadonlyArray<ProviderOptionDescriptor>;
  readonly promptTraits: ReturnType<typeof getPromptControlledTraits>;
  readonly displayedModel: ModelOption | null;
  readonly displayedModelSelection: ModelSelection | null;
  readonly currentModelLabel: string | undefined;
  readonly reportedModelSelection: ModelSelection | null;
  readonly providerExpansionOverrides: ReadonlySet<string>;
  readonly rail: string;
  readonly selectRail: (key: string) => void;
  readonly searchQuery: string;
  readonly applyOptionChange: (id: string, value: string | boolean) => void;
  readonly isApplied: (option: ModelOption) => boolean;
  readonly pressModel: (option: ModelOption) => void;
  readonly setSearchQuery: (query: string) => void;
  readonly toggleProvider: (providerKey: string) => void;
  /** The provider whose catalog for this folder the picker keeps fresh. */
  readonly workspaceScan: { readonly instanceId: ProviderInstanceId; readonly cwd: string } | null;
};

const ThreadSettingsSessionContext = createContext<ThreadSettingsSessionValue | null>(null);

function ThreadSettingsSessionProvider(
  props: ThreadSettingsSessionProps & { readonly children: ReactNode },
) {
  const gt = useGT();
  const messages = useMessages();
  const registry = use(RegistryContext);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const configs = useAtomValue(environmentServerConfigsAtom);
  const config = props.environmentId ? configs.get(props.environmentId) : undefined;
  const settings = config?.settings;
  const connection = useEnvironmentQuery(
    props.environmentId ? environmentCatalog.stateAtom(props.environmentId) : null,
  ).data;
  const connectionGeneration = connection?.phase === "connected" ? connection.generation : null;
  const pendingFavorites = useRef(
    new Map<string, { favorite: boolean; settings: ServerSettings; pending: boolean }>(),
  );
  const isApplied = (option: ModelOption) =>
    option.selection.instanceId === props.selectedModel?.instanceId &&
    option.selection.model === props.selectedModel.model;
  const needsHiddenSelection =
    props.selectedModel && !props.providerGroups.some((group) => group.models.some(isApplied));
  const providerGroups =
    needsHiddenSelection && config
      ? groupByProvider(
          buildModelOptions(
            serverConfigForCwd(config, props.cwd),
            props.selectedModel,
            props.lockedProviderInstanceId,
            props.projectId,
            true,
          ).filter((model) => !model.isHidden || isApplied(model)),
        )
      : props.providerGroups;
  const legacyFavorites = AsyncResult.isSuccess(preferences)
    ? (preferences.value.modelFavorites ?? EMPTY_MODEL_FAVORITES)
    : EMPTY_MODEL_FAVORITES;
  const favoritesLoaded =
    settings !== undefined && (settings.favorites !== null || AsyncResult.isSuccess(preferences));
  const modelFavorites = resolveModelPreferences(settings ?? DEFAULT_SERVER_SETTINGS, {
    favorites: legacyFavorites,
  }).favorites;
  const [optimisticPins, setOptimisticPins] = useState<{
    readonly basePins: ServerSettings["pins"] | undefined;
    readonly pins: ReadonlyArray<ModelPin>;
  } | null>(null);
  const serverPins = resolveModelPreferences(settings ?? DEFAULT_SERVER_SETTINGS).pins;
  const modelPins =
    optimisticPins && optimisticPins.basePins === settings?.pins ? optimisticPins.pins : serverPins;
  const pinsLoaded = settings !== undefined && props.environmentId !== null;
  const saveSettings = useAtomCommand(serverEnvironment.updateSettings, "model favorites update");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes the one-time legacy model favorites migration to server settings once per connection
  useEffect(() => {
    if (
      !props.environmentId ||
      !settings ||
      !AsyncResult.isSuccess(preferences) ||
      connectionGeneration === null ||
      attemptedMigrationGenerations.get(props.environmentId) === connectionGeneration
    )
      return;
    const patch = modelPreferencesMigrationPatch(settings, { favorites: legacyFavorites });
    if (!patch) return;
    attemptedMigrationGenerations.set(props.environmentId, connectionGeneration);
    void saveSettings({ environmentId: props.environmentId, input: { patch } });
  }, [
    connectionGeneration,
    legacyFavorites,
    preferences,
    props.environmentId,
    saveSettings,
    settings,
  ]);
  // A favorite saved under an alias sits on its catalog row, in the catalog the rows come from.
  const catalogProviders = serverConfigForCwd(config, props.cwd)?.providers ?? [];
  const favoriteKeys = new Set(
    modelFavorites.map((favorite) =>
      modelFavoriteKey(favorite.provider, resolveModelFavoriteSlug(catalogProviders, favorite)),
    ),
  );
  const [railChoice, setRailChoice] = useState<string>();
  const rail =
    railChoice === FAVORITES_SECTION_KEY ||
    (railChoice !== undefined && providerGroups.some((group) => group.providerKey === railChoice))
      ? railChoice
      : favoriteCatalogModels(providerGroups, favoriteKeys).length > 0
        ? FAVORITES_SECTION_KEY
        : (providerGroups.find((group) => group.providerKey === props.selectedModel?.instanceId)
            ?.providerKey ??
          providerGroups[0]?.providerKey ??
          FAVORITES_SECTION_KEY);
  const toggleFavorite = async (option: ModelOption) => {
    const environmentId = props.environmentId;
    if (!favoritesLoaded || !environmentId) return;
    const currentConfig = registry.get(environmentServerConfigsAtom).get(environmentId);
    const currentSettings = currentConfig?.settings;
    if (!currentSettings) return;
    const providers = serverConfigForCwd(currentConfig, props.cwd)?.providers ?? [];
    const row = { provider: option.selection.instanceId, model: option.slug };
    const favorites = resolveModelPreferences(currentSettings, {
      favorites: legacyFavorites,
    }).favorites;
    const key = JSON.stringify([environmentId, option.selection.instanceId, option.slug]);
    const previous = pendingFavorites.current.get(key);
    const previousFavorite =
      previous && (previous.pending || previous.settings.favorites === currentSettings.favorites)
        ? previous.favorite
        : favorites.some(
            (favorite) =>
              favorite.provider === row.provider &&
              resolveModelFavoriteSlug(providers, favorite) === row.model,
          );
    const pending = { favorite: !previousFavorite, settings: currentSettings, pending: true };
    pendingFavorites.current.set(key, pending);
    setRailChoice(rail);
    void Haptics.selectionAsync();
    const result = await saveSettings({
      environmentId: environmentId,
      input: {
        patch: {
          setModelFavorites: modelFavoriteChanges(providers, favorites, row, pending.favorite),
          ...(currentSettings.favorites === null ? { migrateModelPreferences: { favorites } } : {}),
        },
      },
    });
    if (
      AsyncResult.isSuccess(result) &&
      registry.get(environmentServerConfigsAtom).get(environmentId)?.settings.favorites ===
        currentSettings.favorites
    ) {
      pending.pending = false;
    }
    if (pending.pending && pendingFavorites.current.get(key) === pending) {
      if (
        previous &&
        !previous.pending &&
        registry.get(environmentServerConfigsAtom).get(environmentId)?.settings.favorites ===
          previous.settings.favorites
      ) {
        pendingFavorites.current.set(key, previous);
      } else {
        pendingFavorites.current.delete(key);
      }
    }
  };
  const [searchQuery, setSearchQuery] = useState("");
  const [providerExpansionOverrides, setProviderExpansionOverrides] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const appliedModel =
    providerGroups.flatMap((group) => group.models).find((option) => isApplied(option)) ?? null;
  const displayedDescriptors = resolveProviderOptionDescriptors({
    capabilities: appliedModel?.capabilities,
    selections: props.selectedModel?.options,
  });
  const promptTraits = getPromptControlledTraits(displayedDescriptors, props.prompt);
  // The sheet mounts when it opens, which asks again once the last answer is a few seconds old.
  const runtimeModeLimitsFor = (model: ModelOption | null) =>
    props.environmentId && props.cwd && model
      ? serverEnvironment.providerRuntimeModeLimits({
          environmentId: props.environmentId,
          input: { instanceId: model.selection.instanceId, cwd: props.cwd },
        })
      : null;
  const appliedRuntimeModeLimits = useEnvironmentQuery(runtimeModeLimitsFor(appliedModel)).data
    ?.limits;
  const runtimeModeChoices = withProviderRuntimeModeLimits(
    withManagedRuntimeModeLimits(
      runtimeModeChoicesForSupportedModes(appliedModel?.supportedRuntimeModes),
      [config?.managedPolicy],
      messages,
    ),
    appliedRuntimeModeLimits,
    messages,
  );
  const compatibleRuntimeMode = compatibleRuntimeModeForChoices(
    props.runtimeMode,
    runtimeModeChoices,
  );

  const pinCurrentModel = () => {
    const environmentId = props.environmentId;
    const currentSelection = props.selectedModel;
    if (
      !pinsLoaded ||
      !environmentId ||
      !appliedModel ||
      !currentSelection ||
      appliedModel.isUnavailable ||
      appliedModel.isHidden
    ) {
      return;
    }
    const explicitOptions = buildEffectivePinOptions(
      displayedDescriptors,
      currentSelection.options,
    );
    const nextPin: ModelPin = {
      id: uuidv4(),
      provider: currentSelection.instanceId,
      model: appliedModel.slug,
      ...(explicitOptions.length > 0 ? { options: [...explicitOptions] } : {}),
    };
    const nextPins = [...modelPins, nextPin];
    const basePins = settings?.pins;
    setOptimisticPins({ basePins, pins: nextPins });
    void Haptics.selectionAsync();
    void saveSettings({
      environmentId,
      input: {
        patch: {
          setModelPins: [{ ...nextPin, pin: true }],
        },
      },
    }).then((result) => {
      if (!AsyncResult.isSuccess(result)) {
        setOptimisticPins((current) => (current?.pins === nextPins ? null : current));
      }
    });
  };

  const unpinModel = (pin: ModelPin) => {
    const environmentId = props.environmentId;
    if (!pinsLoaded || !environmentId) return;
    const normalizedOptions = pin.options && pin.options.length > 0 ? [...pin.options] : undefined;
    const nextPins = modelPins.filter((candidate) => !modelPinsEqual(candidate, pin));
    const basePins = settings?.pins;
    setOptimisticPins({ basePins, pins: nextPins });
    void Haptics.selectionAsync();
    void saveSettings({
      environmentId,
      input: {
        patch: {
          setModelPins: [
            {
              ...(pin.id ? { id: pin.id } : {}),
              provider: pin.provider,
              model: pin.model,
              ...(normalizedOptions ? { options: normalizedOptions } : {}),
              pin: false,
            },
          ],
        },
      },
    }).then((result) => {
      if (!AsyncResult.isSuccess(result)) {
        setOptimisticPins((current) => (current?.pins === nextPins ? null : current));
      }
    });
  };

  const renamePin = (pin: ModelPin, label: string | null) => {
    const environmentId = props.environmentId;
    if (!pinsLoaded || !environmentId) return;
    const normalizedOptions = pin.options && pin.options.length > 0 ? [...pin.options] : undefined;
    const trimmed = label?.trim() ?? "";
    const nextPins = modelPins.map((candidate) => {
      if (!modelPinsEqual(candidate, pin)) return candidate;
      const { label: _existingLabel, ...rest } = candidate;
      return trimmed.length > 0 ? { ...rest, label: trimmed } : rest;
    });
    const basePins = settings?.pins;
    setOptimisticPins({ basePins, pins: nextPins });
    void saveSettings({
      environmentId,
      input: {
        patch: {
          setModelPins: [
            {
              ...(pin.id ? { id: pin.id } : {}),
              provider: pin.provider,
              model: pin.model,
              ...(normalizedOptions ? { options: normalizedOptions } : {}),
              label: trimmed.length > 0 ? trimmed : null,
              pin: true,
              renameOnly: true,
            },
          ],
        },
      },
    }).then((result) => {
      if (!AsyncResult.isSuccess(result)) {
        setOptimisticPins((current) => (current?.pins === nextPins ? null : current));
      }
    });
  };

  const selectPinnedModel = (item: ResolvedPinnedModel) => {
    if (!canCommitPendingModel(item.option, props.providerGroups)) {
      Dialog.alert(
        gt`Model unavailable`,
        gt`Set up this provider on web or desktop, or select another model.`,
      );
      return;
    }
    const promptChange = getPinPromptChange(props.prompt);
    if (!promptChange) {
      Dialog.alert(
        gt`Reasoning controlled by prompt`,
        gt`Your prompt contains "ultrathink" in the text. Remove it to change this option.`,
      );
      return;
    }
    void Haptics.selectionAsync();
    if (promptChange.prompt !== props.prompt) {
      props.onPromptChange(promptChange.prompt);
    }
    const remember = props.editingQueuedRun !== true;
    if (isApplied(item.option)) {
      props.onUpdateOptionSelections([...item.explicitOptions], remember);
    } else {
      props.onSelectModel(
        {
          ...item.option,
          selection: { ...item.option.selection, options: [...item.explicitOptions] },
        },
        remember,
      );
      const mode = compatibleRuntimeModeForChoices(
        props.runtimeMode,
        runtimeModeChoicesForSupportedModes(item.option.supportedRuntimeModes),
      );
      if (mode !== props.runtimeMode) props.onUpdateRuntimeMode(mode);
    }
    props.onClose();
  };

  const applyOptionChange = (id: string, value: string | boolean) => {
    const descriptor = displayedDescriptors.find((entry) => entry.id === id);
    const change =
      descriptor?.type === "select" && typeof value === "string"
        ? getTraitSelectChange(
            { ...promptTraits, descriptors: displayedDescriptors },
            descriptor,
            props.prompt,
            value,
          )
        : null;
    if (descriptor?.type === "select") {
      if (!change) return;
      if (change.prompt !== props.prompt) props.onPromptChange(change.prompt);
    }
    const next = change
      ? (change.modelOptions ?? [])
      : applyProviderOptionSelection(displayedDescriptors, { id, value });
    if (next) props.onUpdateOptionSelections(next);
  };

  const toggleProvider = (providerKey: string) => {
    setProviderExpansionOverrides((current) => {
      const next = new Set(current);
      if (!next.delete(providerKey)) {
        next.add(providerKey);
      }
      return next;
    });
  };

  const pressModel = (option: ModelOption) => {
    const selection = pendingModelAfterPress({
      pressed: option,
      pressedIsApplied: isApplied(option),
      restoreSelection: props.restoreSelection,
    });
    if (selection && !canCommitPendingModel(selection, props.providerGroups)) {
      Dialog.alert(
        gt`Model unavailable`,
        gt`Set up this provider on web or desktop, or select another model.`,
      );
      return;
    }
    void Haptics.selectionAsync();
    if (selection) {
      props.onSelectModel(selection);
      const mode = compatibleRuntimeModeForChoices(
        props.runtimeMode,
        runtimeModeChoicesForSupportedModes(selection.supportedRuntimeModes),
      );
      if (mode !== props.runtimeMode) props.onUpdateRuntimeMode(mode);
    }
    props.onClose();
  };

  const environmentId = props.environmentId;
  // Like the web picker's open tab: scanning every provider would spawn a probe per provider.
  const providerInstanceId = props.selectedModel?.instanceId;
  const scannedInstanceId =
    rail === FAVORITES_SECTION_KEY ? providerInstanceId : ProviderInstanceId.make(rail);
  const workspaceScan =
    props.cwd && scannedInstanceId ? { instanceId: scannedInstanceId, cwd: props.cwd } : null;

  const value = {
    environmentId,
    ...(providerInstanceId ? { providerInstanceId } : {}),
    providerGroups,
    runtimeMode: compatibleRuntimeMode,
    runtimeModeChoices,
    onUpdateRuntimeMode: props.onUpdateRuntimeMode,
    displayedDescriptors,
    promptTraits,
    displayedModel: appliedModel,
    displayedModelSelection: props.selectedModel,
    currentModelLabel: appliedModel?.shortName ?? props.selectedModel?.model,
    reportedModelSelection: props.reportedModelSelection ?? null,
    favoriteKeys,
    favoritesLoaded,
    modelPins,
    pinsLoaded,
    providerExpansionOverrides,
    searchQuery,
    applyOptionChange,
    isApplied,
    pressModel,
    rail,
    selectRail: setRailChoice,
    setSearchQuery,
    toggleProvider,
    toggleFavorite,
    pinCurrentModel,
    renamePin,
    unpinModel,
    selectPinnedModel,
    workspaceScan,
  } satisfies ThreadSettingsSessionValue;

  return (
    <ThreadSettingsSessionContext.Provider value={value}>
      {environmentId && workspaceScan ? (
        <ProviderWorkspaceSnapshotScan
          key={workspaceScan.instanceId}
          environmentId={environmentId}
          instanceId={workspaceScan.instanceId}
          cwd={workspaceScan.cwd}
        />
      ) : null}
      {props.children}
    </ThreadSettingsSessionContext.Provider>
  );
}

/** A project's own provider config can add models only its workspace scan lists. */
function ProviderWorkspaceSnapshotScan(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly cwd: string;
}) {
  useAtomMount(providerWorkspaceSnapshotRefresh(props));
  return null;
}

function useThreadSettingsSession() {
  const value = use(ThreadSettingsSessionContext);
  if (!value) {
    throw new Error("useThreadSettingsSession must be used inside ThreadSettingsSessionProvider.");
  }
  return value;
}

type ThreadSettingsCatalogItem =
  | {
      readonly kind: "pinnedModelsContent";
      readonly key: "pinned-models:content";
      readonly resolvedPins: ReadonlyArray<ResolvedPinnedModel>;
    }
  | { readonly kind: "header"; readonly key: string; readonly group?: ProviderGroup }
  | { readonly kind: "legacy"; readonly key: string; readonly expanded: boolean }
  | {
      readonly kind: "subProvider";
      readonly key: string;
      readonly expansionKey: string;
      readonly label: string;
      readonly detail: string | undefined;
      readonly collapsed: boolean;
      readonly modelCount: number;
    }
  | {
      readonly kind: "model";
      readonly key: string;
      readonly option: ModelOption;
      readonly showProvider?: boolean;
    }
  | {
      readonly kind: "notice";
      readonly key: string;
      readonly text: string;
    }
  | {
      readonly kind: "empty";
      readonly key: "empty";
    }
  | {
      readonly kind: "options";
      readonly key: "options";
    };

function ThreadSettingsModelListRow(props: {
  readonly option: ModelOption;
  readonly showProvider?: boolean | undefined;
}) {
  const session = useThreadSettingsSession();
  const onPress = () => session.pressModel(props.option);

  return (
    <ModelRow
      onPress={onPress}
      isFavorite={session.favoriteKeys.has(props.option.key)}
      favoritesLoaded={session.favoritesLoaded}
      onToggleFavorite={() => session.toggleFavorite(props.option)}
      option={props.option}
      showProvider={props.showProvider === true}
      selected={session.isApplied(props.option)}
    />
  );
}

function ThreadSettingsSubProviderListHeader(props: {
  readonly item: Extract<ThreadSettingsCatalogItem, { kind: "subProvider" }>;
}) {
  const session = useThreadSettingsSession();
  const onToggle = () => session.toggleProvider(props.item.expansionKey);

  return (
    <ProviderHeader
      collapsible={props.item.detail === undefined}
      collapsed={props.item.collapsed}
      detail={props.item.detail}
      label={props.item.label}
      modelCount={props.item.modelCount}
      onToggle={onToggle}
    />
  );
}

function modelItems(models: ReadonlyArray<ModelOption>, showProvider = false) {
  return models.map((option) => ({
    kind: "model" as const,
    key: `model:${option.key}`,
    option,
    showProvider,
  }));
}

/**
 * A provider whose models run on several backends, such as fx, lists each
 * backend under its own collapsible heading; the thread's backend opens.
 * Search and Favorites stay flat.
 */
function subProviderCatalogItems(
  session: ThreadSettingsSessionValue,
  group: ProviderGroup,
  models: ReadonlyArray<ModelOption>,
): ReadonlyArray<ThreadSettingsCatalogItem> | null {
  if (!group.subProviders?.length) {
    return null;
  }
  const { ungrouped, groups } = groupModelsBySubProvider(
    models,
    group.subProviders,
    (option) => option.subtitle,
  );
  return [
    ...modelItems(ungrouped),
    ...groups.flatMap(({ subProvider, models: backendModels }) => {
      const expansionKey = `${group.providerKey}:sub-provider:${subProvider.name}`;
      const collapsed =
        subProvider.unavailableReason !== undefined ||
        providerSectionIsCollapsed({
          defaultExpanded: backendModels.some(session.isApplied),
          hasExpansionOverride: session.providerExpansionOverrides.has(expansionKey),
        });
      return [
        {
          kind: "subProvider" as const,
          key: `sub-provider:${expansionKey}`,
          expansionKey,
          label: subProvider.name,
          detail: subProvider.unavailableReason,
          collapsed,
          modelCount: backendModels.length,
        },
        // The heading names the backend, so rows drop it.
        ...(collapsed
          ? []
          : modelItems(backendModels.map((option) => ({ ...option, subtitle: "" })))),
      ];
    }),
  ];
}

function buildThreadSettingsCatalogItems(
  session: ThreadSettingsSessionValue,
  resolve: MessageResolver,
  locale: string,
): ThreadSettingsCatalogItem[] {
  const searching = session.searchQuery.trim().length > 0;
  const groups = session.providerGroups;
  const items: ThreadSettingsCatalogItem[] = [];
  const resolvedPins = resolveVisiblePinnedModels(session.modelPins, groups);
  if (!searching && (resolvedPins.length > 0 || session.displayedModel !== null)) {
    items.push({ kind: "pinnedModelsContent", key: "pinned-models:content", resolvedPins });
  }
  if (searching || session.rail === FAVORITES_SECTION_KEY) {
    const models = searching
      ? searchCatalogModels(groups, session.searchQuery, session.favoriteKeys)
      : favoriteCatalogModels(groups, session.favoriteKeys);
    if (!searching) items.push({ kind: "header", key: FAVORITES_SECTION_KEY });
    items.push(...modelItems(models, true));
  }
  for (const group of groups) {
    if (!searching && group.providerKey !== session.rail) continue;
    if (!searching) {
      items.push({ kind: "header", key: `header:${group.providerKey}`, group });
      const key = `legacy:${group.providerKey}`;
      const expanded = session.providerExpansionOverrides.has(key);
      const models = group.models.filter(isCatalogModelVisible);
      const isOlder = (model: ModelOption) =>
        model.isLegacy && !session.favoriteKeys.has(model.key);
      const older = models.filter(isOlder);
      const visible = [
        ...models.filter((model) => !isOlder(model)),
        ...older.filter((model) => expanded || session.isApplied(model)),
      ];
      items.push(...(subProviderCatalogItems(session, group, visible) ?? modelItems(visible)));
      if (older.some((model) => !session.isApplied(model))) {
        items.push({ kind: "legacy", key, expanded });
      }
    }
    if (group.updateRequired) {
      const text = formatProviderUpdateRequiredNotice(
        group.updateRequired,
        session.searchQuery,
        resolve,
        locale,
      );
      if (text) items.push({ kind: "notice", key: `notice:${group.providerKey}`, text });
    }
  }
  if (!items.some((item) => item.kind !== "header" && item.kind !== "pinnedModelsContent"))
    return [...items, { kind: "empty", key: "empty" }];
  return items;
}

function ThreadSettingsOptionsItem(props: {
  readonly animationsReady: boolean;
  readonly showModel: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const session = useThreadSettingsSession();
  const configs = useAtomValue(environmentServerConfigsAtom);
  const selectedProvider = session.environmentId
    ? (configs
        .get(session.environmentId)
        ?.providers.find((provider) => provider.instanceId === session.providerInstanceId) ?? null)
    : null;

  return (
    <View className="px-[10px] pt-[10px] pb-[12px]">
      <ChatGptSharingStatus provider={selectedProvider} />
      <View className="mb-1.5 flex-row items-center gap-1.5 pl-1.5">
        <Text className="text-xs font-t3-semibold text-foreground-muted">
          <T>Options</T>
        </Text>
        {props.showModel && session.currentModelLabel ? (
          <Text className="shrink text-xs text-foreground-muted" numberOfLines={1}>
            {`· ${session.currentModelLabel}`}
          </Text>
        ) : null}
      </View>
      <Animated.View
        className="overflow-hidden rounded-2xl bg-grouped-card"
        layout={THREAD_SETTINGS_OPTIONS_LAYOUT_TRANSITION}
      >
        {session.displayedDescriptors.map((descriptor) => {
          if (descriptor.type === "select") {
            const primary = descriptor.id === session.promptTraits.primarySelectDescriptor?.id;
            const controlled = primary && session.promptTraits.ultrathinkPromptControlled;
            const selected = controlled
              ? "ultrathink"
              : getProviderOptionCurrentValue(
                  descriptor,
                  session.displayedModelSelection,
                  session.reportedModelSelection,
                );
            return (
              <Animated.View
                key={descriptor.id}
                entering={
                  props.animationsReady ? THREAD_SETTINGS_OPTION_ENTER_TRANSITION : undefined
                }
                exiting={props.animationsReady ? THREAD_SETTINGS_OPTION_EXIT_TRANSITION : undefined}
                layout={THREAD_SETTINGS_OPTIONS_LAYOUT_TRANSITION}
              >
                <OptionMenu
                  label={descriptor.label}
                  value={
                    controlled
                      ? "Ultrathink"
                      : getProviderOptionCurrentLabel(
                          descriptor,
                          session.displayedModelSelection,
                          session.reportedModelSelection,
                        )
                  }
                  choices={selectableChoices(descriptor).map((choice) => ({
                    id: choice.id,
                    label: choice.label,
                    description: choice.description,
                    selected: choice.id === selected,
                    onPress: () => {
                      if (primary && session.promptTraits.ultrathinkInBodyText) {
                        Dialog.alert(
                          gt`Reasoning controlled by prompt`,
                          gt`Your prompt contains "ultrathink" in the text. Remove it to change this option.`,
                        );
                        return;
                      }
                      session.applyOptionChange(descriptor.id, choice.id);
                    },
                  }))}
                />
              </Animated.View>
            );
          }
          return (
            <Animated.View
              key={descriptor.id}
              entering={props.animationsReady ? THREAD_SETTINGS_OPTION_ENTER_TRANSITION : undefined}
              exiting={props.animationsReady ? THREAD_SETTINGS_OPTION_EXIT_TRANSITION : undefined}
              layout={THREAD_SETTINGS_OPTIONS_LAYOUT_TRANSITION}
            >
              <SwitchRow
                label={descriptor.label}
                value={descriptor.currentValue ?? false}
                onValueChange={(value) => session.applyOptionChange(descriptor.id, value)}
              />
            </Animated.View>
          );
        })}
        <Animated.View layout={THREAD_SETTINGS_OPTIONS_LAYOUT_TRANSITION}>
          <OptionMenu
            isLast
            label={gt({ context: "agent permission mode setting" })`Runtime`}
            value={(() => {
              const label = session.runtimeModeChoices.find(
                (choice) => choice.mode === session.runtimeMode,
              )?.label;
              return label === undefined ? undefined : m(label);
            })()}
            choices={session.runtimeModeChoices.map((choice) => ({
              id: choice.mode,
              label: m(choice.label),
              description: choice.disabledReason ?? m(choice.description),
              disabled: choice.disabledReason !== undefined,
              selected: choice.mode === session.runtimeMode,
              onPress: () => session.onUpdateRuntimeMode(choice.mode),
            }))}
          />
        </Animated.View>
      </Animated.View>
    </View>
  );
}

function ModelRail() {
  const gt = useGT();
  const session = useThreadSettingsSession();
  const choices = [
    {
      key: FAVORITES_SECTION_KEY,
      label: gt({ context: "section heading for favorite models" })`Favorites`,
      model: undefined,
    },
    ...session.providerGroups.map((group) => ({
      key: group.providerKey,
      label: group.providerLabel,
      model: group.models[0],
    })),
  ];
  return (
    <View className="w-[58px] items-center">
      <ScrollView
        className="w-full flex-1"
        contentContainerClassName="items-center gap-[4px] pt-[7px] pb-[12px]"
        contentInsetAdjustmentBehavior="never"
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {choices.map(({ key, label, model }) => {
          const selected = session.rail === key;
          return (
            <Pressable
              key={key}
              accessibilityRole="tab"
              accessibilityLabel={label}
              accessibilityState={{ selected }}
              className={cn(
                "size-[46px] items-center justify-center rounded-xl active:opacity-60 android:size-[48px]",
                selected && "bg-grouped-card",
              )}
              onPress={() => session.selectRail(key)}
            >
              {model ? (
                <View style={{ opacity: selected ? 1 : 0.72 }}>
                  {model.providerBadge?.showBadge ? (
                    <ProviderInstanceIcon
                      provider={model.providerDriver}
                      iconUrl={model.providerIconUrl}
                      displayName={model.providerLabel}
                      accentColor={model.providerBadge?.accentColor}
                      showBadge
                      surfaceClassName={selected ? "border-grouped-card" : "border-screen"}
                      size={24}
                    />
                  ) : (
                    <ProviderIcon
                      provider={model.providerDriver}
                      iconUrl={model.providerIconUrl}
                      size={24}
                    />
                  )}
                </View>
              ) : (
                <SymbolView
                  name="star.fill"
                  size={20}
                  tintColorClassName={selected ? "accent-foreground" : "accent-foreground-muted"}
                  type="monochrome"
                />
              )}
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );
}

const PickerFade = withUniwind(
  function PickerFadeView({ edge, color }: { edge: "top" | "bottom"; color?: string }) {
    if (!color) return null;
    const clear = themeColorWithAlpha(color, 0);
    return (
      <View
        pointerEvents="none"
        className="absolute inset-x-0"
        style={{
          [edge]: 0,
          height: edge === "top" ? 12 : 20,
          experimental_backgroundImage: `linear-gradient(to ${edge}, ${clear}, ${color})`,
        }}
      />
    );
  },
  { color: { fromClassName: "colorClassName", styleProperty: "accentColor" } },
);

function ThreadSettingsMainContent(props: {
  readonly bottomInset: number;
  readonly topInset: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const session = useThreadSettingsSession();
  const refreshProvidersCommand = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const refreshProviderCatalog = createProviderCatalogRefreshRunner(refreshProvidersCommand);
  const registry = use(RegistryContext);
  const refreshModelCatalog = useEffectEvent(() => {
    const environmentId = session.environmentId;
    if (!environmentId) return;
    // An older server drops the field and probes every provider.
    const config = registry.get(environmentServerConfigsAtom).get(environmentId);
    if (config?.environment.capabilities.modelCatalogRefresh !== true) return;
    void refreshProvidersCommand({ environmentId, input: { modelCatalogOnly: true } });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the server for newly released models when the model list opens
  useEffect(() => {
    refreshModelCatalog();
  }, []);
  const [isRefreshingProviders, setIsRefreshingProviders] = useState(false);
  const refreshProviders = () => {
    if (!session.environmentId || isRefreshingProviders) return;
    setIsRefreshingProviders(true);
    const environmentId = session.environmentId;
    const workspaceScan = session.workspaceScan;
    void refreshProviderCatalog(environmentId)
      .then(async (result) => {
        // A project's own models are read per folder, so the machine refresh alone keeps them stale.
        // A failed folder read keeps its previous models and retries, so only the machine result alerts.
        if (result._tag === "Success" && workspaceScan) {
          await refreshProvidersCommand({
            environmentId,
            input: { ...workspaceScan, fresh: true },
          });
        }
        return result;
      })
      .then((result) => {
        setIsRefreshingProviders(false);
        const error = providerCatalogRefreshError(result, m);
        if (error) Dialog.alert(gt`Could not refresh models`, error);
      });
  };
  const [listLoaded, setListLoaded] = useState(false);
  // Android can drop the first frame of a reduced-motion fade, leaving rows invisible.
  const reducedMotion = useReducedMotion();
  const reduceMotionEnabled = useReduceMotionEnabled();
  const animationsReady = listLoaded && !reducedMotion && !reduceMotionEnabled;
  const catalogItems = buildThreadSettingsCatalogItems(session, m, locale);
  const [height, setHeight] = useState(0);
  const searching = session.searchQuery.trim().length > 0;
  const pinsOptions =
    !searching && height >= Math.max(400, 200 + session.displayedDescriptors.length * 50);
  const showModel = !catalogItems.some(
    (item) => item.kind === "model" && session.isApplied(item.option),
  );
  const listItems =
    searching || pinsOptions
      ? catalogItems
      : [...catalogItems, { kind: "options", key: "options" } as const];
  const options = (
    <ThreadSettingsOptionsItem animationsReady={animationsReady} showModel={showModel} />
  );
  // Rows recycle without an entering fade: keyed fades remounted every row scrolled into view and
  // showed it half transparent. The list's item layout animation still moves rows on filter changes.
  const renderCatalogItem = (itemProps: LegendListRenderItemProps<ThreadSettingsCatalogItem>) => {
    const item = itemProps.item;
    if (item.kind === "pinnedModelsContent") {
      return (
        <ThreadSettingsPinnedModelsSection
          resolvedPins={item.resolvedPins}
          displayedModel={session.displayedModel}
          displayedModelSelection={session.displayedModelSelection}
          reportedModelSelection={session.reportedModelSelection}
          displayedDescriptors={session.displayedDescriptors}
          promptTraits={session.promptTraits}
          canEditPins={session.pinsLoaded}
          onSelectPin={session.selectPinnedModel}
          onPinCurrentModel={session.pinCurrentModel}
          onRenamePin={session.renamePin}
          onUnpin={session.unpinModel}
        />
      );
    }
    if (item.kind === "header") {
      const model = item.group?.models[0];
      return (
        <View
          accessibilityRole="header"
          className="flex-row items-center gap-[6px] px-[14px] pt-[5px] pb-[6px]"
        >
          {model ? (
            <ProviderIcon
              provider={model.providerDriver}
              iconUrl={model.providerIconUrl}
              size={15}
            />
          ) : (
            <SymbolView
              name="star.fill"
              size={13}
              tintColorClassName="accent-foreground-muted"
              type="monochrome"
            />
          )}
          <Text className="shrink text-xs font-t3-semibold text-foreground-muted" numberOfLines={1}>
            {item.group?.providerLabel ??
              gt({ context: "section heading for favorite models" })`Favorites`}
          </Text>
        </View>
      );
    }
    if (item.kind === "legacy") {
      return (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: item.expanded }}
          className="mx-[8px] mb-[2px] min-h-[46px] justify-center rounded-xl px-[12px] active:opacity-60 android:min-h-[48px]"
          onPress={() => session.toggleProvider(item.key)}
        >
          <Text className="text-[15px] text-foreground-muted">
            {item.expanded
              ? gt({ context: "collapses the list of older models" })`Show less`
              : gt({ context: "expands the list of older models" })`Show more`}
          </Text>
        </Pressable>
      );
    }
    if (item.kind === "subProvider") {
      return <ThreadSettingsSubProviderListHeader item={item} />;
    }
    if (item.kind === "model") {
      return <ThreadSettingsModelListRow option={item.option} showProvider={item.showProvider} />;
    }
    if (item.kind === "notice") {
      return <Text className="mx-8 mt-2 text-xs text-foreground-muted">{item.text}</Text>;
    }
    if (item.kind === "empty") {
      return (
        <Text className="p-4 text-[15px] text-foreground-muted">
          {searching
            ? gt`No matching models`
            : session.rail === FAVORITES_SECTION_KEY
              ? gt`No favorite models`
              : gt`No available models`}
        </Text>
      );
    }
    return options;
  };

  return (
    <View
      className="flex-1 flex-row bg-screen"
      style={[
        READABLE_WIDTH_STYLE,
        { paddingTop: props.topInset, paddingBottom: props.bottomInset },
      ]}
    >
      <ModelRail />
      <View className="my-2 w-px bg-foreground/[0.08]" />
      <View className="flex-1" onLayout={(event) => setHeight(event.nativeEvent.layout.height)}>
        <View className="flex-1">
          {
            // oxlint-disable-next-line t3code/require-registered-list-scroll -- Sheet content; sheets sit outside workspace columns and keep their own header handling.
            <AnimatedLegendList
              alwaysBounceVertical
              automaticallyAdjustsScrollIndicatorInsets
              key={searching ? "search" : session.rail}
              className="flex-1"
              contentContainerStyle={{ paddingTop: 6, paddingBottom: pinsOptions ? 20 : 16 }}
              contentInsetAdjustmentBehavior="never"
              data={listItems}
              estimatedItemSize={50}
              extraData={{
                animationsReady,
                displayedModel: session.displayedModel,
                displayedModelSelection: session.displayedModelSelection,
                displayedDescriptors: session.displayedDescriptors,
              }}
              getItemType={(item) =>
                item.kind === "model" && item.showProvider ? "favoriteModel" : item.kind
              }
              itemLayoutAnimation={THREAD_SETTINGS_CATALOG_LAYOUT_TRANSITION}
              keyExtractor={(item) => item.key}
              keyboardDismissMode="on-drag"
              keyboardShouldPersistTaps="handled"
              maintainVisibleContentPosition={THREAD_SETTINGS_MAINTAIN_VISIBLE_CONTENT_POSITION}
              recycleItems
              refreshControl={
                session.environmentId ? (
                  <RefreshControl refreshing={isRefreshingProviders} onRefresh={refreshProviders} />
                ) : undefined
              }
              onLoad={() => setListLoaded(true)}
              renderItem={renderCatalogItem}
              showImmediately
              showsVerticalScrollIndicator={false}
            />
          }
          {props.topInset > 0 ? <PickerFade edge="top" colorClassName="accent-screen" /> : null}
          {pinsOptions ? <PickerFade edge="bottom" colorClassName="accent-screen" /> : null}
        </View>
        {pinsOptions ? options : null}
      </View>
    </View>
  );
}

const ThreadSettingsPickerStack = createNativeStackNavigator<{ ThreadSettingsModels: undefined }>();

function ThreadSettingsModelsScreen() {
  const gt = useGT();
  const session = useThreadSettingsSession();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const overlap = useBarOverlap();
  const search: AppBarSearch = {
    value: session.searchQuery,
    onChangeText: session.setSearchQuery,
    placeholder: gt`Find a model`,
    clearAccessibilityLabel: gt`Clear model search`,
    mode: "inline",
    compactToolbar: true,
  };
  const searchToolbarInset = useSearchToolbarInset(search);
  return (
    <>
      <AppBar
        title=""
        onBack={() => navigation.goBack()}
        search={search}
        hideBarWithBottomSearch
        hideBottomBorder
      />
      <ScreenContent surface="screen">
        <ThreadSettingsMainContent
          topInset={Math.max(searchToolbarInset ? 12 : 0, overlap)}
          bottomInset={insets.bottom}
        />
      </ScreenContent>
    </>
  );
}

export function ThreadSettingsPickerScreen(props: ThreadSettingsSessionProps) {
  const screenOptions = useSheetStackOptions();
  return (
    <ThreadSettingsSessionProvider {...props}>
      <ThreadSettingsPickerStack.Navigator
        initialRouteName="ThreadSettingsModels"
        screenOptions={screenOptions}
      >
        <ThreadSettingsPickerStack.Screen
          name="ThreadSettingsModels"
          component={ThreadSettingsModelsScreen}
          options={{ headerBackVisible: false, title: "" }}
        />
      </ThreadSettingsPickerStack.Navigator>
    </ThreadSettingsSessionProvider>
  );
}

export function ExistingThreadSettingsRouteScreen({
  route,
}: StaticScreenProps<ExistingThreadSettingsRouteParams>) {
  const m = useMessages();
  const navigation = useNavigation<NativeStackNavigationProp<Record<string, object | undefined>>>();
  // Reads the same environmentId/threadId params as the Thread route beneath it.
  const { selectedThread, selectedThreadDetailRef, selectedEnvironmentRuntime } =
    useThreadSelection();
  const { selectedThreadCwd } = useSelectedThreadWorktree();
  // Streamed text would otherwise re-render the whole model picker on every delta.
  const structure = useQuietThreadStructure(selectedThreadDetailRef);
  const reportedModelSelection = useThreadReportedModelSelection(selectedThreadDetailRef);
  const threadKey = scopedThreadKey(route.params.environmentId, route.params.threadId);
  const queuedRunEdit = useQueuedRunEdit(threadKey);
  // A queued edit can end while the sheet is open; the prompt then belongs to the thread's draft.
  const draftKey = activeComposerDraftKey(threadKey, route.params.draftKey, queuedRunEdit);
  const draftSettings = useComposerDraftSettings(draftKey);
  const threadDraftSettings = useComposerDraftSettings(threadKey);
  const prompt = useComposerDraft(draftKey).text;

  if (!selectedThread) {
    return <View className="flex-1 bg-sheet" />;
  }

  const serverConfig = serverConfigForCwd(
    selectedEnvironmentRuntime?.serverConfig ?? null,
    selectedThreadCwd,
  );
  const modelSelection = draftSettings.modelSelection ?? selectedThread.modelSelection;
  const lockedProviderInstanceId = threadAllowsProviderSwitch({
    thread: selectedThread,
    projection: structure?.projection,
  })
    ? undefined
    : modelSelection.instanceId;
  const modelOptions = buildModelOptions(
    serverConfig,
    modelSelection,
    lockedProviderInstanceId,
    selectedThread.projectId,
  );
  const updateModelSelection = (selection: ModelSelection) =>
    selectThreadModel(route.params, selection, m);

  return (
    <ThreadSettingsPickerScreen
      key={draftKey}
      environmentId={selectedThread.environmentId}
      projectId={selectedThread.projectId}
      cwd={selectedThreadCwd}
      {...(lockedProviderInstanceId ? { lockedProviderInstanceId } : {})}
      providerGroups={groupByProvider(modelOptions)}
      selectedModel={modelSelection}
      prompt={prompt}
      onPromptChange={(text) => setComposerDraftText(draftKey, text)}
      reportedModelSelection={reportedModelSelection}
      editingQueuedRun={draftKey !== threadKey}
      onSelectModel={(option, remember = true) => {
        const selection = withStoredThreadModelOptions(option, selectedThread.modelSelection);
        if (remember) {
          rememberModelOptions(selection.instanceId, selection.model, selection.options ?? []);
        }
        updateModelSelection(selection);
      }}
      restoreSelection={withRememberedModelOptions}
      onUpdateOptionSelections={(options, remember = true) => {
        if (remember) {
          rememberModelOptions(modelSelection.instanceId, modelSelection.model, options ?? []);
        }
        updateModelSelection({ ...modelSelection, options });
      }}
      runtimeMode={threadDraftSettings.runtimeMode ?? selectedThread.runtimeMode}
      onUpdateRuntimeMode={(runtimeMode) => updateComposerDraftSettings(threadKey, { runtimeMode })}
      onClose={() => navigation.goBack()}
    />
  );
}

export function NewTaskThreadSettingsRouteScreen() {
  const flow = useNewTaskFlow();
  const navigation = useNavigation<NativeStackNavigationProp<Record<string, object | undefined>>>();

  return (
    <ThreadSettingsPickerScreen
      environmentId={flow.selectedEnvironmentId}
      projectId={flow.selectedProject?.id ?? null}
      cwd={flow.workspaceCwd}
      providerGroups={flow.providerGroups}
      selectedModel={flow.selectedModel}
      prompt={flow.prompt}
      onPromptChange={flow.setPrompt}
      onSelectModel={(option) => flow.setSelectedModelKey(option.key, option.selection.options)}
      restoreSelection={withRememberedModelOptions}
      onUpdateOptionSelections={flow.setSelectedModelOptions}
      runtimeMode={flow.runtimeMode}
      onUpdateRuntimeMode={flow.setRuntimeMode}
      onClose={() => navigation.goBack()}
    />
  );
}
