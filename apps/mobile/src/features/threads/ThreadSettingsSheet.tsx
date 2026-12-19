import {
  getPromptControlledTraits,
  getTraitSelectChange,
  isReasoningSelect,
} from "@t3tools/client-runtime/model-traits";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { Menu } from "../../components/ui/Menu";
import { T, useGT, useLocale, useMessages, plural, part } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { createV5StackNavigator as createNativeStackNavigator } from "../../native/createV5StackNavigator";
import { useSheetStackOptions } from "../layout/nested-stacks";
import { DEFAULT_SERVER_SETTINGS, ProviderInstanceId } from "@t3tools/contracts";
import {
  modelFavoriteChanges,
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
import { Platform, Pressable, ScrollView, useWindowDimensions, View } from "react-native";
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
import { themeColorWithAlpha } from "../../lib/mobileTheme";
import { withUniwind } from "uniwind";
import { cn } from "../../lib/cn";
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
import type { AppBarAction, AppBarMenu, AppBarSearch } from "../../components/ui/AppBar";
import { ModelRow } from "./ThreadSettingsRows";
import { fitModelPickerDetent, modelPickerDetent } from "./modelPickerDetent";
import { useNativeLayoutMetrics } from "../../native/native-layout-metrics";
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
      <View className="min-h-[56px] flex-row items-center gap-2 px-3 py-2">
        <View className="min-w-0 flex-1">
          <Text className="text-xs text-foreground-muted" numberOfLines={1}>
            {props.label}
          </Text>
          <Text className="text-[15px] font-t3-medium text-foreground" numberOfLines={1}>
            {props.value}
          </Text>
        </View>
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

function OptionToggle(props: {
  readonly descriptor: Extract<ProviderOptionDescriptor, { type: "boolean" }>;
  readonly onChange: (value: boolean) => void;
}) {
  const value = props.descriptor.currentValue ?? false;
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={props.descriptor.label}
      accessibilityState={{ checked: value }}
      hitSlop={6}
      className={cn(
        "flex-row items-center gap-[7px] rounded-full px-[15px] py-[7px] active:opacity-60",
        value ? "bg-primary/15" : "bg-grouped-card",
      )}
      onPress={() => {
        void Haptics.selectionAsync();
        props.onChange(!value);
      }}
    >
      <Text
        className={cn(
          "text-[16px] leading-[21px] font-t3-medium",
          value ? "text-primary-text" : "text-foreground-muted",
        )}
        numberOfLines={1}
      >
        {props.descriptor.label}
      </Text>
    </Pressable>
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
  readonly onSelectModel: (option: ModelOption) => void;
  readonly onClose: () => void;
  readonly restoreSelection?: (selection: ModelSelection) => ModelSelection;
  readonly onUpdateOptionSelections: (selections: ReadonlyArray<ProviderOptionSelection>) => void;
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
  readonly toggleFavorite: (option: ModelOption) => void;
  readonly runtimeMode: RuntimeMode;
  readonly runtimeModeChoices: ReadonlyArray<RuntimeModeChoice>;
  readonly onUpdateRuntimeMode: (mode: RuntimeMode) => void;
  readonly displayedDescriptors: ReadonlyArray<ProviderOptionDescriptor>;
  readonly promptTraits: ReturnType<typeof getPromptControlledTraits>;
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
    displayedModelSelection: props.selectedModel,
    currentModelLabel: appliedModel?.shortName ?? props.selectedModel?.model,
    reportedModelSelection: props.reportedModelSelection ?? null,
    favoriteKeys,
    favoritesLoaded,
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
  if (!items.some((item) => item.kind !== "header"))
    return [...items, { kind: "empty", key: "empty" }];
  return items;
}

function isSpeedOption(descriptor: ProviderOptionDescriptor) {
  return (
    (descriptor.type === "select" && descriptor.id === "serviceTier") ||
    (descriptor.type === "boolean" && descriptor.id === "fastMode")
  );
}

function isUltracodeOption(
  descriptor: ProviderOptionDescriptor,
): descriptor is Extract<ProviderOptionDescriptor, { type: "boolean" }> {
  return descriptor.type === "boolean" && descriptor.id === "ultracode";
}

function useUltracodeAction(): AppBarAction | null {
  const session = useThreadSettingsSession();
  const ultracode = session.displayedDescriptors.find(isUltracodeOption);
  if (!ultracode) return null;
  const on = ultracode.currentValue === true;
  return {
    accessibilityLabel: ultracode.label,
    icon: "workflow",
    selected: on,
    onPress: () => {
      void Haptics.selectionAsync();
      session.applyOptionChange(ultracode.id, !on);
    },
  };
}

function useModelSettingsMenus(): AppBarMenu[] {
  const gt = useGT();
  const m = useMessages();
  const session = useThreadSettingsSession();
  const runtime: AppBarMenu = {
    title: gt({ context: "agent permission mode setting" })`Runtime`,
    icon: { ios: "shield", android: "lock" },
    items: session.runtimeModeChoices.map((choice) => ({
      id: choice.mode,
      title: m(choice.label),
      subtitle: choice.disabledReason ?? m(choice.description),
      disabled: choice.disabledReason !== undefined,
      selected: choice.mode === session.runtimeMode,
      onPress: () => session.onUpdateRuntimeMode(choice.mode),
    })),
  };
  const speed = session.displayedDescriptors.find(isSpeedOption);
  if (!speed) return [runtime];
  const current = getProviderOptionCurrentValue(
    speed,
    session.displayedModelSelection,
    session.reportedModelSelection,
  );
  return [
    runtime,
    {
      title: gt`Speed`,
      icon: { ios: "bolt", android: "bolt" },
      items:
        speed.type === "boolean"
          ? [
              {
                id: speed.id,
                title: speed.label,
                selected: speed.currentValue ?? false,
                onPress: () => session.applyOptionChange(speed.id, !speed.currentValue),
              },
            ]
          : selectableChoices(speed).map((choice) => ({
              id: choice.id,
              title: choice.label,
              ...(choice.description ? { subtitle: choice.description } : {}),
              selected: current === choice.id,
              onPress: () => session.applyOptionChange(speed.id, choice.id),
            })),
    },
  ];
}

function ThreadSettingsOptionsItem(props: {
  readonly descriptors: ReadonlyArray<ProviderOptionDescriptor>;
  readonly animationsReady: boolean;
  readonly showModel: boolean;
}) {
  const gt = useGT();
  const session = useThreadSettingsSession();
  const configs = useAtomValue(environmentServerConfigsAtom);
  const selectedProvider = session.environmentId
    ? (configs
        .get(session.environmentId)
        ?.providers.find((provider) => provider.instanceId === session.providerInstanceId) ?? null)
    : null;

  const { descriptors } = props;
  if (descriptors.length === 0 && !(props.showModel && session.currentModelLabel)) {
    return <ChatGptSharingStatus provider={selectedProvider} />;
  }
  const reasoning = descriptors.find(isReasoningSelect);
  const choices = reasoning ? selectableChoices(reasoning) : [];
  const effort = getProviderOptionCurrentValue(
    reasoning,
    session.displayedModelSelection,
    session.reportedModelSelection,
  );
  const showSegments =
    reasoning &&
    !(
      reasoning.id === session.promptTraits.primarySelectDescriptor?.id &&
      session.promptTraits.ultrathinkPromptControlled
    ) &&
    choices.length >= 2 &&
    choices.length <= 5 &&
    typeof effort === "string" &&
    choices.some((choice) => choice.id === effort);
  const toggles = descriptors.filter(
    (descriptor): descriptor is Extract<ProviderOptionDescriptor, { type: "boolean" }> =>
      descriptor.type === "boolean",
  );
  const toggleControls =
    toggles.length > 0 ? (
      <View className="shrink flex-row flex-wrap justify-end gap-1.5">
        {toggles.map((descriptor) => (
          <OptionToggle
            key={descriptor.id}
            descriptor={descriptor}
            onChange={(value) => session.applyOptionChange(descriptor.id, value)}
          />
        ))}
      </View>
    ) : null;

  return (
    <View className="px-[10px] pt-[4px] pb-[10px]">
      <ChatGptSharingStatus provider={selectedProvider} />
      {!showSegments || descriptors.length - toggles.length > 1 || props.showModel ? (
        <View className="mb-1.5 flex-row items-center gap-1.5 pl-1.5">
          <Text className="text-xs font-t3-semibold text-foreground-muted">
            <T>Options</T>
          </Text>
          {props.showModel && session.currentModelLabel ? (
            <Text className="shrink text-xs text-foreground-muted" numberOfLines={1}>
              {`· ${session.currentModelLabel}`}
            </Text>
          ) : null}
          {toggleControls && !showSegments ? (
            <View className="ml-auto">{toggleControls}</View>
          ) : null}
        </View>
      ) : null}
      <Animated.View
        className="flex-row flex-wrap gap-2"
        layout={THREAD_SETTINGS_OPTIONS_LAYOUT_TRANSITION}
      >
        {descriptors.map((descriptor) => {
          if (descriptor.type === "boolean" || (showSegments && descriptor === reasoning)) {
            return null;
          }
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
                className="grow basis-[156px] overflow-hidden rounded-2xl bg-grouped-card"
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
          return null;
        })}
        {showSegments ? (
          <View className="basis-full gap-1.5">
            {toggleControls ? (
              <View className="min-h-[35px] flex-row items-center justify-between gap-2">
                <Text className="pl-1.5 text-xs font-t3-semibold text-foreground-muted">
                  {reasoning.label}
                </Text>
                {toggleControls}
              </View>
            ) : null}
            <SegmentedControl
              size="large"
              variant="card"
              selected={effort}
              options={choices.map((choice) => ({
                value: choice.id,
                label: choice.label,
                accessibilityLabel: [reasoning.label, choice.label, choice.description]
                  .filter(Boolean)
                  .join(", "),
              }))}
              onSelect={(value) => {
                if (value === effort) return;
                void Haptics.selectionAsync();
                session.applyOptionChange(reasoning.id, value);
              }}
            />
          </View>
        ) : null}
      </Animated.View>
    </View>
  );
}

function ModelRail(props: { readonly onContentHeight: (height: number) => void }) {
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
        contentContainerClassName="pt-[6px] pb-[8px]"
        contentInsetAdjustmentBehavior="never"
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <View
          className="items-center gap-[4px]"
          onLayout={(event) => props.onContentHeight(event.nativeEvent.layout.height + 14)}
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
                        badgeText={model.providerBadge.initials}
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
        </View>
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
  /** The sheet height that shows everything, measured in a sheet `sheetHeight` tall. */
  readonly onFitHeight: (contentHeight: number, sheetHeight: number) => void;
  /** The sheet is sized to the content, so the options always fit under the list. */
  readonly fitsContent: boolean;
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
  const [sheetHeight, setSheetHeight] = useState(0);
  const [rowHeight, setRowHeight] = useState(0);
  const [railHeight, setRailHeight] = useState(0);
  const [itemSizes, setItemSizes] = useState<ReadonlyMap<string, number>>(new Map());
  const searching = session.searchQuery.trim().length > 0;
  const descriptors = session.displayedDescriptors.filter(
    (descriptor) => !isSpeedOption(descriptor) && !isUltracodeOption(descriptor),
  );
  const pinsOptions =
    !searching && (props.fitsContent || height >= Math.max(400, 200 + descriptors.length * 64));
  const showModel = !catalogItems.some(
    (item) => item.kind === "model" && session.isApplied(item.option),
  );
  const listItems =
    searching || pinsOptions
      ? catalogItems
      : [...catalogItems, { kind: "options", key: "options" } as const];
  const listPaddingBottom = pinsOptions ? 8 : 12;
  let listHeight = 6 + listPaddingBottom;
  for (const item of listItems) listHeight += itemSizes.get(item.key) ?? 50;
  const fitHeight =
    sheetHeight > 0 && rowHeight > 0 && itemSizes.size > 0
      ? Math.ceil(sheetHeight - rowHeight + Math.max(listHeight, railHeight))
      : 0;
  // Search results change with every keystroke and share the sheet with the keyboard, so search
  // takes the full height.
  const fitTarget = searching ? Number.POSITIVE_INFINITY : fitHeight;
  const fitSheet = useEffectEvent((contentHeight: number) => {
    if (contentHeight > 0) props.onFitHeight(contentHeight, sheetHeight);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sizes the native sheet to the measured content
  useEffect(() => {
    fitSheet(fitTarget);
  }, [fitTarget]);
  const options = (
    <ThreadSettingsOptionsItem
      descriptors={descriptors}
      animationsReady={animationsReady}
      showModel={showModel}
    />
  );
  // Rows recycle without an entering fade: keyed fades remounted every row scrolled into view and
  // showed it half transparent. The list's item layout animation still moves rows on filter changes.
  const renderCatalogItem = (itemProps: LegendListRenderItemProps<ThreadSettingsCatalogItem>) => {
    const item = itemProps.item;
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
      className="flex-1 bg-screen"
      style={[
        READABLE_WIDTH_STYLE,
        { paddingTop: props.topInset, paddingBottom: props.bottomInset },
      ]}
      onLayout={(event) => setSheetHeight(event.nativeEvent.layout.height)}
    >
      <View className="flex-1" onLayout={(event) => setHeight(event.nativeEvent.layout.height)}>
        <View
          className="flex-1 flex-row"
          onLayout={(event) => setRowHeight(event.nativeEvent.layout.height)}
        >
          <ModelRail onContentHeight={setRailHeight} />
          <View className="my-2 w-px bg-foreground/[0.08]" />
          <View className="flex-1">
            {
              // oxlint-disable-next-line t3code/require-registered-list-scroll -- Sheet content; sheets sit outside workspace columns and keep their own header handling.
              <AnimatedLegendList
                alwaysBounceVertical
                automaticallyAdjustsScrollIndicatorInsets
                key={searching ? "search" : session.rail}
                className="flex-1"
                contentContainerStyle={{ paddingTop: 6, paddingBottom: listPaddingBottom }}
                contentInsetAdjustmentBehavior="never"
                data={listItems}
                estimatedItemSize={50}
                extraData={animationsReady}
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
                    <RefreshControl
                      refreshing={isRefreshingProviders}
                      onRefresh={refreshProviders}
                    />
                  ) : undefined
                }
                onLoad={() => setListLoaded(true)}
                onItemSizeChanged={({ itemKey, size }) =>
                  setItemSizes((sizes) => new Map(sizes).set(itemKey, size))
                }
                renderItem={renderCatalogItem}
                showImmediately
                showsVerticalScrollIndicator={false}
              />
            }
            {props.topInset > 0 ? <PickerFade edge="top" colorClassName="accent-screen" /> : null}
            {pinsOptions ? <PickerFade edge="bottom" colorClassName="accent-screen" /> : null}
          </View>
        </View>
        {pinsOptions ? options : null}
      </View>
    </View>
  );
}

// Android pushes the picker as a card, and iPad shows it as a centered form sheet.
const FITS_PICKER_SHEET = Platform.OS === "ios" && !Platform.isPad;

const ThreadSettingsPickerStack = createNativeStackNavigator<{ ThreadSettingsModels: undefined }>();

function ThreadSettingsModelsScreen() {
  const gt = useGT();
  const session = useThreadSettingsSession();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const overlap = useBarOverlap();
  const settingsMenus = useModelSettingsMenus();
  const ultracodeAction = useUltracodeAction();
  const search: AppBarSearch = {
    value: session.searchQuery,
    onChangeText: session.setSearchQuery,
    placeholder: gt`Find a model`,
    clearAccessibilityLabel: gt`Clear model search`,
    mode: "inline",
    compactToolbar: true,
  };
  const searchToolbarInset = useSearchToolbarInset(search);
  const { height: windowHeight } = useWindowDimensions();
  const metrics = useNativeLayoutMetrics();
  const [detent, setDetent] = useState(modelPickerDetent);
  const pendingFit = useRef<ReturnType<typeof setTimeout>>(undefined);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels a sheet resize still waiting when the picker closes
  useEffect(() => () => clearTimeout(pendingFit.current), []);
  // Insets and heights pass through in-between values while the sheet moves, so fit once they settle.
  const fitSheet = (contentHeight: number, sheetHeight: number) => {
    clearTimeout(pendingFit.current);
    pendingFit.current = setTimeout(() => {
      const parent = navigation.getParent();
      if (!FITS_PICKER_SHEET || !parent) return;
      const next = fitModelPickerDetent({
        contentHeight,
        sheetHeight,
        currentDetent: detent,
        windowHeight,
        metrics,
      });
      if (Math.abs(next - detent) * (sheetHeight / detent) < 1) return;
      setDetent(next);
      parent.setOptions({ sheetAllowedDetents: [next] });
    }, 150);
  };
  return (
    <>
      <AppBar
        title=""
        onBack={() => navigation.goBack()}
        search={search}
        actions={ultracodeAction ? [ultracodeAction] : undefined}
        menus={settingsMenus}
        hideBarWithBottomSearch
        hideBottomBorder
      />
      <ScreenContent surface="screen">
        <ThreadSettingsMainContent
          topInset={Math.max(searchToolbarInset ? 12 : 0, overlap)}
          bottomInset={insets.bottom}
          fitsContent={FITS_PICKER_SHEET && detent < 1}
          onFitHeight={fitSheet}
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
      onSelectModel={(option) => {
        const selection = withStoredThreadModelOptions(option, selectedThread.modelSelection);
        rememberModelOptions(selection.instanceId, selection.model, selection.options ?? []);
        updateModelSelection(selection);
      }}
      restoreSelection={withRememberedModelOptions}
      onUpdateOptionSelections={(options) => {
        rememberModelOptions(modelSelection.instanceId, modelSelection.model, options ?? []);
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
