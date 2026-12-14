import {
  usageDateRange,
  usagePresetWindow,
  usageShownWindow,
  type UsagePeriodSelection,
} from "@t3tools/shared/usagePeriods";
import { UsageModelShareBar, type ModelShareRow } from "./UsageModelShareBar";
import { UsagePeriodControls } from "./UsagePeriodControls";
import { usageHistoryStart } from "../../state/UsageArchiveCoordinator";
import { ChatGptUsageButton } from "../settings/ChatGptUsageButton";
import { usesChatGptSharing } from "@t3tools/shared/usageLimits";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { useAtomValue } from "@effect/atom-react";
import type { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { Atom } from "effect/reactivity";
import {
  USAGE_CONTRACT_VERSION,
  type EnvironmentId,
  type UsageProviderKind,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import { CircleAlertIcon, ChevronDownIcon, InfoIcon, SlidersHorizontalIcon } from "lucide-react";
import { T, useGT, useLocale, useMessages, Var, plural, part } from "gt-react";
import { Fragment, useEffect, useEffectEvent, useRef, useState } from "react";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import { environmentIdsKey, refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import {
  updatingProvidersLabel,
  usageEnvironmentProgress,
  usageLoadingState,
} from "@t3tools/client-runtime/state/usage-progress";

import {
  isCompatibleUsageContractVersion,
  isModelCostUnknown,
  sumModelTotals,
  usageModelFamilies,
  usageModelShares,
  type DailyTotals,
  type HourlyTotals,
  type MergedUsage,
  type ModelTotals,
} from "@t3tools/shared/usageMerge";

import { cn } from "../../lib/utils";
import {
  handleHighlightedPinKeyDown,
  isPinnedSectionBoundary,
  useSetEnvironmentPinned,
} from "../../hooks/useEnvironmentPin";
import { useOrderWhileOpen } from "../../hooks/useOrderWhileOpen";
import { usePrimarySettings } from "../../hooks/useSettings";
import { resolveHour12 } from "../../timestampFormat";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "../../state/presentation";
import { primaryServerKeybindingsAtom, serverEnvironment } from "../../state/server";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { isModelPickerOpen } from "../../modelPickerVisibility";
import { shortcutLabelForCommand } from "../../keybindings";
import { useUsage, type EnvironmentUsageStatus } from "../../state/usage";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  enumerateDays,
  enumerateHourStarts,
  formatCount,
  formatDateTimeShort,
  formatDayShort,
  formatPercent,
  formatTokens,
  formatUsd,
} from "@t3tools/shared/usageFormat";
import { formatUsageContractMismatch, usageSourceMessages } from "@t3tools/shared/usageFormatCopy";
import { Button, InlineButton } from "../ui/button";
import { ProjectPinButton } from "../ProjectPinButton";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { ScrollArea } from "../ui/scroll-area";
import { AppRouteModal, AppRouteModalClose } from "../AppRouteModal";
import { Skeleton } from "../ui/skeleton";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { UsageAccessQuestion, type UsageAccessPrompt } from "./UsageAccessDialog";
import { UsageLimitsSection } from "./UsageLimitsPooled";
import { UsagePriceOverrides } from "./UsagePriceOverrides";
import { UsageProviderChart } from "./UsageProviderChart";
import { SpeedPremium, UsageModelDialog } from "./UsageModelDialog";
import { UsageShareDonut } from "./UsageShareDonut";
import {
  breakdownHourLabel,
  costTypeSegments,
  modelShare,
  modelShareColor,
  sortModelsByTokens,
  speedCostSegments,
  tokenTypeSegments,
} from "./usageBreakdown";
import {
  METRIC_OPTIONS,
  WINDOW_OPTIONS,
  resolveUsageShortcut,
  type UsageMetric,
} from "./usageShortcuts";
import {
  PROVIDER_ORDER,
  PROVIDER_PRESENTATION,
  providersWithUsage,
  rankProvidersByMetric,
} from "./usageProviders";
import {
  readUsagePagePreferences,
  saveUsagePagePreferences,
  type UsageLimitsView,
  type UsagePagePreferences,
} from "./usagePagePreferences";

const providerLabel = (provider: UsageProviderKind) => PROVIDER_PRESENTATION[provider].label;

function usageLoading(
  showingKept: boolean,
  selectedEnvironments: Parameters<typeof usageLoadingState>[0],
  refreshingUsage: boolean,
  hiddenProviders: ReadonlySet<UsageProviderKind>,
) {
  if (showingKept) {
    return { partial: true, everyProvider: true, providers: new Set<UsageProviderKind>() };
  }
  const state = usageLoadingState(selectedEnvironments, refreshingUsage);
  const providers = new Set([...state.providers].filter((p) => !hiddenProviders.has(p)));
  return {
    partial: state.everyProvider || providers.size > 0,
    everyProvider: state.everyProvider,
    providers,
  };
}

/** Keep dialog selection outside UsagePage so opening/closing rerenders only its host. */
const selectedUsageModelKeyAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("usage:selected-model-key"),
);

function selectUsageModel(key: string | null): void {
  appAtomRegistry.set(selectedUsageModelKeyAtom, key);
}

function UsageModelDialogHost({
  models,
  onSetPrice,
  ...dialogProps
}: Omit<Parameters<typeof UsageModelDialog>[0], "model" | "onSetPrice" | "onClose"> & {
  readonly models: MergedUsage["models"];
  readonly onSetPrice: (model: string) => void;
}) {
  const selectedKey = useAtomValue(selectedUsageModelKeyAtom);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the shared selected-model atom on unmount
  useEffect(() => () => selectUsageModel(null), []);
  const model =
    selectedKey === null
      ? undefined
      : models.find((candidate) => `${candidate.provider}:${candidate.model}` === selectedKey);
  if (model === undefined) return null;
  return (
    <UsageModelDialog
      {...dialogProps}
      model={model}
      onSetPrice={() => {
        selectUsageModel(null);
        onSetPrice(model.model);
      }}
      onClose={() => selectUsageModel(null)}
    />
  );
}

export function UsagePage() {
  const [preferences, setPreferences] = useState(readUsagePagePreferences);
  const [windowSelection, setWindowSelection] = useState<{
    period: UsagePeriodSelection;
    window: UsageSummaryInput;
  }>(() => {
    const range = usageDateRange(preferences.dateRange?.sinceDay, preferences.dateRange?.untilDay);
    if (preferences.period === "custom" && range) return { period: "custom", window: range };
    const period =
      preferences.period === "year" || preferences.period === "all"
        ? preferences.period
        : preferences.windowDays;
    return { period, window: usagePresetWindow(period) };
  });
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const hour12 = usePrimarySettings((settings) => resolveHour12(settings.timestampFormat));
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const shortcutTitle = (
    option: (typeof METRIC_OPTIONS)[number] | (typeof WINDOW_OPTIONS)[number],
  ) => {
    const shortcut = shortcutLabelForCommand(keybindings, option.command, {
      context: { usagePageOpen: true },
    });
    return shortcut ? gt`${{ label: m(option.label) }} (${{ shortcut }})` : m(option.label);
  };
  const metric = preferences.metric === "limits" ? "cost" : preferences.metric;
  const section =
    preferences.section ?? (preferences.metric === "limits" ? "limits" : "calculation");
  const showingLimits = section === "limits";
  const limitsView = preferences.limitsView ?? "bars";
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [limitsNow, setLimitsNow] = useState(() => Date.now());
  const refreshingRef = useRef(false);
  const modalActionsRef = useRef<DialogPrimitive.Root.Actions | null>(null);
  const [priceDialog, setPriceDialog] = useState<{ readonly model?: string } | null>(null);
  const [selectedEnvironmentIds, setSelectedEnvironmentIds] =
    useState<ReadonlySet<EnvironmentId> | null>(null);
  const hiddenProviders = new Set(preferences.hiddenProviders);
  const range = windowSelection.window;
  // Long and custom ranges read the saved archive, which keeps usage after transcripts are gone.
  const archived = !showingLimits && typeof windowSelection.period !== "number";
  const window = archived ? { ...range, savedHistory: true } : range;
  const firstDay = useAtomValue(usageHistoryStart(archived, selectedEnvironmentIds));
  const {
    merged: answeredUsage,
    environments,
    selectedEnvironments,
    shown,
    isPartial,
    refresh,
  } = useUsage(window, selectedEnvironmentIds, hiddenProviders);
  const merged = shown?.merged ?? answeredUsage;
  const trimWindow = <W extends UsageSummaryInput>(next: W) =>
    usageShownWindow(next, firstDay, merged.daily[0]?.day);
  const shownWindow = trimWindow(shown?.window ?? window);
  const shownHourly = shownWindow.resolution === "hour";
  const refreshingUsage = isRefreshing && !showingLimits;
  const showingKept = shown !== null && shown.window !== window;
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const presentationsWithProviders = useAtomValue(
    environmentPresentations.presentationsWithProvidersAtom,
  );
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });

  const accessPrompts: UsageAccessPrompt[] = selectedEnvironments.flatMap((environment) =>
    environment.accessRequests.map((request) => ({
      environmentId: environment.environmentId,
      environmentLabel: environment.label,
      instanceId: request.instanceId,
      driver: request.driver,
    })),
  );

  const canReadDiagnostics = selectedEnvironments.some(
    (environment) => environment.canReadDiagnostics,
  );

  const updatePreferences = (patch: Partial<UsagePagePreferences>) => {
    const nextPreferences = { ...preferences, ...patch };
    setPreferences(nextPreferences);
    saveUsagePagePreferences(nextPreferences);
  };
  const selectPreset = (period: Exclude<UsagePeriodSelection, "custom">) => {
    updatePreferences(
      typeof period === "number"
        ? { windowDays: period, period: undefined, dateRange: undefined }
        : { period, dateRange: undefined },
    );
    setWindowSelection({ period, window: usagePresetWindow(period) });
  };
  const selectRange = (nextWindow: UsageSummaryInput) => {
    const { sinceDay, untilDay } = nextWindow;
    updatePreferences({ period: "custom", dateRange: { sinceDay, untilDay } });
    setWindowSelection({ period: "custom", window: nextWindow });
  };
  const selectSection = (next: "calculation" | "limits") => {
    if (next === "limits") setLimitsNow(Date.now());
    updatePreferences({ section: next });
  };
  const selectMetric = (next: UsageMetric) => {
    if (next === "limits") {
      selectSection("limits");
      return;
    }
    updatePreferences({ metric: next, section: "calculation" });
  };
  const refreshLimits = (automatic = false) =>
    // Settled so the timestamp still advances when a refresh throws.
    settlePromise(() =>
      Promise.all(
        Array.from(presentations, ([environmentId, presentation]) => {
          if (selectedEnvironmentIds !== null && !selectedEnvironmentIds.has(environmentId)) return;
          if (presentation.connection.phase === "connected" && presentation.serverConfig !== null) {
            return refreshUsageLimits(
              environmentId,
              () =>
                refreshProviders({
                  environmentId,
                  input: { limitsOnly: true, fresh: !automatic },
                }),
              automatic,
            );
          }
        }),
      ),
    ).then((result) => {
      setLimitsNow(Date.now());
      if (!AsyncResult.isSuccess(result)) throw Cause.squash(result.cause);
    });
  const onUsageKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.repeat ||
      event.isComposing ||
      isCommandPaletteOpen() ||
      isModelPickerOpen()
    )
      return;

    const command = resolveUsageShortcut(event, keybindings);
    if (command === "usage.open") {
      event.preventDefault();
      event.stopPropagation();
      modalActionsRef.current?.close();
      return;
    }
    if (!command) return;
    const metricOption = METRIC_OPTIONS.find((option) => option.command === command);
    const periodOption = WINDOW_OPTIONS.find((option) => option.command === command);
    if (!metricOption && (!periodOption || showingLimits)) return;

    event.preventDefault();
    event.stopPropagation();
    if (metricOption) selectMetric(metricOption.value);
    if (periodOption && !showingLimits) selectPreset(periodOption.days);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window capture keydown listener for usage metric, period, and close shortcuts
  useEffect(() => {
    globalThis.window.addEventListener("keydown", onUsageKeyDown, true);
    return () => globalThis.window.removeEventListener("keydown", onUsageKeyDown, true);
  }, []);

  const refreshWindow = () => {
    if (refreshingRef.current) return;

    if (showingLimits) {
      refreshingRef.current = true;
      setIsRefreshing(true);
      void refreshLimits().finally(() => {
        refreshingRef.current = false;
        setIsRefreshing(false);
      });
      return;
    }
    const period = windowSelection.period;
    const nextWindow = period === "custom" ? range : usagePresetWindow(period);
    if (
      nextWindow.sinceDay !== range.sinceDay ||
      nextWindow.untilDay !== range.untilDay ||
      nextWindow.sinceTime !== range.sinceTime ||
      nextWindow.untilTime !== range.untilTime
    ) {
      setWindowSelection({ period, window: nextWindow });
    }
    refreshingRef.current = true;
    setIsRefreshing(true);
    void refresh(archived ? { ...nextWindow, savedHistory: true } : nextWindow).finally(() => {
      refreshingRef.current = false;
      setIsRefreshing(false);
    });
  };
  const connectedLimitsEnvironments = environmentIdsKey(
    [...presentations]
      .filter(
        ([environmentId, presentation]) =>
          presentation.connection.phase === "connected" &&
          presentation.serverConfig !== null &&
          (selectedEnvironmentIds === null || selectedEnvironmentIds.has(environmentId)),
      )
      .map(([environmentId]) => environmentId),
  );
  const autoRefreshLimits = useEffectEvent(() => {
    void refreshLimits(true);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes provider limits from the server when the connected environment set changes
  useEffect(() => {
    if (showingLimits && connectedLimitsEnvironments) autoRefreshLimits();
  }, [showingLimits, connectedLimitsEnvironments]);

  const days = enumerateDays(shownWindow.sinceDay, shownWindow.untilDay);
  const hours =
    shownWindow.sinceTime === undefined || shownWindow.untilTime === undefined
      ? []
      : enumerateHourStarts(shownWindow.sinceTime, shownWindow.untilTime);
  const showChatGptSharing =
    !hiddenProviders.has("codex") &&
    [...presentationsWithProviders].some(
      ([id, presentation]) =>
        (selectedEnvironmentIds === null || selectedEnvironmentIds.has(id)) &&
        (presentation.serverConfig?.providers ?? []).some(usesChatGptSharing),
    );

  const windowLabel =
    shownHourly && shownWindow.sinceTime !== undefined && shownWindow.untilTime !== undefined
      ? gt`${{ start: formatDateTimeShort(shownWindow.sinceTime, shownWindow.timeZone, hour12, locale) }} to ${{ end: formatDateTimeShort(shownWindow.untilTime, shownWindow.timeZone, hour12, locale) }}`
      : gt`${{ start: formatDayShort(shownWindow.sinceDay, locale) }} to ${{ end: formatDayShort(shownWindow.untilDay, locale) }}`;
  const overview = {
    merged,
    shownWindow,
    hour12,
    days,
    hours,
    showingKept,
    selectedEnvironments,
    hiddenProviders,
    refreshingUsage,
    showChatGptSharing,
  };
  const topbarContent = (
    <div className="grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 py-2 @4xl/usage-header:flex">
      <WorkspaceBreadcrumb ariaLabel={gt`Usage breadcrumb`} className="min-w-0">
        <WorkspaceBreadcrumbItem>
          <h1>
            <T>Usage</T>
          </h1>
        </WorkspaceBreadcrumbItem>
        <WorkspaceBreadcrumbSeparator />
        <WorkspaceBreadcrumbItem className="min-w-10 shrink">
          <UsageEnvironmentFilter
            environments={environments}
            selectedEnvironments={selectedEnvironments}
            selectedEnvironmentIds={selectedEnvironmentIds}
            onSelectionChange={setSelectedEnvironmentIds}
            showUsageStatus={!showingLimits}
            refreshing={refreshingUsage}
            isPartial={isPartial}
            duplicateSources={merged.duplicateSources}
            contractMismatches={merged.contractMismatches}
            onOpenModelPrices={() => setPriceDialog({})}
          />
        </WorkspaceBreadcrumbItem>
        <WorkspaceBreadcrumbSeparator />
        <WorkspaceBreadcrumbItem current={!showingLimits} className="min-w-10">
          <UsageProviderFilter
            hiddenProviders={hiddenProviders}
            onChange={(next) => updatePreferences({ hiddenProviders: next })}
          />
        </WorkspaceBreadcrumbItem>
        {showingLimits ? (
          <>
            <WorkspaceBreadcrumbSeparator />
            <WorkspaceBreadcrumbItem current className="min-w-10">
              <UsageLimitsViewMenu
                view={limitsView}
                onChange={(next) => updatePreferences({ limitsView: next })}
              />
            </WorkspaceBreadcrumbItem>
          </>
        ) : null}
      </WorkspaceBreadcrumb>
      <Button
        className="ms-auto"
        onClick={refreshWindow}
        aria-label={showingLimits ? gt`Refresh limits` : gt`Refresh usage`}
        aria-busy={isRefreshing}
        disabled={isRefreshing || (!showingLimits && !canReadDiagnostics)}
        size="icon-sm"
        variant="ghost"
      >
        <RefreshIcon size="sm" refreshing={isRefreshing} />
      </Button>
    </div>
  );

  return (
    <AppRouteModal label={gt`Usage`} actionsRef={modalActionsRef}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="@container/usage-header flex min-h-12 shrink-0 items-center gap-1 border-b ps-5 pe-2">
          {topbarContent}
          <AppRouteModalClose />
        </header>

        <ScrollArea className="min-h-0 flex-1" observeContent>
          <WorkspacePageContainer width="wide">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <ToggleGroup
                aria-label={gt`Usage sections`}
                value={[section]}
                onValueChange={([value]) => {
                  if (value === "calculation" || value === "limits") selectSection(value);
                }}
              >
                <Toggle value="calculation">{gt`Usage calculation`}</Toggle>
                <Toggle value="limits" title={shortcutTitle(METRIC_OPTIONS[2])}>
                  {m(METRIC_OPTIONS[2].label)}
                </Toggle>
              </ToggleGroup>
              {!showingLimits && (
                <ToggleGroup
                  aria-label={gt`Usage metric`}
                  value={[metric]}
                  onValueChange={([value]) => {
                    if (value === "cost" || value === "tokens") selectMetric(value);
                  }}
                >
                  {METRIC_OPTIONS.filter((option) => option.value !== "limits").map((option) => (
                    <Toggle key={option.value} value={option.value} title={shortcutTitle(option)}>
                      {m(option.label)}
                    </Toggle>
                  ))}
                </ToggleGroup>
              )}
            </div>
            {!showingLimits && (
              <UsagePeriodControls
                period={windowSelection.period}
                window={trimWindow(range)}
                windowLabel={windowLabel}
                firstDay={firstDay}
                shortcutTitle={shortcutTitle}
                selectPreset={selectPreset}
                selectRange={selectRange}
              />
            )}
            {selectedEnvironments.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {environments.length === 0
                  ? showingLimits
                    ? gt`Connect an environment to see limits.`
                    : gt`Connect an environment to see usage.`
                  : showingLimits
                    ? gt`Select an environment to see limits.`
                    : gt`Select an environment to see usage.`}
              </p>
            ) : showingLimits ? (
              <UsageLimitsSection
                selectedEnvironmentIds={selectedEnvironmentIds}
                hiddenProviders={hiddenProviders}
                now={limitsNow}
                view={limitsView}
                accessPrompts={accessPrompts}
              />
            ) : accessPrompts.length > 0 ? (
              <UsageAccessQuestion prompts={accessPrompts} />
            ) : shown === null ? (
              <UsageSkeleton />
            ) : !canReadDiagnostics ? (
              <div className="space-y-2 py-12 text-center text-sm text-muted-foreground">
                {selectedEnvironments.map((environment) => (
                  <p key={environment.environmentId}>
                    {selectedEnvironments.length > 1
                      ? gt`${{ environment: environment.label }}: ${{ error: environment.error }}`
                      : environment.error}
                  </p>
                ))}
              </div>
            ) : (
              <UsageOverview {...overview} metric={metric} onSelectModel={selectUsageModel} />
            )}
          </WorkspacePageContainer>
        </ScrollArea>
      </div>
      {showingLimits ? null : (
        <UsageModelDialogHost
          models={merged.models}
          environments={shown?.environments ?? selectedEnvironments}
          metric={metric}
          chartWindow={{
            days,
            hours,
            resolution: shownHourly ? "hour" : "day",
            timeZone: shownWindow.timeZone,
            referenceTime: shownWindow.untilTime,
            hour12,
          }}
          onSetPrice={(model) => setPriceDialog({ model })}
        />
      )}
      {priceDialog ? (
        <UsagePriceOverrides
          usage={environments}
          initialSelectedEnvironmentIds={selectedEnvironmentIds}
          initialModel={priceDialog.model}
          onOpenChange={(open) => {
            if (!open) setPriceDialog(null);
          }}
        />
      ) : null}
    </AppRouteModal>
  );
}

function UsageOverview({
  merged,
  shownWindow,
  hour12,
  days,
  hours,
  showingKept,
  metric,
  selectedEnvironments,
  hiddenProviders,
  refreshingUsage,
  showChatGptSharing,
  onSelectModel,
}: {
  readonly merged: MergedUsage;
  readonly shownWindow: UsageSummaryInput;
  readonly hour12: boolean;
  readonly days: readonly string[];
  readonly hours: readonly string[];
  readonly showingKept: boolean;
  readonly metric: "tokens" | "cost";
  readonly selectedEnvironments: readonly EnvironmentUsageStatus[];
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly refreshingUsage: boolean;
  readonly showChatGptSharing: boolean;
  readonly onSelectModel: (key: string) => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const [breakdown, setBreakdown] = useState<"model" | "provider" | "time">("model");
  const shownHourly = shownWindow.resolution === "hour";
  const loading = usageLoading(showingKept, selectedEnvironments, refreshingUsage, hiddenProviders);
  // Copy the primitive; JSX reads of loading.partial would merge all derivations into one compiler cache
  // scope.
  const loadingPartial = loading.partial === true;
  const unpricedShare = formatPercent(merged.costQuality.unpricedShare, undefined, locale);
  const loadingProviders = new Set(
    PROVIDER_ORDER.filter((provider) => loading.everyProvider || loading.providers.has(provider)),
  );
  const providersWithData = new Set(providersWithUsage(merged.providers));
  // Only loading.providers excludes hidden providers without data. Filter a fresh array so the compiler can
  // cache independently.
  const activeProviders = [...PROVIDER_ORDER].filter(
    (provider) => providersWithData.has(provider) || loading.providers.has(provider),
  );
  const chartLoadingProviders = new Set(
    activeProviders.filter((provider) => loadingProviders.has(provider)),
  );
  const sourceMessages = usageSourceMessages(
    selectedEnvironments.flatMap(
      (environment) =>
        environment.summary?.sources.filter(
          (source) => !hiddenProviders.has(source.fingerprint.provider),
        ) ?? [],
    ),
    m,
  );
  const usagePeriods: readonly (DailyTotals | HourlyTotals)[] = shownHourly
    ? merged.hourly
    : merged.daily;
  const periodKey = (period: DailyTotals | HourlyTotals) =>
    "hourStart" in period ? period.hourStart : period.day;
  const breakdownPeriods = usagePeriods.toReversed();
  const rankedProviders = rankProvidersByMetric(activeProviders, merged.providers, metric);

  return (
    <div aria-busy={loadingPartial} className="flex flex-col gap-6">
      {sourceMessages.map((message) => (
        <p key={message} className="mb-4 text-sm text-muted-foreground">
          {message}
        </p>
      ))}
      <section className="grid gap-6 lg:grid-cols-[minmax(0,18rem)_minmax(0,1fr)]">
        <div className="flex min-w-0 flex-col gap-5">
          <div className="flex flex-col gap-1">
            <p
              className={cn(
                "text-4xl font-semibold text-foreground tabular-nums",
                figureClass(loadingPartial),
              )}
            >
              {metric === "cost"
                ? formatUsd(merged.costUsd, locale)
                : formatTokens(merged.totalTokens, locale)}
            </p>
            <p className="inline-flex items-center gap-1 text-xs text-muted-foreground">
              <span>
                <span className={figureClass(loadingPartial)}>
                  {gt`${plural(
                    { count: merged.sessions },
                    {
                      one: part`${{ formatted: formatCount(merged.sessions, locale) }} session`,
                      other: part`${{ formatted: formatCount(merged.sessions, locale) }} sessions`,
                    },
                  )}`}
                </span>
                {metric === "cost" && ` · ${gt`API estimate`}`}
              </span>
              {metric === "cost" && merged.costQuality.unpricedShare > 0 && (
                <Popover>
                  <PopoverTrigger
                    openOnHover
                    render={<InlineButton tone="muted" />}
                    aria-label={gt`Unpriced usage details`}
                  >
                    <InfoIcon className="size-3" aria-hidden />
                  </PopoverTrigger>
                  <PopoverPopup side="top" tooltipStyle>
                    <T>
                      API estimate excludes <Var>{unpricedShare}</Var> unpriced records.
                    </T>
                  </PopoverPopup>
                </Popover>
              )}
            </p>
          </div>

          {showChatGptSharing ? (
            <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>
                <T>ChatGPT shared usage</T>
              </span>
              <ChatGptUsageButton size="xs" />
            </div>
          ) : null}

          {rankedProviders.map((provider) => {
            const totals = merged.providers.find((entry) => entry.provider === provider);
            const share = metric === "cost" ? (totals?.costShare ?? 0) : (totals?.tokenShare ?? 0);
            const providerSessions = totals?.sessions ?? 0;
            const formatted = formatCount(providerSessions, locale);
            const sessionLabel = gt`${plural(
              { count: providerSessions },
              { one: part`${{ formatted }} session`, other: part`${{ formatted }} sessions` },
            )}`;
            const providerLoading = loadingProviders.has(provider);
            const awaitingData = providerLoading && !providersWithData.has(provider);
            return (
              <div key={provider} className="flex flex-col gap-1">
                <dl className="flex items-baseline justify-between gap-4">
                  <dt className="flex min-w-0 items-center gap-2 text-sm text-foreground">
                    <span
                      aria-hidden
                      className="size-2 shrink-0 rounded-full"
                      style={{
                        backgroundColor: PROVIDER_PRESENTATION[provider].color,
                      }}
                    />
                    <ProviderMark provider={provider} className="size-4" />
                    <span className="flex min-w-0 items-baseline gap-1.5">
                      <span className="truncate">{PROVIDER_PRESENTATION[provider].label}</span>
                      <span
                        className={cn(
                          "shrink-0 whitespace-nowrap text-2xs text-muted-foreground tabular-nums",
                          figureClass(providerLoading),
                          awaitingData && "invisible",
                        )}
                      >
                        {sessionLabel}
                      </span>
                    </span>
                  </dt>
                  <dd
                    className={cn(
                      "shrink-0 text-sm font-medium text-foreground tabular-nums",
                      figureClass(providerLoading),
                    )}
                  >
                    {awaitingData
                      ? "-"
                      : metric === "cost"
                        ? formatUsd(totals?.costUsd ?? 0, locale)
                        : formatTokens(totals?.totalTokens ?? 0, locale)}
                  </dd>
                </dl>
                <p
                  className={cn(
                    "text-xs text-muted-foreground",
                    figureClass(providerLoading),
                    awaitingData && "invisible",
                  )}
                >
                  {metric === "cost"
                    ? gt`${{ share: formatPercent(share, undefined, locale) }} of cost · ${{ tokens: formatTokens(totals?.totalTokens ?? 0, locale) }} ${plural(
                        { n: Math.round(totals?.totalTokens ?? 0) },
                        {
                          one: "token",
                          other: "tokens",
                        },
                      )}`
                    : gt`${{ share: formatPercent(share, undefined, locale) }} of tokens · ${{ cost: formatUsd(totals?.costUsd ?? 0, locale) }}`}
                </p>
              </div>
            );
          })}
        </div>

        <div className="flex min-w-0 flex-col gap-3">
          <UsageProviderChart
            intervalTitle={
              shownHourly
                ? metric === "tokens"
                  ? gt`Hourly processed tokens`
                  : gt`Hourly cost`
                : metric === "tokens"
                  ? gt`Daily processed tokens`
                  : gt`Daily cost`
            }
            providers={activeProviders}
            loadingProviders={chartLoadingProviders}
            days={days}
            daily={merged.daily}
            hours={hours}
            hourly={merged.hourly}
            metric={metric}
            referenceTime={shownWindow.untilTime}
            resolution={shownHourly ? "hour" : "day"}
            timeZone={shownWindow.timeZone}
            hour12={hour12}
          />
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-medium text-foreground">
          <T>Totals</T>
        </h2>
        <dl className="grid grid-cols-2 gap-x-6 gap-y-4 py-1 md:grid-cols-5">
          <Metric
            loading={loadingPartial}
            label={gt`Processed tokens`}
            value={formatTokens(merged.totalTokens, locale)}
          />
          <Metric
            loading={loadingPartial}
            label={gt`Cached input`}
            value={formatTokens(merged.cachedInputTokens, locale)}
          />
          <Metric
            loading={loadingPartial}
            label={gt`Uncached input`}
            value={formatTokens(merged.uncachedInputTokens, locale)}
          />
          <Metric
            loading={loadingPartial}
            label={gt({ context: "output tokens" })`Output`}
            value={formatTokens(merged.outputTokens, locale)}
          />
          <Metric
            loading={loadingPartial}
            label={gt`Cache savings`}
            value={formatUsd(merged.costQuality.cacheSavingsUsd, locale)}
          />
        </dl>
      </section>

      {merged.totalTokens > 0 ? (
        <section
          className={cn("grid gap-x-12 gap-y-8 lg:grid-cols-2", figureClass(loadingPartial))}
        >
          {metric === "tokens" ? (
            <UsageShareDonut
              label={gt`Tokens by type`}
              segments={tokenTypeSegments(merged)}
              format={(value) => formatTokens(value, locale)}
            />
          ) : (
            <>
              <UsageShareDonut
                label={gt`Cost by type`}
                segments={costTypeSegments(merged.categoryCost)}
                format={(value: number) => formatUsd(value, locale)}
              />
              {merged.speedCost.fast + merged.speedCost.ultrafast > 0 ? (
                <UsageShareDonut
                  label={gt`Cost by speed`}
                  segments={speedCostSegments(merged.speedCost)}
                  format={(value: number) => formatUsd(value, locale)}
                  aside={<SpeedPremium premiumUsd={merged.speedCost.premium} />}
                />
              ) : null}
            </>
          )}
        </section>
      ) : null}

      <section className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-medium text-foreground">
            <T>Breakdown</T>
          </h2>
          <ToggleGroup
            aria-label={gt`Usage breakdown`}
            variant="segmented"
            value={[breakdown]}
            onValueChange={(next) => {
              const value = next[0];
              if (value === "model" || value === "provider" || value === "time") {
                setBreakdown(value);
              }
            }}
          >
            {(
              [
                { value: "model", label: gt`Model` },
                { value: "provider", label: gt`Provider` },
                { value: "time", label: shownHourly ? gt`Hour` : gt`Day` },
              ] as const
            ).map((option) => (
              <Toggle key={option.value} value={option.value}>
                {option.label}
              </Toggle>
            ))}
          </ToggleGroup>
        </div>

        {breakdown !== "time" ? (
          <UsageModelBreakdown
            models={merged.models}
            groupByProvider={breakdown === "provider"}
            metric={metric}
            loadingProviders={loadingProviders}
            onSelectModel={onSelectModel}
          />
        ) : (
          <div
            className="overflow-x-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            role="region"
            aria-label={gt`Usage breakdown by time`}
            tabIndex={0}
          >
            <table className="w-full text-sm whitespace-nowrap">
              <colgroup>
                <col className="w-2/5" />
              </colgroup>
              <thead>
                <tr className="border-b border-border text-left text-xs text-muted-foreground">
                  <th className="py-2 pl-2 font-normal">{shownHourly ? gt`Hour` : gt`Day`}</th>
                  {activeProviders.map((provider) => (
                    <th key={provider} className="py-2 pl-4 text-right font-normal">
                      {PROVIDER_PRESENTATION[provider].label}
                    </th>
                  ))}
                  <th className="py-2 pl-4 text-right font-normal">
                    <T>Total</T>
                  </th>
                  <th className="py-2 pr-2 pl-4 text-right font-normal">
                    <T>Tokens</T>
                  </th>
                </tr>
              </thead>
              <tbody>
                {breakdownPeriods.length === 0 ? (
                  <tr>
                    <td
                      colSpan={activeProviders.length + 3}
                      className="py-6 text-center text-muted-foreground"
                    >
                      <T>No activity in this window.</T>
                    </td>
                  </tr>
                ) : (
                  breakdownPeriods.map((period) => (
                    <tr
                      key={periodKey(period)}
                      className="border-b border-border/50 transition-colors hover:bg-muted/50"
                    >
                      <td className="py-2 pl-2 text-foreground">
                        {"hourStart" in period
                          ? breakdownHourLabel(
                              period.hourStart,
                              hours,
                              shownWindow.timeZone,
                              hour12,
                              locale,
                            )
                          : formatDayShort(period.day, locale)}
                      </td>
                      {activeProviders.map((provider) => (
                        <td
                          key={provider}
                          className={cn(
                            "py-2 pl-4 text-right text-muted-foreground tabular-nums",
                            figureClass(loadingProviders.has(provider)),
                          )}
                        >
                          {formatUsd(period.byProvider.get(provider)?.costUsd ?? 0, locale)}
                        </td>
                      ))}
                      <td
                        className={cn(
                          "py-2 pl-4 text-right text-foreground tabular-nums",
                          figureClass(loadingPartial),
                        )}
                      >
                        {formatUsd(period.costUsd, locale)}
                      </td>
                      <td
                        className={cn(
                          "py-2 pr-2 pl-4 text-right text-muted-foreground tabular-nums",
                          figureClass(loadingPartial),
                        )}
                      >
                        {formatTokens(period.totalTokens, locale)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

interface BreakdownRow {
  /** A provider, a family key, or the `provider:model` key that opens a model's details. */
  readonly key: string;
  readonly totals: ModelTotals;
  readonly value: number;
  readonly color: string;
  readonly modelCount: number;
  readonly children: readonly BreakdownRow[];
}

const BREAKDOWN_INDENT = ["", "pl-5.5", "pl-11"] as const;

function UsageModelBreakdown({
  models,
  groupByProvider,
  metric,
  loadingProviders,
  onSelectModel,
}: {
  readonly models: MergedUsage["models"];
  readonly groupByProvider: boolean;
  readonly metric: "tokens" | "cost";
  readonly loadingProviders: ReadonlySet<UsageProviderKind>;
  readonly onSelectModel: (key: string) => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [openRows, setOpenRows] = useState<ReadonlySet<string>>(() => new Set());
  const ordered = metric === "tokens" ? sortModelsByTokens(models) : models;
  const valueOf = (model: ModelTotals) => (metric === "tokens" ? model.totalTokens : model.costUsd);
  const families = usageModelFamilies(ordered)
    .map((family) => ({ ...family, value: valueOf(family.totals) }))
    .toSorted((left, right) => right.value - left.value);
  const groups = usageModelShares<ModelShareRow>(
    families.map(({ key, totals, value }) => ({
      key,
      provider: totals.provider,
      model: totals.model,
      value,
    })),
  );
  const colors = new Map(
    groups.flatMap((group) =>
      group.models.map((model) => [
        model.key,
        modelShareColor(PROVIDER_PRESENTATION[group.provider].color, model.shade),
      ]),
    ),
  );
  const familyRows: readonly BreakdownRow[] = families.map((family) => {
    const color = colors.get(family.key) ?? PROVIDER_PRESENTATION[family.totals.provider].color;
    return {
      key: family.key,
      totals: family.totals,
      value: family.value,
      color,
      modelCount: family.models.length,
      children:
        family.models.length > 1
          ? family.models.map((model) => ({
              key: `${model.provider}:${model.model}`,
              totals: model,
              value: valueOf(model),
              color,
              modelCount: 1,
              children: [],
            }))
          : [],
    };
  });
  const providerRank = new Map(groups.map((group, index) => [group.provider, index]));
  const rows: readonly BreakdownRow[] = groupByProvider
    ? [...new Set(familyRows.map((row) => row.totals.provider))]
        .toSorted(
          (left, right) =>
            (providerRank.get(left) ?? groups.length) - (providerRank.get(right) ?? groups.length),
        )
        .map((provider) => {
          const children = familyRows.filter((row) => row.totals.provider === provider);
          return {
            key: provider,
            totals: sumModelTotals(
              PROVIDER_PRESENTATION[provider].label,
              children.map((row) => row.totals),
            ),
            value: children.reduce((sum, row) => sum + row.value, 0),
            color: PROVIDER_PRESENTATION[provider].color,
            modelCount: children.reduce((sum, row) => sum + row.modelCount, 0),
            children,
          };
        })
    : familyRows;
  const isOpen = (row: BreakdownRow) => row.children.length > 0 && openRows.has(row.key);
  // The share bar has one segment per family, so a model row points at its family's segment.
  const lines = rows.flatMap((row, index) => [
    { row, depth: 0, rank: index + 1, barKey: row.key },
    ...(isOpen(row)
      ? row.children.flatMap((child) => {
          const barKey = groupByProvider ? child.key : row.key;
          return [
            { row: child, depth: 1, rank: null, barKey },
            ...(isOpen(child)
              ? child.children.map((leaf) => ({ row: leaf, depth: 2, rank: null, barKey }))
              : []),
          ];
        })
      : []),
  ]);
  const familyProvider = new Map(familyRows.map((row) => [row.key, row.totals.provider]));
  const peak = rows.reduce((max, row) => Math.max(max, row.value), 0);
  const money = (value: number) => formatUsd(value, locale);
  const format = metric === "cost" ? money : (value: number) => formatTokens(value, locale);
  const toggleRow = (key: string) =>
    setOpenRows((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const rowHighlighted = (key: string, depth: number) =>
    activeKey !== null &&
    (activeKey === key ||
      (groupByProvider && depth === 0 && familyProvider.get(activeKey) === key));
  return (
    <>
      <UsageModelShareBar
        groups={groups}
        groupByProvider={groupByProvider}
        format={format}
        activeKey={activeKey}
        onActiveKeyChange={setActiveKey}
      />
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border text-right text-xs text-muted-foreground">
            <th className="py-2 pr-3 pl-2 text-left font-normal">#</th>
            <th className="w-full py-2 text-left font-normal">
              <T>Model</T>
            </th>
            <th className="py-2 pl-6 font-normal">
              <T>Cost</T>
            </th>
            <th className="hidden py-2 pl-6 font-normal sm:table-cell">
              <T context="column heading, percentage share">Share</T>
            </th>
            <th className="py-2 pr-2 pl-6 font-normal">
              <T>Tokens</T>
            </th>
          </tr>
        </thead>
        <tbody>
          {lines.length === 0 ? (
            <tr>
              <td colSpan={5} className="py-6 text-center text-muted-foreground">
                <T>No activity in this window.</T>
              </td>
            </tr>
          ) : (
            lines.map(({ row, depth, rank, barKey }) => {
              const { totals: model } = row;
              const expandable = row.children.length > 0;
              const open = isOpen(row);
              const hasBar = row.value > 0 && peak > 0;
              const share = modelShare(model, metric);
              const rowFigures = figureClass(loadingProviders.has(model.provider));
              return (
                <tr
                  key={row.key}
                  className={cn(
                    "relative border-b border-border/50 text-right whitespace-nowrap text-muted-foreground tabular-nums transition-colors hover:bg-muted/50 has-focus-visible:bg-muted/50",
                    rowHighlighted(row.key, depth) && "bg-muted/50",
                  )}
                  onPointerEnter={() => setActiveKey(barKey)}
                  onPointerLeave={() => setActiveKey(null)}
                >
                  <td className="py-2.5 pr-3 pl-2 text-left text-xs">{rank}</td>
                  <td className={cn("py-2.5 text-left whitespace-normal", BREAKDOWN_INDENT[depth])}>
                    <button
                      type="button"
                      aria-expanded={expandable ? open : undefined}
                      onClick={() => (expandable ? toggleRow(row.key) : onSelectModel(row.key))}
                      className={cn(
                        "flex items-center gap-2 text-left outline-none after:absolute after:inset-0",
                        depth === 0
                          ? "text-foreground"
                          : "text-muted-foreground hover:text-foreground",
                        !hasBar && "py-1",
                      )}
                    >
                      {depth === 0 ? (
                        <ProviderMark provider={model.provider} className="size-3.5" />
                      ) : null}
                      {model.model}
                      {expandable ? (
                        <span className="flex items-center gap-0.5 text-xs text-muted-foreground">
                          {gt`${plural(
                            { count: row.modelCount },
                            {
                              one: part`${{ formatted: formatCount(row.modelCount, locale) }} model`,
                              other: part`${{ formatted: formatCount(row.modelCount, locale) }} models`,
                            },
                          )}`}
                          <ChevronDownIcon
                            aria-hidden
                            className={cn("size-3.5 transition-transform", !open && "-rotate-90")}
                          />
                        </span>
                      ) : null}
                    </button>
                    {hasBar ? (
                      <div aria-hidden className={cn("mt-1.5 h-0.5 max-w-48", rowFigures)}>
                        <div
                          className="h-full rounded-full"
                          style={{
                            width: `max(0.5rem, ${(row.value / peak) * 100}%)`,
                            backgroundColor: row.color,
                          }}
                        />
                      </div>
                    ) : null}
                  </td>
                  <td className={cn("py-2.5 pl-6 text-foreground", rowFigures)}>
                    {isModelCostUnknown(model) ? (
                      <span className="text-muted-foreground">
                        <T>Unpriced</T>
                      </span>
                    ) : (
                      money(model.costUsd)
                    )}
                  </td>
                  <td className={cn("hidden py-2.5 pl-6 sm:table-cell", rowFigures)}>
                    {share === null ? "" : formatPercent(share, undefined, locale)}
                  </td>
                  <td className={cn("py-2.5 pr-2 pl-6", rowFigures)}>
                    {formatTokens(model.totalTokens, locale)}
                  </td>
                </tr>
              );
            })
          )}
        </tbody>
      </table>
    </>
  );
}

function ProviderMark({
  provider,
  className,
}: {
  readonly provider: UsageProviderKind;
  readonly className: string;
}) {
  const presentation = PROVIDER_PRESENTATION[provider];
  return (
    <ProviderInstanceIcon
      driverKind={presentation.driverKind}
      displayName={presentation.label}
      iconClassName={className}
    />
  );
}

function figureClass(loading: boolean) {
  return cn("transition-opacity", loading && "opacity-40 delay-150");
}

function Metric({
  label,
  value,
  loading,
}: {
  readonly label: string;
  readonly value: string;
  readonly loading: boolean;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd
        className={cn("text-base font-medium text-foreground tabular-nums", figureClass(loading))}
      >
        {value}
      </dd>
    </div>
  );
}

function UsageCoverageNotice({
  environments,
  duplicateSources,
  contractMismatches,
}: {
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly duplicateSources: readonly string[];
  readonly contractMismatches: MergedUsage["contractMismatches"];
}) {
  const gt = useGT();
  const m = useMessages();
  const failed = environments.filter((environment) => environment.error !== null);
  const mismatchByEnvironment = new Map(
    contractMismatches.map((mismatch) => [mismatch.environmentId, mismatch]),
  );
  const incompatible = environments.flatMap((environment) => {
    const mismatch = mismatchByEnvironment.get(environment.environmentId);
    return mismatch === undefined ? [] : [{ environment, mismatch }];
  });
  if (failed.length === 0 && incompatible.length === 0 && duplicateSources.length === 0) {
    return null;
  }

  return (
    <div className="flex flex-col gap-1 border-t border-border px-2 py-2 text-xs text-muted-foreground">
      {failed.map((environment) => (
        <span key={environment.label}>
          {gt`${{ environment: environment.label }}: ${{ error: environment.error }}`}
        </span>
      ))}
      {incompatible.map(({ environment, mismatch }) => (
        <span key={environment.environmentId}>
          {formatUsageContractMismatch(environment.label, mismatch, m)}
        </span>
      ))}
      {duplicateSources.length > 0 ? (
        <span>
          {gt`Counted once across environments sharing a transcript directory: ${{ sources: duplicateSources.join(", ") }}`}
        </span>
      ) : null}
    </div>
  );
}

function UsageEnvironmentFilter({
  environments,
  selectedEnvironments,
  selectedEnvironmentIds,
  onSelectionChange,
  showUsageStatus,
  refreshing,
  isPartial,
  duplicateSources,
  contractMismatches,
  onOpenModelPrices,
}: {
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly onSelectionChange: (ids: ReadonlySet<EnvironmentId> | null) => void;
  readonly showUsageStatus: boolean;
  readonly refreshing: boolean;
  readonly isPartial: boolean;
  readonly duplicateSources: readonly string[];
  readonly contractMismatches: MergedUsage["contractMismatches"];
  readonly onOpenModelPrices: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [menuOpen, setMenuOpen] = useState(false);
  const setEnvironmentPinned = useSetEnvironmentPinned();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const pinShortcutLabel = shortcutLabelForCommand(keybindings, "thread.pin");
  const orderedEnvironments = useOrderWhileOpen(
    environments,
    (environment) => environment.environmentId,
    menuOpen,
  );
  const allSelected = selectedEnvironmentIds === null;
  const label = allSelected
    ? gt`All environments`
    : selectedEnvironments.length === 1
      ? selectedEnvironments[0]!.label
      : gt`${plural(
          { count: selectedEnvironments.length },
          {
            one: part`${{ count: selectedEnvironments.length }} environments`,
            other: part`${{ count: selectedEnvironments.length }} environments`,
          },
        )}`;
  const hasIssue =
    selectedEnvironments.some((environment) => environment.error !== null) ||
    contractMismatches.length > 0;

  return (
    <Menu open={menuOpen} onOpenChange={setMenuOpen}>
      <MenuTrigger render={<InlineButton />} className="group/usage-environment min-w-0 max-w-full">
        <WorkspaceBreadcrumbText>{label}</WorkspaceBreadcrumbText>
        <span className="flex size-3.5 shrink-0 items-center justify-center text-muted-foreground">
          {showUsageStatus && hasIssue ? (
            <CircleAlertIcon
              className="size-3.5 text-warning-foreground"
              aria-label={gt`Some environments could not report usage`}
            />
          ) : (
            <ChevronDownIcon
              className="size-3.5 opacity-60 transition-opacity group-hover/usage-environment:opacity-100 group-focus-visible/usage-environment:opacity-100 group-data-popup-open/usage-environment:opacity-100"
              aria-hidden
            />
          )}
        </span>
      </MenuTrigger>
      <MenuPopup
        align="start"
        onKeyDown={(event) =>
          handleHighlightedPinKeyDown(
            event,
            keybindings,
            orderedEnvironments,
            (environment) => environment.environmentId,
            (environment) => setEnvironmentPinned(environment.environmentId, !environment.pinned),
          )
        }
      >
        <MenuCheckboxItem
          checked={allSelected}
          closeOnClick={false}
          onCheckedChange={(checked) => onSelectionChange(checked ? null : new Set())}
        >
          <T>All environments</T>
        </MenuCheckboxItem>
        <MenuSeparator />
        {orderedEnvironments.map((environment, index) => {
          const checked =
            selectedEnvironmentIds === null ||
            selectedEnvironmentIds.has(environment.environmentId);
          const progress = usageEnvironmentProgress(environment, refreshing);
          const status =
            environment.error !== null
              ? gt`Unavailable`
              : environment.summary !== null &&
                  !isCompatibleUsageContractVersion(
                    environment.summary.contractVersion,
                    USAGE_CONTRACT_VERSION,
                  )
                ? gt`Update required`
                : !environment.isConnected
                  ? environment.summary
                    ? gt`Saved copy`
                    : gt`Connecting…`
                  : progress.phase === "loading"
                    ? gt`Scanning…`
                    : progress.phase === "stale"
                      ? gt`Refreshing…`
                      : progress.phase === "partway"
                        ? updatingProvidersLabel(progress.providers, providerLabel, m)
                        : gt({ context: "environment usage status" })`Ready`;
          const showPinnedBreak = isPinnedSectionBoundary(
            orderedEnvironments,
            index,
            (candidate) => candidate.pinned,
          );
          return (
            <Fragment key={environment.environmentId}>
              {showPinnedBreak ? <MenuSeparator /> : null}
              <MenuCheckboxItem
                data-pin-item-id={environment.environmentId}
                checked={checked}
                closeOnClick={false}
                onCheckedChange={(nextChecked) => {
                  const next = new Set(selectedEnvironments.map((entry) => entry.environmentId));
                  if (nextChecked) next.add(environment.environmentId);
                  else next.delete(environment.environmentId);
                  onSelectionChange(next.size === environments.length ? null : next);
                }}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 flex-1 truncate">{environment.label}</span>
                  {showUsageStatus ? (
                    <span
                      className={cn(
                        "shrink-0 text-xs text-muted-foreground",
                        environment.error !== null && "text-destructive",
                      )}
                    >
                      {status}
                    </span>
                  ) : null}
                  <ProjectPinButton
                    name={environment.label}
                    pinned={environment.pinned}
                    shortcutLabel={pinShortcutLabel}
                    onToggle={() =>
                      setEnvironmentPinned(environment.environmentId, !environment.pinned)
                    }
                  />
                </span>
              </MenuCheckboxItem>
            </Fragment>
          );
        })}
        {environments.length === 0 ? (
          <p className="px-2 py-2 text-xs text-muted-foreground">
            <T>No environments connected.</T>
          </p>
        ) : null}
        {showUsageStatus && isPartial ? (
          <p className="px-2 py-2 text-xs text-muted-foreground">
            <T>Totals are partial while selected environments scan.</T>
          </p>
        ) : null}
        {showUsageStatus ? (
          <UsageCoverageNotice
            environments={selectedEnvironments}
            duplicateSources={duplicateSources}
            contractMismatches={contractMismatches}
          />
        ) : null}
        <MenuSeparator />
        <MenuItem onClick={onOpenModelPrices}>
          <SlidersHorizontalIcon aria-hidden />
          <T>Model prices</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

function UsageProviderFilter({
  hiddenProviders,
  onChange,
}: {
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly onChange: (hiddenProviders: readonly UsageProviderKind[]) => void;
}) {
  const gt = useGT();
  const visible = PROVIDER_ORDER.filter((provider) => !hiddenProviders.has(provider));
  const label =
    visible.length === PROVIDER_ORDER.length
      ? gt`All providers`
      : visible.length === 0
        ? gt`No providers`
        : visible.length === 1
          ? PROVIDER_PRESENTATION[visible[0]!].label
          : gt`${plural(
              { count: visible.length },
              {
                one: part`${{ count: visible.length }} providers`,
                other: part`${{ count: visible.length }} providers`,
              },
            )}`;

  return (
    <Menu>
      <MenuTrigger render={<InlineButton />} className="group/usage-provider min-w-0 max-w-full">
        <span className="min-w-0 truncate">{label}</span>
        <ChevronDownIcon
          className="size-3.5 shrink-0 text-muted-foreground opacity-60 transition-opacity group-hover/usage-provider:opacity-100 group-focus-visible/usage-provider:opacity-100 group-data-popup-open/usage-provider:opacity-100"
          aria-hidden
        />
      </MenuTrigger>
      <MenuPopup align="start">
        <MenuCheckboxItem
          checked={hiddenProviders.size === 0}
          closeOnClick={false}
          onCheckedChange={(checked) => onChange(checked ? [] : PROVIDER_ORDER)}
        >
          <T>All providers</T>
        </MenuCheckboxItem>
        <MenuSeparator />
        {PROVIDER_ORDER.map((provider) => (
          <MenuCheckboxItem
            key={provider}
            checked={!hiddenProviders.has(provider)}
            closeOnClick={false}
            onCheckedChange={(checked) =>
              onChange(
                PROVIDER_ORDER.filter((entry) =>
                  entry === provider ? !checked : hiddenProviders.has(entry),
                ),
              )
            }
          >
            <span className="flex min-w-0 items-center gap-2">
              <ProviderMark provider={provider} className="size-3.5" />
              <span className="truncate">{PROVIDER_PRESENTATION[provider].label}</span>
            </span>
          </MenuCheckboxItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}

function UsageLimitsViewMenu({
  view,
  onChange,
}: {
  readonly view: UsageLimitsView;
  readonly onChange: (view: UsageLimitsView) => void;
}) {
  const gt = useGT();
  const labels: Record<UsageLimitsView, string> = {
    bars: gt({ context: "usage limits display" })`Bars`,
    chart: gt({ context: "usage limits display" })`Chart`,
  };
  return (
    <Menu>
      <MenuTrigger
        render={<InlineButton />}
        aria-label={gt`Limits display: ${{ view: labels[view] }}`}
        className="group/usage-limits-view min-w-0 max-w-full"
      >
        <span className="min-w-0 truncate">{labels[view]}</span>
        <ChevronDownIcon
          className="size-3.5 shrink-0 text-muted-foreground opacity-60 transition-opacity group-hover/usage-limits-view:opacity-100 group-focus-visible/usage-limits-view:opacity-100 group-data-popup-open/usage-limits-view:opacity-100"
          aria-hidden
        />
      </MenuTrigger>
      <MenuPopup align="start">
        <MenuGroup>
          <MenuGroupLabel>
            <T>Show limits as</T>
          </MenuGroupLabel>
          <MenuRadioGroup
            value={view}
            onValueChange={(value) => {
              if (value === "bars" || value === "chart") onChange(value);
            }}
          >
            <MenuRadioItem value="bars" closeOnClick>
              {labels.bars}
            </MenuRadioItem>
            <MenuRadioItem value="chart" closeOnClick>
              {labels.chart}
            </MenuRadioItem>
          </MenuRadioGroup>
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}

function UsageSkeleton() {
  const gt = useGT();
  return (
    <>
      <section className="grid gap-6 lg:grid-cols-[minmax(0,18rem)_minmax(0,1fr)]">
        <div className="flex flex-col gap-5">
          <div className="flex flex-col gap-1">
            <Skeleton className="h-10 w-36" />
            <Skeleton className="h-4 w-32" />
          </div>
          {PROVIDER_ORDER.map((provider) => (
            <div key={provider} className="flex flex-col gap-1">
              <div className="flex min-h-5 items-center justify-between gap-4">
                <span className="flex items-center gap-2">
                  <Skeleton shape="pill" className="size-2 shrink-0" />
                  <Skeleton shape="pill" className="size-4 shrink-0" />
                  <Skeleton className="h-3.5 w-20" />
                </span>
                <Skeleton className="h-3.5 w-14" />
              </div>
              <Skeleton className="h-4 w-36" />
            </div>
          ))}
        </div>

        <div className="flex flex-col gap-3">
          <Skeleton className="h-5 w-24" />
          <div className="flex flex-col gap-1">
            <Skeleton className="ml-16 h-56" />
            <Skeleton className="ml-16 h-4" />
          </div>
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-medium text-foreground">
          <T>Totals</T>
        </h2>
        <MetricSkeletons
          labels={[
            gt`Processed tokens`,
            gt`Cached input`,
            gt`Uncached input`,
            gt({ context: "output tokens" })`Output`,
            gt`Cache savings`,
          ]}
        />
      </section>

      <section className="grid gap-x-12 gap-y-8 lg:grid-cols-2">
        <div className="flex flex-col gap-2.5">
          <Skeleton className="h-5 w-28" />
          <Skeleton className="h-2" />
          <Skeleton className="h-4 w-72" />
        </div>
      </section>

      <section className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-medium text-foreground">
            <T>Breakdown</T>
          </h2>
          <Skeleton shape="card" className="h-7 w-28" />
        </div>
        <Skeleton className="h-44" />
      </section>
    </>
  );
}

function MetricSkeletons({ labels }: { readonly labels: readonly string[] }) {
  return (
    <div className="grid grid-cols-2 gap-x-6 gap-y-4 py-1 md:grid-cols-5">
      {labels.map((label) => (
        <div key={label} className="flex flex-col gap-0.5">
          <span className="text-xs text-muted-foreground">{label}</span>
          <Skeleton className="h-6 w-16" />
        </div>
      ))}
    </div>
  );
}
