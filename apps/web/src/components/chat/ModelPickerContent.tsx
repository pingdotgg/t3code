import { useUiTranslation } from "../../hooks/useUiTranslation";
import { useGT, useLocale, useMessages, plural, part } from "gt-react";
import { useLegendListRef } from "~/hooks/useLegendListRef";
import { observeResize } from "~/lib/observeResize";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  type ProviderInstanceId,
  type EnvironmentId,
  type ProviderDriverKind,
  type ResolvedKeybindingsConfig,
  MODEL_PICKER_JUMP_KEYBINDING_COMMANDS,
} from "@t3tools/contracts";
import { resolveSelectableModel } from "@t3tools/shared/model";
import { useAtomValue } from "@effect/atom-react";
import {
  formatProviderUpdateRequiredNotice,
  providerUpdateChannelLags,
} from "@t3tools/client-runtime/providerUpdateRequiredModels";
import { groupModelsBySubProvider } from "@t3tools/client-runtime/providerSubProviders";
import { useNavigate } from "@tanstack/react-router";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import {
  memo,
  useState,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  type ComponentProps,
  type ReactNode,
  type RefObject,
} from "react";
import { ChevronRightIcon, XIcon } from "lucide-react";
import { ModelListRow } from "./ModelListRow";
import { ModelPickerSidebar } from "./ModelPickerSidebar";
import { useProviderWorkspaceSnapshotRefresh } from "./useProviderWorkspaceSnapshotRefresh";
import { getProviderStatusMessage, hasProviderSetup } from "./ProviderStatusBanner";
import {
  modelPickerLegacySectionKey,
  modelPickerModelKey,
  modelPickerSubProviderSectionKey,
  parseModelPickerLegacySectionKey,
  parseModelPickerModelKey,
} from "./modelPickerKeys";
import { rankModelPickerSearch } from "@t3tools/client-runtime/model-search";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxSearchInput,
  ComboboxItem,
  ComboboxListVirtualized,
} from "../ui/combobox";
import { ModelEsque } from "./providerIconUtils";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { registerModelPickerContent } from "../../modelPickerVisibility";
import { primaryServerKeybindingsAtom } from "../../state/server";
import {
  modelPickerJumpCommandForIndex,
  modelPickerJumpIndexFromCommand,
  resolveShortcutCommand,
  shortcutLabelForCommand,
} from "../../keybindings";
import {
  useEnvironmentModelPreferences,
  useToggleEnvironmentModelFavorite,
} from "~/hooks/useSettings";
import { announce } from "~/lib/announce";
import { cn } from "~/lib/utils";
import { getVirtualizedScrollFadeClassName } from "../ui/scroll-area";
import { Button, InlineButton } from "../ui/button";
import { TooltipProvider } from "../ui/tooltip";
import { Badge } from "../ui/badge";
import {
  isProviderInstancePickerReady,
  isProviderInstancePickerVisible,
  shouldShowInstanceBadge,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import { providerModelKey, sortProviderModelItems } from "../../modelOrdering";
import { hasRuntimeModelCatalog } from "../../providerModels";

type ModelPickerItem = {
  slug: string;
  name: string;
  shortName?: string;
  subProvider?: string;
  badge?: "new";
  instanceId: ProviderInstanceId;
  driverKind: ProviderDriverKind;
  instanceDisplayName: string;
  instanceAccentColor?: string | undefined;
  acpRegistryAgentId?: string | undefined;
  acpRegistryIconUrl?: string | undefined;
  continuationGroupKey?: string | undefined;
  isLegacy?: boolean | undefined;
  isUnavailable?: boolean | undefined;
};

function isAdditiveModelSelectEvent(
  event: Event | { shiftKey?: boolean; metaKey?: boolean; ctrlKey?: boolean },
): boolean {
  return (
    ("shiftKey" in event && event.shiftKey === true) ||
    ("metaKey" in event && event.metaKey === true) ||
    ("ctrlKey" in event && event.ctrlKey === true)
  );
}

export function resolveModelPickerSelectedModel(input: {
  driverKind: ProviderDriverKind | undefined;
  model: string;
  options: ReadonlyArray<ModelEsque>;
}) {
  if (input.driverKind === "antigravity" && input.model === ANTIGRAVITY_DEFAULT_MODEL) {
    const availableModels = input.options.filter(
      (option) => option.slug !== ANTIGRAVITY_DEFAULT_MODEL && !option.isUnavailable,
    );
    return (
      availableModels.find((option) => option.aliases?.includes(ANTIGRAVITY_DEFAULT_MODEL)) ??
      availableModels.find((option) => option.isDefault)
    );
  }
  return input.options.find((option) => option.slug === input.model);
}

function shouldIncludeModelPickerOption(input: {
  readonly entry: ProviderInstanceEntry;
  readonly option: ModelEsque;
  readonly activeInstanceId: ProviderInstanceId;
  readonly activeModel: string;
}): boolean {
  if (input.entry.driverKind === "antigravity" && input.option.slug === ANTIGRAVITY_DEFAULT_MODEL) {
    return false;
  }
  if (isProviderInstancePickerReady(input.entry)) return true;
  return (
    input.entry.enabled &&
    hasRuntimeModelCatalog(input.entry.driverKind) &&
    input.entry.instanceId === input.activeInstanceId &&
    input.option.slug === input.activeModel &&
    input.option.isUnavailable === true
  );
}

function shouldOfferModelPickerSetup(
  entry: ProviderInstanceEntry,
  options: ReadonlyArray<ModelEsque>,
): boolean {
  return (
    entry.enabled &&
    entry.status !== "disabled" &&
    hasProviderSetup(entry.snapshot) &&
    (!isProviderInstancePickerReady(entry) ||
      !entry.installed ||
      entry.snapshot.auth.status === "unauthenticated" ||
      !options.some((option) => !option.isUnavailable))
  );
}

function adjacentModelPickerProvider(input: {
  entries: ReadonlyArray<ProviderInstanceEntry>;
  selectedInstanceId: ProviderInstanceId | "favorites";
  direction: 1 | -1;
  disabledInstanceIds: ReadonlySet<ProviderInstanceId> | undefined;
  selectableUnavailableInstanceIds: ReadonlySet<ProviderInstanceId> | undefined;
}) {
  const providers: Array<ProviderInstanceId | "favorites"> = [
    "favorites",
    ...input.entries
      .filter(
        (entry) =>
          !input.disabledInstanceIds?.has(entry.instanceId) &&
          (isProviderInstancePickerReady(entry) ||
            input.selectableUnavailableInstanceIds?.has(entry.instanceId)),
      )
      .map((entry) => entry.instanceId),
  ];
  const index = providers.indexOf(input.selectedInstanceId);
  return providers[
    index < 0
      ? input.direction === 1
        ? 0
        : providers.length - 1
      : (index + input.direction + providers.length) % providers.length
  ]!;
}

const EMPTY_MODEL_JUMP_LABELS = new Map<string, string>();
const MODEL_LIST_ESTIMATED_ITEM_SIZE = 32;
const DOCKED_MODEL_LIST_ESTIMATED_ITEM_SIZE = 34;
// Rendered heights in `--spacing` units. Chrome is the search box and list padding, plus a 1px border.
const ROW_UNITS = 8;
const ROW_SEPARATOR_UNITS = 0.5;
const LIST_CHROME_UNITS = 13.5;
// A docked row is 8.5 units plus a 0.5-unit separator, capped at 6 visible rows before scrolling.
const DOCKED_ROW_STEP_UNITS = 9;
// Two-line sub-provider headers are ~14px taller than a standard model row.
const DOCKED_SUB_PROVIDER_HEADER_EXTRA_UNITS = 3.5;
// 6px top/bottom content padding (3 units) minus one trailing separator (0.5) plus 0.25 rounding buffer.
const DOCKED_LIST_FIT_CHROME_UNITS = 2.75;
const DOCKED_LIST_MAX_ROWS = 6;
const DOCKED_LIST_MAX_UNITS =
  DOCKED_LIST_MAX_ROWS * DOCKED_ROW_STEP_UNITS + DOCKED_LIST_FIT_CHROME_UNITS;
// Keep vertical padding on LegendList's content container so its measured contentLength matches scrollHeight.
const MODEL_LIST_CONTENT_STYLE = { paddingTop: 6, paddingBottom: 6 } as const;

function ModelListSeparator() {
  return <div className="h-0.5" />;
}

/** The stacked picker sizes its list to its rows, so the settings below stay in view. */
function dockedListHeight(rows: number, subProviderHeaderCount = 0) {
  if (rows <= 0) return undefined;
  const fitUnits =
    rows * DOCKED_ROW_STEP_UNITS +
    subProviderHeaderCount * DOCKED_SUB_PROVIDER_HEADER_EXTRA_UNITS +
    DOCKED_LIST_FIT_CHROME_UNITS;
  const units = Math.min(fitUnits, DOCKED_LIST_MAX_UNITS);
  return `calc(var(--spacing) * ${units})`;
}

function modelJumpLabelsByKey(
  modelKeys: ReadonlyArray<string>,
  keybindings: ResolvedKeybindingsConfig,
  terminalOpen: boolean,
): ReadonlyMap<string, string> {
  const shortcutLabelOptions = {
    platform: navigator.platform,
    context: { terminalFocus: false, terminalOpen, modelPickerOpen: true },
  };
  const mapping = new Map<string, string>();
  for (const [index, modelKey] of modelKeys.entries()) {
    const command = modelPickerJumpCommandForIndex(index);
    const label = command && shortcutLabelForCommand(keybindings, command, shortcutLabelOptions);
    if (label) {
      mapping.set(modelKey, label);
    }
  }
  return mapping.size > 0 ? mapping : EMPTY_MODEL_JUMP_LABELS;
}

function ModelPickerProviderNotices({
  setupEntries,
  updateRequiredNotices,
  emptyLabel,
  onRequestClose,
  onOpenProviderSetup,
}: {
  setupEntries: ReadonlyArray<ProviderInstanceEntry>;
  emptyLabel: string;
  updateRequiredNotices: ReadonlyArray<{
    instanceId: ProviderInstanceId;
    notice: string;
    canUpdateInSettings: boolean;
  }>;
  onRequestClose: (() => void) | undefined;
  onOpenProviderSetup: ((instanceId: ProviderInstanceId) => void) | undefined;
}) {
  const t = useUiTranslation();
  const messages = useMessages();
  const navigate = useNavigate();
  return (
    <>
      {setupEntries.length > 0 ? (
        <div className="max-h-44 shrink-0 overflow-y-auto border-t border-border/70 p-2">
          {setupEntries.map((entry) => (
            <div key={entry.instanceId} className="px-2 py-1.5 text-xs leading-snug">
              <p className="line-clamp-3 text-muted-foreground">
                {getProviderStatusMessage(entry.snapshot, messages)}
              </p>
              <InlineButton
                className="mt-1"
                onClick={() => {
                  onRequestClose?.();
                  onOpenProviderSetup?.(entry.instanceId);
                }}
              >
                {setupEntries.length > 1
                  ? t("Set up {name}", { name: entry.displayName })
                  : t("Open provider setup")}
              </InlineButton>
            </div>
          ))}
        </div>
      ) : (
        <ComboboxEmpty className="empty:h-0">{emptyLabel}</ComboboxEmpty>
      )}
      {updateRequiredNotices.map(({ instanceId, notice, canUpdateInSettings }) => (
        <p
          key={instanceId}
          className="shrink-0 border-t border-border/60 px-4 py-2 text-xs leading-snug text-muted-foreground"
        >
          {notice}
          {canUpdateInSettings ? (
            <>
              {" "}
              <InlineButton
                onClick={() => {
                  onRequestClose?.();
                  void navigate({ to: "/settings/providers" });
                }}
              >
                {t("Provider settings")}
              </InlineButton>
            </>
          ) : null}
        </p>
      ))}
    </>
  );
}

function ModelPickerList({
  listRef,
  itemKeys,
  extraData,
  renderItem,
  height,
  estimatedItemSize,
}: {
  listRef: RefObject<LegendListRef | null>;
  itemKeys: ReadonlyArray<string>;
  extraData: unknown;
  renderItem: (props: { item: string; index: number }) => ReactNode;
  /** A fixed height from the rows on show; without it the list fills the space it is given. */
  height?: string | undefined;
  estimatedItemSize: number;
}) {
  const [scrollState, setScrollState] = useState({
    top: false,
    bottom: false,
    overflows: false,
  });
  const directScrollRef = useRef<HTMLDivElement | null>(null);
  const directContentRef = useRef<HTMLDivElement | null>(null);
  const useDirectList = itemKeys.length <= 80;
  const updateDirectScrollFades = () => {
    const scroller = directScrollRef.current;
    if (!scroller) return;
    const overflows =
      scroller.clientHeight > 0 && scroller.scrollHeight > scroller.clientHeight + 1;
    const top = overflows && scroller.scrollTop > 1;
    const bottom =
      overflows && scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 1;
    setScrollState((current) =>
      current.top === top && current.bottom === bottom && current.overflows === overflows
        ? current
        : { top, bottom, overflows },
    );
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures native scroll overflow and fades for short non-virtualized model lists
  useLayoutEffect(() => {
    if (!useDirectList) return;
    const scroller = directScrollRef.current;
    if (!scroller) return;
    const sync = () => {
      const overflows =
        scroller.clientHeight > 0 && scroller.scrollHeight > scroller.clientHeight + 1;
      const top = overflows && scroller.scrollTop > 1;
      const bottom =
        overflows && scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 1;
      setScrollState((current) =>
        current.top === top && current.bottom === bottom && current.overflows === overflows
          ? current
          : { top, bottom, overflows },
      );
    };
    sync();
    const stopScroller = observeResize(scroller, sync);
    const content = directContentRef.current;
    const stopContent = content ? observeResize(content, sync) : undefined;
    return () => {
      stopScroller();
      stopContent?.();
    };
  }, [useDirectList]);

  const updateScrollFades = () => {
    const metrics = listRef.current?.getState();
    if (!metrics) return;
    const overflows = metrics.scrollLength > 0 && metrics.contentLength > metrics.scrollLength + 1;
    const top = overflows && !metrics.isAtStart;
    const bottom = overflows && !metrics.isAtEnd;
    setScrollState((current) =>
      current.top === top && current.bottom === bottom && current.overflows === overflows
        ? current
        : { top, bottom, overflows },
    );
  };
  const scrollRef = useLegendListRef(listRef, updateScrollFades);

  // Short lists (including live search results) render directly to avoid LegendList
  // recycling/blank-frame flashes when container height shrinks during typing.
  if (useDirectList) {
    return (
      <div
        className={cn(
          "relative min-h-0 overflow-hidden",
          height === undefined
            ? itemKeys.length > 0 && "flex-1"
            : itemKeys.length > 0 && "min-h-0 shrink",
        )}
        style={height === undefined ? undefined : { height }}
      >
        <ComboboxListVirtualized flush>
          <div
            ref={directScrollRef}
            onScroll={updateDirectScrollFades}
            className={cn(
              "h-full overflow-y-auto overflow-x-hidden overscroll-y-contain [&::-webkit-scrollbar-track]:my-1.5",
              scrollState.overflows && "scrollbar-gutter-stable",
              getVirtualizedScrollFadeClassName({
                top: scrollState.top,
                bottom: scrollState.bottom,
              }),
            )}
          >
            <div
              ref={directContentRef}
              className={cn(
                "flex flex-col gap-0.5 py-1.5",
                scrollState.overflows ? "ps-2 pe-1" : "px-2",
              )}
            >
              {itemKeys.map((item, index) => (
                <div key={item}>{renderItem({ item, index })}</div>
              ))}
            </div>
          </div>
        </ComboboxListVirtualized>
      </div>
    );
  }

  return (
    <div
      className={cn(
        "relative min-h-0 overflow-hidden",
        height === undefined
          ? itemKeys.length > 0 && "flex-1"
          : itemKeys.length > 0 && "min-h-0 shrink",
      )}
      style={height === undefined ? undefined : { height }}
    >
      <ComboboxListVirtualized flush>
        <LegendList<string>
          ref={scrollRef}
          data={itemKeys}
          extraData={extraData}
          keyExtractor={(modelKey) => modelKey}
          renderItem={renderItem}
          estimatedItemSize={estimatedItemSize}
          drawDistance={480}
          contentContainerStyle={MODEL_LIST_CONTENT_STYLE}
          contentContainerClassName={scrollState.overflows ? "ps-2 pe-1" : "px-2"}
          ItemSeparatorComponent={ModelListSeparator}
          onLayout={updateScrollFades}
          onScroll={updateScrollFades}
          onReady={updateScrollFades}
          className={cn(
            "h-full overflow-x-hidden overscroll-y-contain [&::-webkit-scrollbar-track]:my-1.5",
            scrollState.overflows && "scrollbar-gutter-stable",
            getVirtualizedScrollFadeClassName({
              top: scrollState.top,
              bottom: scrollState.bottom,
            }),
          )}
        />
      </ComboboxListVirtualized>
    </div>
  );
}

// Capture gives picker shortcuts priority over the composer.
function WindowKeyDownListener({ onKeyDown }: { onKeyDown: (event: KeyboardEvent) => void }) {
  const view = useOwnerWindow();
  const handleKeyDown = useEffectEvent(onKeyDown);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes a capture-phase window keydown listener for the picker's lifetime
  useEffect(() => {
    const listener = (event: KeyboardEvent) => handleKeyDown(event);
    view.addEventListener("keydown", listener, true);
    return () => {
      view.removeEventListener("keydown", listener, true);
    };
  }, [view]);
  return null;
}

export const ModelPickerContent = memo(function ModelPickerContent(props: {
  environmentId: EnvironmentId | null;
  /** Keeps the open provider tab's catalog fresh for this directory. */
  workspaceCwd?: string | null;
  activeInstanceId: ProviderInstanceId;
  model: string;
  selectedModels?: ReadonlyArray<{ instanceId: ProviderInstanceId; model: string }>;
  onToggleModel?: (instanceId: ProviderInstanceId, model: string) => void;
  lockedProvider: ProviderDriverKind | null;
  lockedContinuationGroupKey?: string | null;
  instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  keybindings?: ResolvedKeybindingsConfig;
  modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  terminalOpen: boolean;
  onRequestClose?: () => void;
  onOpenProviderSetup?: (instanceId: ProviderInstanceId) => void;
  getModelDisabledReason?: (instanceId: ProviderInstanceId, model: string) => string | null;
  onInstanceModelChange: (instanceId: ProviderInstanceId, model: string) => void;
  /** The owning popup moves focus here when it opens (its `initialFocus`). */
  searchInputRef: RefObject<HTMLInputElement | null>;
  /**
   * Stacks in one column above the popup's effort column: the provider tabs run along the top,
   * the search stays a single icon until it is used, and the list takes its height from its rows.
   */
  docked?: boolean;
  /** Right at the end of the search text moves into the popup's effort column. */
  onFocusEffort?: () => void;
  /** Closes the list column, inside the popup's fixed height. */
  listFooter?: ReactNode;
  onAddProvider?: () => void;
}) {
  const t = useUiTranslation();
  const gt = useGT();
  const messages = useMessages();
  const locale = useLocale();
  const {
    searchInputRef,
    keybindings: providedKeybindings,
    modelOptionsByInstance,
    instanceEntries,
    getModelDisabledReason,
    onInstanceModelChange,
    onToggleModel,
    onRequestClose,
    onOpenProviderSetup,
  } = props;
  const [searchQuery, setSearchQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const docked = props.docked === true;
  const modelListRef = useRef<LegendListRef | null>(null);
  const pickerContentRef = useRef<HTMLDivElement>(null);
  const view = useOwnerWindow();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes this picker's mount to global keydown handlers
  useLayoutEffect(() => registerModelPickerContent(view.document), [view]);
  const highlightedModelKeyRef = useRef<string | null>(null);
  const { favorites } = useEnvironmentModelPreferences(props.environmentId);
  const activeEntry = props.instanceEntries.find(
    (entry) => entry.instanceId === props.activeInstanceId,
  );
  const activeModel = resolveModelPickerSelectedModel({
    driverKind: activeEntry?.driverKind,
    model: props.model,
    options: modelOptionsByInstance.get(props.activeInstanceId) ?? [],
  });
  const activeModelSlug =
    activeModel?.slug ?? (props.model === ANTIGRAVITY_DEFAULT_MODEL ? "" : props.model);
  const activeModelKey = activeModelSlug
    ? modelPickerModelKey(props.activeInstanceId, activeModelSlug)
    : null;
  const selectedModelKeys = props.selectedModels?.map((selection) => {
    const entry = instanceEntries.find((entry) => entry.instanceId === selection.instanceId);
    const model = resolveModelPickerSelectedModel({
      driverKind: entry?.driverKind,
      model: selection.model,
      options: modelOptionsByInstance.get(selection.instanceId) ?? [],
    });
    return modelPickerModelKey(selection.instanceId, model?.slug ?? selection.model);
  });
  const selectedModelKeySet = new Set(
    selectedModelKeys ?? (activeModelKey ? [activeModelKey] : []),
  );
  const activeInstanceHasSelectableUnavailableModel =
    activeEntry !== undefined &&
    (modelOptionsByInstance.get(props.activeInstanceId) ?? []).some((option) =>
      shouldIncludeModelPickerOption({
        entry: activeEntry,
        option,
        activeInstanceId: props.activeInstanceId,
        activeModel: activeModelSlug,
      }),
    ) &&
    !isProviderInstancePickerReady(activeEntry);
  const activeInstanceNeedsSetup =
    onOpenProviderSetup !== undefined &&
    activeEntry !== undefined &&
    shouldOfferModelPickerSetup(
      activeEntry,
      modelOptionsByInstance.get(props.activeInstanceId) ?? [],
    );
  const [selectedInstanceId, setSelectedInstanceId] = useState<ProviderInstanceId | "favorites">(
    () => {
      if (
        props.lockedProvider !== null ||
        activeInstanceHasSelectableUnavailableModel ||
        activeInstanceNeedsSetup
      ) {
        return props.activeInstanceId;
      }
      const hasPickableFavorite = favorites.some((favorite) => {
        const entry = instanceEntries.find((entry) => entry.instanceId === favorite.provider);
        return (
          entry !== undefined &&
          (modelOptionsByInstance.get(favorite.provider) ?? []).some(
            (option) =>
              option.slug === favorite.model &&
              shouldIncludeModelPickerOption({
                entry,
                option,
                activeInstanceId: props.activeInstanceId,
                activeModel: activeModelSlug,
              }),
          )
        );
      });
      return hasPickableFavorite ? "favorites" : props.activeInstanceId;
    },
  );
  const { scanning: workspaceModelsScanning } = useProviderWorkspaceSnapshotRefresh({
    environmentId: props.environmentId,
    gitCwd: props.workspaceCwd ?? null,
    instanceId: selectedInstanceId === "favorites" ? undefined : selectedInstanceId,
  });
  const favoritesSet = new Set(favorites.map((fav) => providerModelKey(fav.provider, fav.model)));
  const [expandedLegacyInstances, setExpandedLegacyInstances] = useState(
    () =>
      new Set<ProviderInstanceId>(
        activeModel?.isLegacy &&
          !favoritesSet.has(providerModelKey(props.activeInstanceId, activeModelSlug))
          ? [props.activeInstanceId]
          : [],
      ),
  );
  // The thread's backend opens expanded, so its models show without a click.
  const [expandedSubProviderKeys, setExpandedSubProviderKeys] = useState(
    () =>
      new Set<string>(
        activeModel?.subProvider
          ? [modelPickerSubProviderSectionKey(props.activeInstanceId, activeModel.subProvider)]
          : [],
      ),
  );
  const serverKeybindings = useAtomValue(primaryServerKeybindingsAtom);
  const keybindings = providedKeybindings ?? serverKeybindings;
  const [searchHeight, setSearchHeight] = useState(0);
  const toggleFavorite = useToggleEnvironmentModelFavorite(props.environmentId);

  const focusSearchInput = () => {
    searchInputRef.current?.focus({ preventScroll: true });
  };
  /** Collapses the search back to its icon; the input keeps focus, so the keys still work. */
  const closeSearch = () => {
    setSearchOpen(false);
    setSearchQuery("");
  };

  const handleSelectInstance = (instanceId: ProviderInstanceId | "favorites") => {
    setSelectedInstanceId(instanceId);
    // Focusing the search on touch raises the on-screen keyboard on every provider tap.
    if (view.matchMedia("(pointer: coarse)").matches) return;
    view.requestAnimationFrame(() => {
      focusSearchInput();
    });
  };

  const toggleLegacySection = (instanceId: ProviderInstanceId) => {
    setExpandedLegacyInstances((expanded) => {
      const next = new Set(expanded);
      if (next.has(instanceId)) {
        next.delete(instanceId);
      } else {
        next.add(instanceId);
      }
      return next;
    });
  };

  const toggleSubProviderSection = (key: string) => {
    setExpandedSubProviderKeys((expanded) => {
      const next = new Set(expanded);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  };

  const handleModelSelect = (
    modelSlug: string,
    instanceId: ProviderInstanceId,
    additive = false,
  ): string | null => {
    if (getModelDisabledReason?.(instanceId, modelSlug)) {
      return null;
    }
    const options = modelOptionsByInstance.get(instanceId);
    if (!options) {
      return null;
    }
    const entry = instanceEntries.find((candidate) => candidate.instanceId === instanceId);
    if (!entry) {
      return null;
    }
    const resolvedModel = resolveSelectableModel(entry.driverKind, modelSlug, options);
    if (!resolvedModel) return null;
    if (additive && onToggleModel) {
      onToggleModel(instanceId, resolvedModel);
    } else {
      onInstanceModelChange(instanceId, resolvedModel);
      // Picking several models keeps the search up for the next one.
      if (docked) closeSearch();
    }
    return resolvedModel;
  };

  const modelJumpShortcutContext = {
    terminalFocus: false,
    terminalOpen: props.terminalOpen,
    modelPickerOpen: true,
  } as const;
  const lockedProvider = props.lockedProvider;
  const lockedContinuationGroupKey = props.lockedContinuationGroupKey;
  const canOpenProviderSetup = onOpenProviderSetup !== undefined;

  const entryByInstanceId = new Map(instanceEntries.map((entry) => [entry.instanceId, entry]));
  const matchesLockedProvider = (
    entry: Pick<ProviderInstanceEntry, "driverKind" | "continuationGroupKey">,
  ): boolean => {
    if (lockedProvider === null) return true;
    if (entry.driverKind !== lockedProvider) return false;
    if (!lockedContinuationGroupKey) return true;
    return entry.continuationGroupKey === lockedContinuationGroupKey;
  };

  const selectableUnavailableInstanceIds = (() => {
    const instanceIds = new Set<ProviderInstanceId>();
    if (activeInstanceHasSelectableUnavailableModel) {
      instanceIds.add(props.activeInstanceId);
    }
    if (canOpenProviderSetup) {
      for (const entry of instanceEntries) {
        if (
          shouldOfferModelPickerSetup(entry, modelOptionsByInstance.get(entry.instanceId) ?? [])
        ) {
          instanceIds.add(entry.instanceId);
        }
      }
    }
    return instanceIds.size > 0 ? instanceIds : undefined;
  })();

  const flatModels = (() => {
    const out: ModelPickerItem[] = [];
    const seenKeys = new Set<string>();
    for (const [instanceId, models] of modelOptionsByInstance) {
      const entry = entryByInstanceId.get(instanceId);
      if (!entry) {
        continue;
      }
      for (const model of models) {
        const key = modelPickerModelKey(instanceId, model.slug);
        if (
          seenKeys.has(key) ||
          !shouldIncludeModelPickerOption({
            entry,
            option: model,
            activeInstanceId: props.activeInstanceId,
            activeModel: activeModelSlug,
          })
        ) {
          continue;
        }
        seenKeys.add(key);
        out.push({
          slug: model.slug,
          name: model.name,
          ...(model.shortName ? { shortName: model.shortName } : {}),
          ...(model.subProvider ? { subProvider: model.subProvider } : {}),
          ...(model.badge ? { badge: model.badge } : {}),
          ...(model.isLegacy ? { isLegacy: true } : {}),
          ...(model.isUnavailable ? { isUnavailable: true } : {}),
          instanceId,
          driverKind: entry.driverKind,
          instanceDisplayName: entry.displayName,
          ...(entry.accentColor ? { instanceAccentColor: entry.accentColor } : {}),
          ...(entry.acpRegistryAgentId ? { acpRegistryAgentId: entry.acpRegistryAgentId } : {}),
          ...(entry.acpRegistryIconUrl ? { acpRegistryIconUrl: entry.acpRegistryIconUrl } : {}),
          ...(entry.continuationGroupKey
            ? { continuationGroupKey: entry.continuationGroupKey }
            : {}),
        });
      }
    }
    return out;
  })();

  const subProvidersByInstance = new Map(
    instanceEntries.flatMap((entry) =>
      entry.snapshot.subProviders?.length
        ? [[entry.instanceId, entry.snapshot.subProviders] as const]
        : [],
    ),
  );
  const isLocked = lockedProvider !== null;
  const isSearching = searchQuery.trim().length > 0;
  // Fit the tallest tab so switching tabs never resizes the popup and moves the rail under the cursor.
  const tallestTabUnits = (() => {
    const unitsByTab = new Map<ProviderInstanceId | "favorites", number>();
    const addRow = (tab: ProviderInstanceId | "favorites") => {
      const previous = unitsByTab.get(tab);
      unitsByTab.set(
        tab,
        previous === undefined ? ROW_UNITS : previous + ROW_SEPARATOR_UNITS + ROW_UNITS,
      );
    };
    const tabsWithLegacyRow = new Set<ProviderInstanceId>();
    for (const model of flatModels) {
      if (!matchesLockedProvider(model)) continue;
      const isFavorite = favoritesSet.has(providerModelKey(model.instanceId, model.slug));
      if (isFavorite) addRow("favorites");
      if (model.isLegacy && !isFavorite) {
        tabsWithLegacyRow.add(model.instanceId);
      } else {
        addRow(model.instanceId);
      }
    }
    for (const instanceId of tabsWithLegacyRow) addRow(instanceId);
    for (const [instanceId, subProviders] of subProvidersByInstance) {
      for (const _subProvider of subProviders) addRow(instanceId);
    }
    return Math.max(0, ...unitsByTab.values());
  })();
  const lockedDisabledInstanceIds = (() => {
    if (!isLocked) {
      return undefined;
    }
    const disabled = new Set<ProviderInstanceId>();
    for (const entry of instanceEntries) {
      if (!matchesLockedProvider(entry)) {
        disabled.add(entry.instanceId);
      }
    }
    return disabled;
  })();
  const sidebarInstanceEntries = (() => {
    const enabledEntries = instanceEntries.filter(isProviderInstancePickerVisible);
    if (!isLocked) {
      return enabledEntries;
    }
    const available: ProviderInstanceEntry[] = [];
    const disabled: ProviderInstanceEntry[] = [];
    for (const entry of enabledEntries) {
      if (matchesLockedProvider(entry)) {
        available.push(entry);
      } else {
        disabled.push(entry);
      }
    }
    return [...available, ...disabled];
  })();
  const showSidebar = (docked ? !searchOpen : !isSearching) && sidebarInstanceEntries.length > 0;
  const instanceOrder = instanceEntries.map((entry) => entry.instanceId);

  const filteredModels = (() => {
    let result = flatModels;

    if (searchQuery.trim()) {
      const candidates =
        lockedProvider !== null ? result.filter((m) => matchesLockedProvider(m)) : result;
      return rankModelPickerSearch(candidates, searchQuery, (model) => ({
        name: model.name,
        slug: model.slug,
        ...(model.shortName ? { shortName: model.shortName } : {}),
        ...(model.subProvider ? { subProvider: model.subProvider } : {}),
        driverKind: model.driverKind,
        providerDisplayName: model.instanceDisplayName,
        isFavorite: favoritesSet.has(providerModelKey(model.instanceId, model.slug)),
      }));
    }

    if (lockedProvider !== null) {
      result = result.filter((m) => matchesLockedProvider(m));
      if (selectedInstanceId === "favorites") {
        result = result.filter((m) => favoritesSet.has(providerModelKey(m.instanceId, m.slug)));
      } else {
        result = result.filter((m) => m.instanceId === selectedInstanceId);
      }
    } else if (selectedInstanceId === "favorites") {
      result = result.filter((m) => favoritesSet.has(providerModelKey(m.instanceId, m.slug)));
    } else {
      result = result.filter((m) => m.instanceId === selectedInstanceId);
    }

    return sortProviderModelItems(result, {
      favoriteModelKeys: favoritesSet,
      groupFavorites: selectedInstanceId !== "favorites",
      instanceOrder: selectedInstanceId === "favorites" ? instanceOrder : [],
    });
  })();

  const legacySection = (() => {
    if (docked || isSearching || selectedInstanceId === "favorites") {
      return null;
    }
    const currentModels: ModelPickerItem[] = [];
    const legacyModels: ModelPickerItem[] = [];
    for (const model of filteredModels) {
      const isLegacy =
        model.isLegacy && !favoritesSet.has(providerModelKey(model.instanceId, model.slug));
      (isLegacy ? legacyModels : currentModels).push(model);
    }
    if (legacyModels.length === 0) {
      return null;
    }
    return {
      key: modelPickerLegacySectionKey(selectedInstanceId),
      currentModels,
      legacyModels,
      isExpanded: expandedLegacyInstances.has(selectedInstanceId),
    };
  })();

  // A provider whose models run on several backends, such as fx, lists each
  // backend as a collapsible heading. Search and Favorites stay flat.
  const subProviderSections = (() => {
    const subProviders =
      isSearching || selectedInstanceId === "favorites"
        ? undefined
        : subProvidersByInstance.get(selectedInstanceId);
    if (!subProviders || selectedInstanceId === "favorites") return null;
    const { ungrouped, groups } = groupModelsBySubProvider(
      filteredModels,
      subProviders,
      (model) => model.subProvider,
    );
    return {
      ungrouped,
      sections: groups.map(({ subProvider, models }) => {
        const key = modelPickerSubProviderSectionKey(selectedInstanceId, subProvider.name);
        return {
          key,
          name: subProvider.name,
          unavailableReason: subProvider.unavailableReason,
          models,
          isExpanded: expandedSubProviderKeys.has(key),
        };
      }),
    };
  })();
  const subProviderSectionByKey = new Map(
    subProviderSections?.sections.map((section) => [section.key, section] as const),
  );

  const visibleModels = (() => {
    if (subProviderSections) {
      return [
        ...subProviderSections.ungrouped,
        ...subProviderSections.sections.flatMap((section) =>
          section.isExpanded ? section.models : [],
        ),
      ];
    }
    if (!legacySection) {
      return filteredModels;
    }
    return [
      ...legacySection.currentModels,
      ...(legacySection.isExpanded ? legacySection.legacyModels : []),
    ];
  })();

  const selectedEntry =
    selectedInstanceId === "favorites" ? undefined : entryByInstanceId.get(selectedInstanceId);
  const providerSetupEntries =
    !isSearching && canOpenProviderSetup
      ? instanceEntries.filter(
          (entry) =>
            matchesLockedProvider(entry) &&
            shouldOfferModelPickerSetup(
              entry,
              modelOptionsByInstance.get(entry.instanceId) ?? [],
            ) &&
            (selectedEntry
              ? entry.instanceId === selectedEntry.instanceId
              : filteredModels.length === 0),
        )
      : [];

  const updateRequiredNotices = instanceEntries.flatMap((entry) => {
    const shown = isSearching
      ? matchesLockedProvider(entry)
      : entry.instanceId === selectedEntry?.instanceId;
    const notice = shown
      ? formatProviderUpdateRequiredNotice(entry.snapshot, searchQuery, messages, locale)
      : null;
    return notice
      ? [
          {
            instanceId: entry.instanceId,
            notice,
            canUpdateInSettings: !providerUpdateChannelLags(entry.snapshot, searchQuery),
          },
        ]
      : [];
  });

  const modelJumpModelKeys = visibleModels
    .filter((model) => !getModelDisabledReason?.(model.instanceId, model.slug))
    .slice(0, MODEL_PICKER_JUMP_KEYBINDING_COMMANDS.length)
    .map((model) => modelPickerModelKey(model.instanceId, model.slug));
  const allItemKeys = ((): string[] => [
    ...flatModels.map((model) => modelPickerModelKey(model.instanceId, model.slug)),
    ...new Set(
      flatModels
        .filter((model) => model.isLegacy)
        .map((model) => modelPickerLegacySectionKey(model.instanceId)),
    ),
    ...[...subProvidersByInstance].flatMap(([instanceId, subProviders]) =>
      subProviders.map((subProvider) =>
        modelPickerSubProviderSectionKey(instanceId, subProvider.name),
      ),
    ),
  ])();
  const filteredItemKeys = ((): string[] => {
    const keyOf = (model: ModelPickerItem) => modelPickerModelKey(model.instanceId, model.slug);
    if (subProviderSections) {
      return [
        ...subProviderSections.ungrouped.map(keyOf),
        ...subProviderSections.sections.flatMap((section) => [
          section.key,
          ...(section.isExpanded ? section.models.map(keyOf) : []),
        ]),
      ];
    }
    const modelKeys = visibleModels.map(keyOf);
    // The toggle trails the list, so expanding it reveals older models above it.
    return legacySection ? [...modelKeys, legacySection.key] : modelKeys;
  })();
  const filteredModelByKey = ((): ReadonlyMap<string, ModelPickerItem> =>
    new Map(
      visibleModels.map(
        (model) => [modelPickerModelKey(model.instanceId, model.slug), model] as const,
      ),
    ))();

  const modelJumpLabelByKey = modelJumpLabelsByKey(
    modelJumpModelKeys,
    keybindings,
    props.terminalOpen,
  );
  const badgedInstanceIds = new Set(
    instanceEntries
      .filter((entry) => shouldShowInstanceBadge(entry, instanceEntries))
      .map((entry) => entry.instanceId),
  );
  const modelListExtraData = {
    badgedInstanceIds,
    favoritesSet,
    modelJumpLabelByKey,
    activeModelKey,
    selectedModelKeySet,
  };

  const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.repeat ||
      event.isComposing ||
      event.keyCode === 229 ||
      isCommandPaletteOpen(view)
    ) {
      return;
    }

    const command = resolveShortcutCommand(event, keybindings, {
      platform: navigator.platform,
      context: modelJumpShortcutContext,
    });
    if (command === "modelPicker.previousProvider" || command === "modelPicker.nextProvider") {
      event.preventDefault();
      event.stopPropagation();
      const next = adjacentModelPickerProvider({
        entries: sidebarInstanceEntries,
        selectedInstanceId,
        direction: command === "modelPicker.nextProvider" ? 1 : -1,
        disabledInstanceIds: lockedDisabledInstanceIds,
        selectableUnavailableInstanceIds,
      });
      setSearchQuery("");
      setSearchOpen(false);
      handleSelectInstance(next);
      announce(
        next === "favorites" ? gt`Favorites` : (entryByInstanceId.get(next)?.displayName ?? next),
        "model-picker",
      );
      return;
    }
    const jumpIndex = modelPickerJumpIndexFromCommand(command ?? "");
    if (jumpIndex === null) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();

    const targetModelKey = modelJumpModelKeys[jumpIndex];
    if (!targetModelKey) {
      return;
    }
    const model = parseModelPickerModelKey(targetModelKey);
    if (!model) {
      return;
    }
    const selectedSlug = handleModelSelect(model.slug, model.instanceId);
    if (selectedSlug === null) return;
    const name = flatModels.find(
      (item) => item.slug === selectedSlug && item.instanceId === model.instanceId,
    )?.name;
    announce(gt`Model: ${{ name: name ?? selectedSlug }}`, "model-picker");
  };

  const onSearchChange: NonNullable<ComponentProps<typeof ComboboxSearchInput>["onChange"]> = (
    e,
  ) => {
    if (!isSearching) setSearchHeight(pickerContentRef.current?.offsetHeight ?? 0);
    if (docked) setSearchOpen(true);
    setSearchQuery(e.target.value);
  };
  const onSearchKeyDown: NonNullable<ComponentProps<typeof ComboboxSearchInput>["onKeyDown"]> = (
    e,
  ) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) {
      (e as typeof e & { preventBaseUIHandler?: () => void }).preventBaseUIHandler?.();
      e.stopPropagation();
      return;
    }
    if (
      showSidebar &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      ((e.key === "ArrowLeft" && !e.shiftKey && searchQuery.length === 0) ||
        (e.key === "Tab" && e.shiftKey))
    ) {
      const sidebar = e.currentTarget
        .closest("[data-model-picker-content]")
        ?.querySelector("[data-model-picker-sidebar]");
      const button =
        sidebar?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]:not(:disabled)') ??
        sidebar?.querySelector<HTMLButtonElement>("button:not(:disabled)");
      if (button) {
        e.preventDefault();
        e.stopPropagation();
        button.focus();
        return;
      }
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      // An open search closes first; a second Escape closes the picker.
      if (docked && searchOpen) closeSearch();
      else onRequestClose?.();
      return;
    }
    if (
      props.onFocusEffort &&
      e.key === "ArrowRight" &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.shiftKey &&
      e.currentTarget.selectionStart === searchQuery.length
    ) {
      e.preventDefault();
      e.stopPropagation();
      // The column shows the selected model's effort, so a highlighted model is picked
      // first; the owning popup then moves focus to that model's levels.
      const highlighted = highlightedModelKeyRef.current
        ? parseModelPickerModelKey(highlightedModelKeyRef.current)
        : null;
      const pickedNew =
        highlighted !== null &&
        highlightedModelKeyRef.current !== activeModelKey &&
        handleModelSelect(highlighted.slug, highlighted.instanceId) !== null;
      if (!pickedNew) props.onFocusEffort();
      return;
    }
    if (e.key === "Enter" && highlightedModelKeyRef.current) {
      (e as typeof e & { preventBaseUIHandler?: () => void }).preventBaseUIHandler?.();
      e.preventDefault();
      e.stopPropagation();
      const legacyInstanceId = parseModelPickerLegacySectionKey(highlightedModelKeyRef.current);
      if (legacyInstanceId) {
        toggleLegacySection(legacyInstanceId);
        return;
      }
      if (subProviderSectionByKey.has(highlightedModelKeyRef.current)) {
        toggleSubProviderSection(highlightedModelKeyRef.current);
        return;
      }
      const model = parseModelPickerModelKey(highlightedModelKeyRef.current);
      if (model) {
        handleModelSelect(model.slug, model.instanceId, isAdditiveModelSelectEvent(e));
      }
      return;
    }
    e.stopPropagation();
  };

  const searchInputProps: ComponentProps<typeof ComboboxSearchInput> = {
    ref: searchInputRef,
    placeholder: t("Search models..."),
    value: searchQuery,
    onChange: onSearchChange,
    onKeyDown: onSearchKeyDown,
    onMouseDown: (e) => e.stopPropagation(),
    onTouchStart: (e) => e.stopPropagation(),
  };
  const sidebar = showSidebar && (
    <ModelPickerSidebar
      orientation={docked ? "horizontal" : "vertical"}
      selectedInstanceId={selectedInstanceId}
      onSelectInstance={handleSelectInstance}
      onFocusSearch={focusSearchInput}
      onFocusList={focusSearchInput}
      instanceEntries={sidebarInstanceEntries}
      showFavorites
      {...(props.onAddProvider ? { onAddProvider: props.onAddProvider } : {})}
      {...(selectableUnavailableInstanceIds ? { selectableUnavailableInstanceIds } : {})}
      {...(lockedDisabledInstanceIds
        ? {
            disabledInstanceIds: lockedDisabledInstanceIds,
            getDisabledInstanceTooltip: (entry: ProviderInstanceEntry) =>
              gt`${{ provider: entry.displayName }} is unavailable in this thread. Start a new thread to switch providers.`,
          }
        : {})}
    />
  );

  return (
    // One provider, so moving between provider icons does not repeat the hover delay.
    <TooltipProvider>
      <WindowKeyDownListener onKeyDown={onWindowKeyDown} />
      <div
        ref={pickerContentRef}
        className={cn(
          "relative flex overflow-hidden",
          docked ? "w-full min-w-0 min-h-0 flex-col" : "w-screen max-w-90 flex-row max-h-86.5",
        )}
        // Docked, the popup sets the height; a minimum here would overflow short windows.
        style={
          docked
            ? undefined
            : isSearching
              ? { height: searchHeight }
              : {
                  minHeight: `min(calc(var(--spacing) * ${tallestTabUnits + LIST_CHROME_UNITS} + 1px), calc(var(--spacing) * 86.5))`,
                }
        }
        data-model-picker-content="true"
      >
        {!docked && sidebar}

        <Combobox<string, boolean>
          inline
          items={allItemKeys}
          filteredItems={filteredItemKeys}
          filter={null}
          autoHighlight
          open
          virtualized
          multiple={onToggleModel !== undefined}
          value={onToggleModel ? [...selectedModelKeySet] : activeModelKey}
          onItemHighlighted={(modelKey, eventDetails) => {
            highlightedModelKeyRef.current = typeof modelKey === "string" ? modelKey : null;
            if (eventDetails.reason === "keyboard" && eventDetails.index >= 0) {
              void modelListRef.current?.scrollIndexIntoView?.({
                index: eventDetails.index,
                animated: false,
              });
            }
          }}
          onValueChange={(value, details) => {
            const modelKey = Array.isArray(value)
              ? (value.find((key) => !selectedModelKeySet.has(key)) ??
                [...selectedModelKeySet].find((key) => !value.includes(key)))
              : value;
            if (typeof modelKey !== "string") {
              return;
            }
            const legacyInstanceId = parseModelPickerLegacySectionKey(modelKey);
            if (legacyInstanceId) {
              toggleLegacySection(legacyInstanceId);
              return;
            }
            if (subProviderSectionByKey.has(modelKey)) {
              toggleSubProviderSection(modelKey);
              return;
            }
            const model = parseModelPickerModelKey(modelKey);
            if (model) {
              handleModelSelect(
                model.slug,
                model.instanceId,
                isAdditiveModelSelectEvent(details.event),
              );
            }
          }}
        >
          {docked && (
            <div
              className="flex h-11 shrink-0 items-center gap-1 border-b border-border/60 px-2 py-1.5"
              data-model-picker-tabs="true"
            >
              {sidebar}
              {!searchOpen && showSidebar ? (
                <div className="mx-0.5 h-4 w-px shrink-0 bg-border/60" aria-hidden="true" />
              ) : null}
              {/* One input for both states, so opening or collapsing the search keeps its focus. */}
              <div
                className={cn(
                  searchOpen
                    ? "min-w-0 flex-1 cursor-text rounded-md focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring"
                    : "flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring",
                )}
                onPointerDown={() => {
                  if (!searchOpen) setSearchOpen(true);
                }}
              >
                <ComboboxSearchInput
                  {...searchInputProps}
                  variant="toolbar"
                  collapsed={!searchOpen}
                />
              </div>
              {searchOpen ? (
                <Button
                  size="icon-sm"
                  variant="ghost-muted"
                  aria-label={t("Close search")}
                  onClick={closeSearch}
                >
                  <XIcon />
                </Button>
              ) : null}
            </div>
          )}
          <div
            className={cn(
              "flex min-h-0 flex-1 flex-col overflow-hidden",
              !docked && "bg-muted/40",
              showSidebar && !docked && "border-l border-border/70",
            )}
          >
            {docked ? null : <ComboboxSearchInput {...searchInputProps} />}

            <ModelPickerList
              listRef={modelListRef}
              itemKeys={filteredItemKeys}
              extraData={modelListExtraData}
              height={
                docked
                  ? dockedListHeight(
                      filteredItemKeys.length,
                      subProviderSections?.sections.length ?? 0,
                    )
                  : undefined
              }
              estimatedItemSize={
                docked ? DOCKED_MODEL_LIST_ESTIMATED_ITEM_SIZE : MODEL_LIST_ESTIMATED_ITEM_SIZE
              }
              renderItem={({ item: modelKey, index }) => {
                if (legacySection?.key === modelKey) {
                  return (
                    <ComboboxItem
                      hideIndicator
                      index={index}
                      value={modelKey}
                      aria-expanded={legacySection.isExpanded}
                      size={docked ? "roomy" : "default"}
                      className="group w-full cursor-pointer"
                    >
                      <span className="text-sm leading-snug text-muted-foreground group-hover:text-foreground group-data-highlighted:text-foreground">
                        {t(legacySection.isExpanded ? "Show less" : "Show more")}
                      </span>
                    </ComboboxItem>
                  );
                }
                const subProviderSection = subProviderSectionByKey.get(modelKey);
                if (subProviderSection) {
                  const unavailable = subProviderSection.unavailableReason !== undefined;
                  return (
                    <ComboboxItem
                      hideIndicator
                      index={index}
                      value={modelKey}
                      disabled={unavailable}
                      aria-expanded={unavailable ? undefined : subProviderSection.isExpanded}
                      size={docked ? "roomy" : "default"}
                      className="group w-full cursor-pointer"
                    >
                      <div className="min-w-0 flex-1 text-left">
                        <div className="flex min-w-0 items-center gap-2">
                          <div className="min-w-0 truncate text-sm font-normal leading-snug">
                            {subProviderSection.name}
                          </div>
                          {unavailable ? (
                            <Badge variant="outline" size="sm">
                              {gt({ context: "backend cannot be used right now" })`Unavailable`}
                            </Badge>
                          ) : null}
                        </div>
                        <div className="mt-1 text-xs font-normal leading-snug text-muted-foreground">
                          {subProviderSection.unavailableReason ??
                            gt`${plural(
                              { count: subProviderSection.models.length },
                              {
                                one: part`${{ count: subProviderSection.models.length }} model`,
                                other: part`${{ count: subProviderSection.models.length }} models`,
                              },
                            )}`}
                        </div>
                      </div>
                      {unavailable ? null : (
                        <ChevronRightIcon
                          className={cn(
                            "size-4 shrink-0 transition-transform",
                            subProviderSection.isExpanded && "rotate-90",
                          )}
                        />
                      )}
                    </ComboboxItem>
                  );
                }
                const model = filteredModelByKey.get(modelKey);
                if (!model) {
                  return null;
                }
                const disabledReason =
                  getModelDisabledReason?.(model.instanceId, model.slug) ?? null;
                return (
                  <ModelListRow
                    key={modelKey}
                    index={index}
                    slug={model.slug}
                    name={model.name}
                    subProvider={model.subProvider}
                    instanceId={model.instanceId}
                    driverKind={model.driverKind}
                    providerDisplayName={model.instanceDisplayName}
                    providerAccentColor={model.instanceAccentColor}
                    acpRegistryAgentId={model.acpRegistryAgentId}
                    acpRegistryIconUrl={model.acpRegistryIconUrl}
                    isFavorite={favoritesSet.has(providerModelKey(model.instanceId, model.slug))}
                    isSelected={
                      selectedModelKeys !== undefined
                        ? selectedModelKeySet.has(modelKey)
                        : modelKey === activeModelKey
                    }
                    favoriteStarOnHover={selectedInstanceId === "favorites" && !isSearching}
                    showInstanceBadge={badgedInstanceIds.has(model.instanceId)}
                    showNewBadge={model.badge === "new"}
                    stacked={docked}
                    unavailable={model.isUnavailable === true}
                    jumpLabel={modelJumpLabelByKey.get(modelKey) ?? null}
                    disabledReason={disabledReason}
                    onToggleFavorite={toggleFavorite}
                  />
                );
              }}
            />
            <ModelPickerProviderNotices
              setupEntries={providerSetupEntries}
              updateRequiredNotices={updateRequiredNotices}
              emptyLabel={
                selectedInstanceId === "favorites" && !isSearching
                  ? gt`No favorites yet`
                  : workspaceModelsScanning
                    ? gt`Searching project models...`
                    : gt`No models found`
              }
              onRequestClose={onRequestClose}
              onOpenProviderSetup={onOpenProviderSetup}
            />
            {props.listFooter}
          </div>
        </Combobox>
      </div>
    </TooltipProvider>
  );
});
