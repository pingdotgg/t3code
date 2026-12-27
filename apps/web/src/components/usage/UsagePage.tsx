import { usesChatGptSharing } from "@t3tools/shared/usageLimits";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { useAtomValue } from "@effect/atom-react";
import type { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import * as Atom from "effect/reactivity/Atom";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  USAGE_CONTRACT_VERSION,
  type UsageDay,
  type UsageReportingKind,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import {
  BotIcon,
  ChevronDownIcon,
  CircleAlertIcon,
  CoinsIcon,
  DollarSignIcon,
  GaugeIcon,
  ServerIcon,
  SlidersHorizontalIcon,
} from "lucide-react";
import { T, useGT, useLocale, useMessages, plural, part } from "gt-react";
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
  buildUsageComparisonSummary,
  cacheHitPercentFromTotals,
  computeComparisonWindows,
  formatUsageDayInTimeZone,
  localDayEndMs,
  localDayStartMs,
  shiftUsageDay,
  type UsageComparisonBaselineMode,
  type UsageComparisonTodayMode,
  type UsageComparisonWindowsResult,
  type UsageDayRange,
  type UsageMetricDelta,
} from "@t3tools/shared/usageCompare";
import {
  isCompatibleUsageContractVersion,
  mergeUsage,
  type MergedUsage,
  type ModelTotals,
} from "@t3tools/shared/usageMerge";
import {
  enumerateDays,
  enumerateHourStarts,
  formatPercent,
  formatTokens,
  formatUsd,
  makeWindow,
} from "@t3tools/shared/usageFormat";
import {
  formatCacheSavings,
  formatUsageContractMismatch,
  usageSourceMessages,
} from "@t3tools/shared/usageFormatCopy";

import { ProviderMark } from "~/fork/usage/ProviderMark";
import {
  UsageCompareBar,
  UsageDeltaBadge,
  type UsageComparePreset,
} from "~/fork/usage/UsageCompareBar";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { cn } from "../../lib/utils";
import {
  handleHighlightedPinKeyDown,
  isPinnedSectionBoundary,
  useSetEnvironmentPinned,
} from "../../hooks/useEnvironmentPin";
import { useOrderWhileOpen } from "../../hooks/useOrderWhileOpen";
import {
  updateClientSettings,
  useClientSettings,
  usePrimarySettings,
} from "../../hooks/useSettings";
import { resolveHour12 } from "../../timestampFormat";
import { environmentPresentations } from "../../state/presentation";
import { primaryServerKeybindingsAtom, serverEnvironment } from "../../state/server";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { isModelPickerOpen } from "../../modelPickerVisibility";
import { shortcutLabelForCommand } from "../../keybindings";
import {
  useUsage,
  useUsageComparison,
  useUsageQuotaHistory,
  type EnvironmentQuotaHistoryStatus,
  type EnvironmentUsageStatus,
  type ExcludedComparisonEnvironment,
} from "../../state/usage";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { ProjectPinButton } from "../ProjectPinButton";
import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { ScrollArea } from "../ui/scroll-area";
import { AppRouteModal, AppRouteModalClose } from "../AppRouteModal";
import { Skeleton } from "../ui/skeleton";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import type { UsageAccessPrompt } from "@t3tools/client-runtime/state/usage-access";
import { UsageAccessQuestion } from "./UsageAccessDialog";
import { UsageBreakdown } from "./UsageBreakdownTable";
import {
  makeRangeWindow,
  UsageDateRangePicker,
  type UsagePickerDayRange,
} from "./UsageDateRangePicker";
import { LimitProviderFilter, LimitViewMenu } from "./UsageLimitControls";
import { UsageLimitsSection } from "./UsageLimits";
import { UsageModelDialog, type UsageModelComparisonContext } from "./UsageModelDialog";
import { UsagePriceOverrides } from "./UsagePriceOverrides";
import { UsageSkeleton } from "./UsageSkeleton";
import { UsageSummary } from "./UsageSummary";
import { UsageTotals } from "./UsageTotals";
import { figureClass } from "./usageLayout";
import {
  METRIC_OPTIONS,
  WINDOW_OPTIONS,
  resolveUsageShortcut,
  steppedMetric,
  usageEscapeCloses,
  usageShortcutBlocked,
  windowOptionForDigit,
  type UsageMetric,
} from "./usageShortcuts";
import {
  PROVIDER_ORDER,
  REPORTING_PRESENTATION,
  providersWithUsage,
  rankProvidersByMetric,
} from "./usageProviders";
import {
  DEFAULT_LIMITS_VIEW,
  readUsagePagePreferences,
  saveUsagePagePreferences,
  type UsageChartView,
  type UsagePagePreferences,
} from "./usagePagePreferences";

function isUsageMetric(value: string | null | undefined): value is UsageMetric {
  return METRIC_OPTIONS.some((option) => option.value === value);
}

function isUsageWindowDays(value: number): value is UsagePagePreferences["windowDays"] {
  return WINDOW_OPTIONS.some((option) => option.days === value);
}

const METRIC_ICONS: Record<UsageMetric, typeof DollarSignIcon> = {
  cost: DollarSignIcon,
  tokens: CoinsIcon,
  limits: GaugeIcon,
};

const providerLabel = (provider: UsageReportingKind) => REPORTING_PRESENTATION[provider].label;

function quotaHistoryTimeBounds(summaryWindow: UsageSummaryInput): {
  readonly sinceTime: string;
  readonly untilTime: string;
} {
  if (summaryWindow.sinceTime !== undefined && summaryWindow.untilTime !== undefined) {
    return { sinceTime: summaryWindow.sinceTime, untilTime: summaryWindow.untilTime };
  }
  return {
    sinceTime: new Date(
      localDayStartMs(summaryWindow.sinceDay, summaryWindow.timeZone),
    ).toISOString(),
    untilTime: new Date(
      localDayEndMs(summaryWindow.untilDay, summaryWindow.timeZone),
    ).toISOString(),
  };
}

function usageLoading(
  showingKept: boolean,
  selectedEnvironments: Parameters<typeof usageLoadingState>[0],
  refreshingUsage: boolean,
  hiddenProviders: ReadonlySet<UsageReportingKind>,
) {
  if (showingKept) {
    return { partial: true, everyProvider: true, providers: new Set<UsageReportingKind>() };
  }
  const state = usageLoadingState(selectedEnvironments, refreshingUsage);
  const providers = new Set<UsageReportingKind>(
    [...state.providers].filter((p) => !hiddenProviders.has(p)),
  );
  return {
    partial: state.everyProvider || providers.size > 0,
    everyProvider: state.everyProvider,
    providers,
  };
}

const DEFAULT_RETENTION_DAYS = 92;

const usageRetentionDaysAtom = Atom.family((selectionKey: string) =>
  Atom.make((get): number | "unlimited" => {
    const selectedIds =
      selectionKey === "" ? null : new Set(JSON.parse(selectionKey) as EnvironmentId[]);
    const presentations = get(environmentPresentations.presentationsAtom);
    let minNumeric: number | null = null;
    let sawUnlimited = false;
    for (const [environmentId] of presentations) {
      if (selectedIds !== null && !selectedIds.has(environmentId)) continue;
      const settings = get(serverEnvironment.settingsValueAtom(environmentId));
      const retention = settings?.usageHistoryRetentionDays;
      if (retention === "unlimited") {
        sawUnlimited = true;
        continue;
      }
      const days =
        typeof retention === "number" && retention > 0 ? retention : DEFAULT_RETENTION_DAYS;
      minNumeric = minNumeric === null ? days : Math.min(minNumeric, days);
    }
    if (minNumeric !== null) return minNumeric;
    return sawUnlimited ? "unlimited" : DEFAULT_RETENTION_DAYS;
  }).pipe(Atom.withLabel(`web-usage:retention:${selectionKey}`)),
);

function withBaselineStatus(
  delta: UsageMetricDelta,
  baselineReady: boolean,
  baselineUnavailable: boolean,
): UsageMetricDelta {
  if (baselineReady && !baselineUnavailable) return delta;
  return {
    ...delta,
    state: "unavailable",
    baseline: null,
    delta: null,
    pct: null,
    pp: null,
    dailyAvgBaseline: null,
    dailyAvgDelta: null,
    dailyAvgPct: null,
  };
}

function isAllWindowUnpriced(merged: MergedUsage<UsageReportingKind>): boolean {
  return merged.records > 0 && merged.costQuality.unpricedShare >= 1;
}

function emptyModelTotals(model: ModelTotals<UsageReportingKind>): ModelTotals<UsageReportingKind> {
  return {
    model: model.model,
    provider: model.provider,
    costUsd: 0,
    totalTokens: 0,
    tokens: {
      uncachedInputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
    },
    records: 0,
    unpricedRecords: 0,
    unpricedTokens: 0,
    costShare: 0,
    tokenShare: 0,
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
  comparison,
  onSetPrice,
  ...dialogProps
}: Omit<
  Parameters<typeof UsageModelDialog>[0],
  "model" | "comparison" | "onSetPrice" | "onClose"
> & {
  readonly models: MergedUsage<UsageReportingKind>["models"];
  readonly comparison?:
    | (Omit<UsageModelComparisonContext, "baselineModel"> & {
        readonly modelsB: MergedUsage<UsageReportingKind>["models"];
      })
    | undefined;
  readonly onSetPrice: (model: string) => void;
}) {
  const selectedKey = useAtomValue(selectedUsageModelKeyAtom);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the shared selected-model atom on unmount
  useEffect(() => () => selectUsageModel(null), []);
  if (selectedKey === null) return null;
  const currentModel = models.find(
    (candidate) => `${candidate.provider}:${candidate.model}` === selectedKey,
  );
  const baselineModel = comparison?.modelsB.find(
    (candidate) => `${candidate.provider}:${candidate.model}` === selectedKey,
  );
  const model =
    currentModel ?? (baselineModel !== undefined ? emptyModelTotals(baselineModel) : undefined);
  if (model === undefined) return null;
  return (
    <UsageModelDialog
      {...dialogProps}
      model={model}
      comparison={
        comparison
          ? {
              environmentsB: comparison.environmentsB,
              chartWindowB: comparison.chartWindowB,
              windows: comparison.windows,
              baselineReady: comparison.baselineReady,
              baselineUnavailable: comparison.baselineUnavailable,
              baselineModel: baselineModel ?? null,
            }
          : undefined
      }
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
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const hour12 = usePrimarySettings((settings) => resolveHour12(settings.timestampFormat));
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const quotaEfficiencyScale = useClientSettings((settings) => settings.usageQuotaEfficiencyScale);
  const shortcutTitle = (
    option: (typeof METRIC_OPTIONS)[number] | (typeof WINDOW_OPTIONS)[number],
  ) => {
    const shortcut = shortcutLabelForCommand(keybindings, option.command, {
      context: { usagePageOpen: true },
    });
    return shortcut ? gt`${{ label: m(option.label) }} (${{ shortcut }})` : m(option.label);
  };
  const [windowSelection, setWindowSelection] = useState<{
    readonly days: number | null;
    readonly range: UsagePickerDayRange | null;
    readonly window: UsageSummaryInput;
  }>(() => ({
    days: preferences.windowDays,
    range: null,
    window: makeWindow(
      preferences.windowDays,
      undefined,
      preferences.windowDays === 1 ? "hour" : "day",
    ),
  }));
  const metric = preferences.metric;
  const showingLimits = metric === "limits";
  const hideUsagePeriod = showingLimits;
  const comparePreset: UsageComparePreset = preferences.comparePreset ?? "off";
  const todayMode: UsageComparisonTodayMode = preferences.compareTodayMode ?? "elapsed";
  const completedDaysOnly = preferences.compareCompletedDaysOnly === true;
  const comparing = !hideUsagePeriod && comparePreset !== "off";

  const [compareNowMs, setCompareNowMs] = useState(() => Date.now());
  const [customCompareRange, setCustomCompareRange] = useState<UsageDayRange>(() => {
    const today = formatUsageDayInTimeZone(Date.now(), windowSelection.window.timeZone);
    return { sinceDay: shiftUsageDay(today, -6), untilDay: today };
  });
  const [baselineMode, setBaselineMode] = useState<UsageComparisonBaselineMode>("previous");
  const [customBaseline, setCustomBaseline] = useState<UsageDayRange | undefined>(undefined);

  const [isRefreshing, setIsRefreshing] = useState(false);
  const [limitsNow, setLimitsNow] = useState(() => Date.now());
  const refreshingRef = useRef(false);
  const modalActionsRef = useRef<DialogPrimitive.Root.Actions | null>(null);
  const [pinned, setPinned] = useState<UsageReportingKind | null>(null);
  const [priceDialog, setPriceDialog] = useState<{ readonly model?: string } | null>(null);
  const [selectedEnvironmentIds, setSelectedEnvironmentIds] =
    useState<ReadonlySet<EnvironmentId> | null>(null);
  const [limitProvider, setLimitProvider] = useState<ProviderDriverKind | null>(null);
  const hiddenProviders = new Set(preferences.hiddenProviders);
  const { days: windowDays, range: pickerCustomRange, window } = windowSelection;
  const isPast24Hours = windowDays === 1;
  const timeZone = window.timeZone;
  const todayDay = formatUsageDayInTimeZone(compareNowMs, timeZone);

  const comparisonWindows = comparing
    ? computeComparisonWindows(
        {
          preset: comparePreset,
          todayMode,
          completedDaysOnly,
          customRange: customCompareRange,
          baselineMode,
          ...(customBaseline ? { customBaseline } : {}),
        },
        compareNowMs,
        timeZone,
      )
    : null;
  const isTooEarly = comparing && (comparisonWindows?.tooEarly ?? false);

  const singleUsage = useUsage(
    window,
    selectedEnvironmentIds,
    hiddenProviders,
    !comparing || isTooEarly,
  );
  const fallbackCompareInput = window;
  const comparisonUsage = useUsageComparison(
    comparisonWindows?.current.input ?? fallbackCompareInput,
    comparisonWindows?.baseline.input ?? fallbackCompareInput,
    selectedEnvironmentIds,
    hiddenProviders,
    { enabled: comparing && !isTooEarly },
  );
  const fullYesterdayWindow =
    comparing && comparePreset === "today" && todayMode === "elapsed"
      ? computeComparisonWindows({ preset: "today", todayMode: "full" }, compareNowMs, timeZone)
          .baseline.input
      : fallbackCompareInput;
  const fullYesterdayUsage = useUsage(
    fullYesterdayWindow,
    selectedEnvironmentIds,
    hiddenProviders,
    comparing && comparePreset === "today" && todayMode === "elapsed",
  );
  const retentionDays = useAtomValue(
    usageRetentionDaysAtom(
      selectedEnvironmentIds === null ? "" : environmentIdsKey(selectedEnvironmentIds),
    ),
  );

  const emptyMerged = mergeUsage([], USAGE_CONTRACT_VERSION);
  const shown = comparing
    ? isTooEarly
      ? {
          window: comparisonWindows!.current.input,
          merged: emptyMerged,
          environments: singleUsage.selectedEnvironments,
        }
      : comparisonUsage.shown
    : singleUsage.shown;
  const environments =
    comparing && !isTooEarly ? comparisonUsage.environmentsA : singleUsage.environments;
  const selectedEnvironments =
    comparing && !isTooEarly ? comparisonUsage.selectedA : singleUsage.selectedEnvironments;
  const merged = comparing
    ? isTooEarly
      ? emptyMerged
      : (comparisonUsage.shown?.mergedA ?? comparisonUsage.mergedA)
    : (singleUsage.shown?.merged ?? singleUsage.merged);
  const shownWindow = comparing
    ? isTooEarly
      ? comparisonWindows!.current.input
      : (comparisonUsage.shown?.windowA ?? comparisonWindows?.current.input ?? window)
    : (singleUsage.shown?.window ?? window);
  const showingTokens = metric === "tokens";
  const tokenBoundsA = showingTokens ? quotaHistoryTimeBounds(shownWindow) : null;
  const quotaHistory = useUsageQuotaHistory(selectedEnvironmentIds, {
    includeSnapshots: false,
    comparisonTimeZone: showingLimits ? timeZone : undefined,
    includeTokenEfficiency: true,
    includeModelEfficiencies: showingTokens,
    sinceTime: tokenBoundsA?.sinceTime,
    untilTime: tokenBoundsA?.untilTime,
    enabled: showingLimits || showingTokens,
  });
  const tokenWindowB =
    showingTokens && comparing && !isTooEarly && comparisonWindows !== null
      ? (comparisonUsage.shown?.windowB ?? comparisonWindows.baseline.input)
      : null;
  const tokenBoundsB = tokenWindowB ? quotaHistoryTimeBounds(tokenWindowB) : null;
  const quotaHistoryB = useUsageQuotaHistory(selectedEnvironmentIds, {
    includeSnapshots: false,
    includeTokenEfficiency: true,
    includeModelEfficiencies: true,
    sinceTime: tokenBoundsB?.sinceTime,
    untilTime: tokenBoundsB?.untilTime,
    enabled: showingTokens && comparing && !isTooEarly && tokenBoundsB !== null,
  });
  const comparableIds =
    comparing && !isTooEarly ? (comparisonUsage.shown?.comparableIds ?? null) : null;
  const overviewQuotaHistoryA =
    comparableIds === null
      ? quotaHistory.byEnvironment
      : new Map([...quotaHistory.byEnvironment.entries()].filter(([id]) => comparableIds.has(id)));
  const overviewQuotaHistoryB =
    comparableIds === null
      ? quotaHistoryB.byEnvironment
      : new Map([...quotaHistoryB.byEnvironment.entries()].filter(([id]) => comparableIds.has(id)));
  const shownHourly = shownWindow.resolution === "hour";
  const refreshingUsage = isRefreshing && !hideUsagePeriod;
  const showingKept = comparing
    ? !isTooEarly && comparisonUsage.showingKept
    : singleUsage.shown !== null && singleUsage.shown.window !== window;
  const isPartial = comparing
    ? !isTooEarly && (comparisonUsage.isPartialA || comparisonUsage.isPartialB)
    : singleUsage.isPartial;

  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const presentationsWithProviders = useAtomValue(
    environmentPresentations.presentationsWithProvidersAtom,
  );
  const limitPresentations = new Map(
    [...presentationsWithProviders].filter(
      ([id]) => selectedEnvironmentIds === null || selectedEnvironmentIds.has(id),
    ),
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

  const limitsDetail = preferences.limitsDetail ?? "simple";
  const limitsView = preferences.limits ?? DEFAULT_LIMITS_VIEW;

  const updatePreferences = (patch: Partial<UsagePagePreferences>) => {
    const nextPreferences = { ...preferences, ...patch };
    setPreferences(nextPreferences);
    saveUsagePagePreferences(nextPreferences);
  };
  const selectWindow = (days: number) => {
    if (!isUsageWindowDays(days)) return;
    if (comparePreset !== "off") {
      if (days === 1) {
        updatePreferences({ windowDays: days, comparePreset: "off" });
      } else {
        setCompareNowMs(Date.now());
        updatePreferences({
          windowDays: days,
          comparePreset: days === 7 ? "7d" : days === 30 ? "30d" : "90d",
        });
      }
    } else {
      updatePreferences({ windowDays: days });
    }
    setWindowSelection({
      days,
      range: null,
      window: makeWindow(days, undefined, days === 1 ? "hour" : "day"),
    });
  };
  // A custom range is not saved: the page reopens on the last preset.
  const selectPickerRange = (range: UsagePickerDayRange) => {
    if (comparePreset !== "off") {
      setCompareNowMs(Date.now());
      setCustomCompareRange({
        sinceDay: range.sinceDay as UsageDay,
        untilDay: range.untilDay as UsageDay,
      });
      updatePreferences({ comparePreset: "custom" });
    }
    setWindowSelection({ days: null, range, window: makeRangeWindow(range) });
  };
  const handleComparePresetChange = (nextPreset: UsageComparePreset) => {
    setCompareNowMs(Date.now());
    if (nextPreset === "7d" || nextPreset === "30d" || nextPreset === "90d") {
      const nextDays = nextPreset === "7d" ? 7 : nextPreset === "30d" ? 30 : 90;
      updatePreferences({ comparePreset: nextPreset, windowDays: nextDays });
      setWindowSelection({
        days: nextDays,
        range: null,
        window: makeWindow(nextDays, undefined, "day"),
      });
      return;
    }
    updatePreferences({ comparePreset: nextPreset });
  };
  const handleViewTokensForCycle = (range: {
    readonly sinceDay: UsageDay;
    readonly untilDay: UsageDay;
  }) => {
    setCompareNowMs(Date.now());
    setCustomCompareRange(range);
    setBaselineMode("previous");
    setCustomBaseline(undefined);
    updatePreferences({ metric: "tokens", comparePreset: "custom" });
  };
  const selectMetric = (nextMetric: UsageMetric) => {
    if (nextMetric === "limits") {
      setPinned(null);
      setLimitsNow(Date.now());
    }
    updatePreferences({ metric: nextMetric });
  };
  const refreshLimits = (automatic = false) =>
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
    if (pinned !== null && usageEscapeCloses(event)) {
      event.preventDefault();
      event.stopPropagation();
      setPinned(null);
      return;
    }
    if (command === "usage.open") {
      event.preventDefault();
      event.stopPropagation();
      modalActionsRef.current?.close();
      return;
    }
    const metricOption = METRIC_OPTIONS.find((option) => option.command === command);
    const periodOption =
      WINDOW_OPTIONS.find((option) => option.command === command) ??
      (usageShortcutBlocked(event.target) ? undefined : windowOptionForDigit(event));
    const nextMetric =
      metricOption?.value ??
      (command !== null || usageShortcutBlocked(event.target)
        ? undefined
        : steppedMetric(event, metric));
    if (!nextMetric && !periodOption) return;

    event.preventDefault();
    event.stopPropagation();
    if (nextMetric) selectMetric(nextMetric);
    if (periodOption && !hideUsagePeriod) selectWindow(periodOption.days);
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
      void refreshLimits()
        .finally(quotaHistory.refresh)
        .finally(() => {
          refreshingRef.current = false;
          setIsRefreshing(false);
        });
      return;
    }
    if (comparing) {
      const freshNow = Date.now();
      setCompareNowMs(freshNow);
      const freshWindows = computeComparisonWindows(
        {
          preset: comparePreset,
          todayMode,
          completedDaysOnly,
          customRange: customCompareRange,
          baselineMode,
          ...(customBaseline ? { customBaseline } : {}),
        },
        freshNow,
        timeZone,
      );
      refreshingRef.current = true;
      setIsRefreshing(true);
      const refreshes: Array<Promise<unknown>> = [
        comparisonUsage.refresh(freshWindows.current.input, freshWindows.baseline.input),
      ];
      if (showingTokens) {
        refreshes.push(quotaHistory.refresh());
        if (!isTooEarly) refreshes.push(quotaHistoryB.refresh());
      }
      if (comparePreset === "today" && todayMode === "elapsed") {
        const freshFullYesterday = computeComparisonWindows(
          { preset: "today", todayMode: "full" },
          freshNow,
          timeZone,
        ).baseline.input;
        refreshes.push(fullYesterdayUsage.refresh(freshFullYesterday));
      }
      void Promise.all(refreshes).finally(() => {
        refreshingRef.current = false;
        setIsRefreshing(false);
      });
      return;
    }
    const nextWindow =
      pickerCustomRange !== null || windowDays === null
        ? makeRangeWindow(
            pickerCustomRange ?? { sinceDay: window.sinceDay, untilDay: window.untilDay },
          )
        : makeWindow(windowDays, undefined, isPast24Hours ? "hour" : "day");
    if (
      nextWindow.sinceDay !== window.sinceDay ||
      nextWindow.untilDay !== window.untilDay ||
      nextWindow.sinceTime !== window.sinceTime ||
      nextWindow.untilTime !== window.untilTime
    ) {
      setWindowSelection({ days: windowDays, range: pickerCustomRange, window: nextWindow });
    }
    refreshingRef.current = true;
    setIsRefreshing(true);
    const singleRefreshes: Array<Promise<unknown>> = [singleUsage.refresh(nextWindow)];
    if (showingTokens) {
      singleRefreshes.push(quotaHistory.refresh());
    }
    void Promise.all(singleRefreshes).finally(() => {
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

  const toolbar = (
    <div className="flex flex-col gap-2 @xl/usage-page:flex-row @xl/usage-page:items-center">
      <ToggleGroup
        className="w-full @xl/usage-page:w-auto"
        aria-label={gt`Usage metric`}
        variant="segmented"
        size="toolbar"
        value={[metric]}
        onValueChange={(next) => {
          const value = next[0];
          if (isUsageMetric(value)) selectMetric(value);
        }}
      >
        {METRIC_OPTIONS.map((option) => {
          const Icon = METRIC_ICONS[option.value];
          return (
            <Toggle
              key={option.value}
              value={option.value}
              title={shortcutTitle(option)}
              className="flex-1 @xl/usage-page:flex-none"
            >
              <Icon className="size-3.5" aria-hidden />
              {m(option.label)}
            </Toggle>
          );
        })}
      </ToggleGroup>
      <div className="flex min-w-0 flex-wrap items-center justify-end gap-2 @xl/usage-page:ms-auto">
        {metric === "tokens" || metric === "limits" ? (
          <ToggleGroup
            aria-label={gt`Quota estimate scale`}
            variant="segmented"
            size="toolbar"
            value={[quotaEfficiencyScale]}
            onValueChange={(next) => {
              const value = next[0];
              if (value === "per_1_percent" || value === "per_100_percent") {
                void updateClientSettings({ usageQuotaEfficiencyScale: value });
              }
            }}
          >
            <Toggle value="per_1_percent">{gt`/ 1%`}</Toggle>
            <Toggle value="per_100_percent">{gt`/ 100%`}</Toggle>
          </ToggleGroup>
        ) : null}
        {showingLimits ? (
          <LimitViewMenu
            detail={limitsDetail}
            onDetailChange={(next) => updatePreferences({ limitsDetail: next })}
            view={limitsView}
            onViewChange={(limits) => updatePreferences({ limits })}
          />
        ) : (
          <UsageDateRangePicker
            presetDays={windowDays}
            window={shownWindow}
            keybindings={keybindings}
            onSelectPreset={selectWindow}
            onSelectRange={selectPickerRange}
          />
        )}
        <UsageEnvironmentFilter
          environments={environments}
          selectedEnvironments={selectedEnvironments}
          selectedEnvironmentIds={selectedEnvironmentIds}
          onSelectionChange={(ids) => {
            setPinned(null);
            setSelectedEnvironmentIds(ids);
          }}
          showUsageStatus={!hideUsagePeriod}
          refreshing={refreshingUsage}
          isPartial={isPartial}
          duplicateSources={merged.duplicateSources}
          contractMismatches={merged.contractMismatches}
          onOpenModelPrices={() => setPriceDialog({})}
        />
        {showingLimits ? (
          <LimitProviderFilter
            presentations={limitPresentations}
            now={limitsNow}
            selected={limitProvider}
            onSelect={setLimitProvider}
          />
        ) : (
          <UsageProviderFilter
            hiddenProviders={hiddenProviders}
            onChange={(next) => {
              setPinned(null);
              updatePreferences({ hiddenProviders: next });
            }}
          />
        )}
        <Button
          onClick={refreshWindow}
          aria-label={showingLimits ? gt`Refresh limits` : gt`Refresh usage`}
          aria-busy={isRefreshing}
          disabled={isRefreshing || (!hideUsagePeriod && !canReadDiagnostics)}
          size="icon"
          variant="outline"
        >
          <RefreshIcon size="md" refreshing={isRefreshing} />
        </Button>
      </div>
    </div>
  );

  return (
    <AppRouteModal label={gt`Usage`} actionsRef={modalActionsRef}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex min-h-12 shrink-0 items-center justify-between gap-2 border-b ps-5 pe-2">
          <WorkspaceBreadcrumb ariaLabel={gt`Usage breadcrumb`} className="min-w-0">
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">
                <T>Usage</T>
              </h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
          <AppRouteModalClose />
        </header>

        <ScrollArea className="@container/usage-page min-h-0 flex-1" observeContent>
          <WorkspacePageContainer width="expanded" className="min-h-full gap-8">
            {toolbar}
            {accessPrompts.length > 0 ? (
              <UsageAccessQuestion prompts={accessPrompts} />
            ) : selectedEnvironments.length === 0 ? (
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
                provider={limitProvider}
                view={limitsView}
                simple={limitsDetail === "simple"}
                now={limitsNow}
                quotaHistoryByEnvironment={quotaHistory.byEnvironment}
                onViewTokensForCycle={handleViewTokensForCycle}
              />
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
              <UsageOverview
                pinned={pinned}
                setPinned={setPinned}
                chartView={preferences.chartView ?? "share"}
                onChartViewChange={(chartView) => updatePreferences({ chartView })}
                merged={merged}
                shownWindow={shownWindow}
                hour12={hour12}
                days={days}
                hours={hours}
                showingKept={showingKept}
                metric={metric === "tokens" ? "tokens" : "cost"}
                selectedEnvironments={selectedEnvironments}
                quotaHistoryByEnvironment={overviewQuotaHistoryA}
                quotaHistoryPending={quotaHistory.isPending}
                quotaHistoryBByEnvironment={overviewQuotaHistoryB}
                quotaHistoryBPending={quotaHistoryB.isPending}
                hiddenProviders={hiddenProviders}
                refreshingUsage={refreshingUsage}
                showChatGptSharing={showChatGptSharing}
                onSelectModel={selectUsageModel}
                comparePreset={comparePreset}
                onComparePresetChange={handleComparePresetChange}
                todayMode={todayMode}
                onTodayModeChange={(nextMode) => {
                  setCompareNowMs(Date.now());
                  updatePreferences({ compareTodayMode: nextMode });
                }}
                completedDaysOnly={completedDaysOnly}
                onCompletedDaysOnlyChange={(nextCompleted) => {
                  setCompareNowMs(Date.now());
                  updatePreferences({ compareCompletedDaysOnly: nextCompleted });
                }}
                customRange={customCompareRange}
                onCustomRangeChange={(nextRange) => {
                  setCompareNowMs(Date.now());
                  setCustomCompareRange(nextRange);
                }}
                baselineMode={baselineMode}
                onBaselineModeChange={(nextMode) => {
                  setCompareNowMs(Date.now());
                  setBaselineMode(nextMode);
                }}
                customBaseline={customBaseline}
                onCustomBaselineChange={(nextRange) => {
                  setCompareNowMs(Date.now());
                  setCustomBaseline(nextRange);
                }}
                todayDay={todayDay}
                retentionDays={retentionDays}
                fullYesterdayFormatted={
                  comparing &&
                  comparePreset === "today" &&
                  todayMode === "elapsed" &&
                  fullYesterdayUsage.shown !== null
                    ? metric === "tokens"
                      ? formatTokens(fullYesterdayUsage.shown.merged.totalTokens, locale)
                      : isAllWindowUnpriced(fullYesterdayUsage.shown.merged)
                        ? gt`Unpriced`
                        : formatUsd(fullYesterdayUsage.shown.merged.costUsd, locale)
                    : null
                }
                fullYesterdayLoading={
                  comparing &&
                  comparePreset === "today" &&
                  todayMode === "elapsed" &&
                  fullYesterdayUsage.isPending
                }
                comparison={
                  comparing &&
                  comparisonWindows !== null &&
                  (isTooEarly || comparisonUsage.shown !== null)
                    ? isTooEarly
                      ? {
                          windows: comparisonWindows,
                          shownWindowB: comparisonWindows.baseline.input,
                          mergedB: emptyMerged,
                          excludedEnvironments: [],
                          comparableEnvironmentCount: selectedEnvironments.length,
                          selectedEnvironmentCount: selectedEnvironments.length,
                          baselineReady: true,
                          baselineUnavailable: true,
                        }
                      : {
                          windows: comparisonWindows,
                          shownWindowB: comparisonUsage.shown!.windowB,
                          mergedB: comparisonUsage.shown!.mergedB,
                          excludedEnvironments: comparisonUsage.shown!.excludedEnvironments,
                          comparableEnvironmentCount: comparisonUsage.shown!.comparableIds.size,
                          selectedEnvironmentCount: selectedEnvironments.length,
                          baselineReady: comparisonUsage.shown!.baselineReady,
                          baselineUnavailable: comparisonUsage.shown!.baselineUnavailable,
                        }
                    : null
                }
              />
            )}
          </WorkspacePageContainer>
        </ScrollArea>
      </div>
      {hideUsagePeriod ? null : (
        <UsageModelDialogHost
          models={merged.models}
          environments={
            comparing
              ? (comparisonUsage.shown?.environmentsA ?? selectedEnvironments)
              : (singleUsage.shown?.environments ?? selectedEnvironments)
          }
          metric={metric === "tokens" ? "tokens" : "cost"}
          chartWindow={{
            days,
            hours,
            resolution: shownHourly ? "hour" : "day",
            timeZone: shownWindow.timeZone,
            referenceTime: shownWindow.untilTime,
            hour12,
          }}
          comparison={
            comparing && comparisonWindows !== null && comparisonUsage.shown !== null
              ? {
                  environmentsB: comparisonUsage.shown.environmentsB,
                  modelsB: comparisonUsage.shown.mergedB.models,
                  chartWindowB: {
                    days: enumerateDays(
                      comparisonUsage.shown.windowB.sinceDay,
                      comparisonUsage.shown.windowB.untilDay,
                    ),
                    hours:
                      comparisonUsage.shown.windowB.sinceTime === undefined ||
                      comparisonUsage.shown.windowB.untilTime === undefined
                        ? []
                        : enumerateHourStarts(
                            comparisonUsage.shown.windowB.sinceTime,
                            comparisonUsage.shown.windowB.untilTime,
                          ),
                    resolution:
                      comparisonUsage.shown.windowB.resolution === "hour" ? "hour" : "day",
                    timeZone: comparisonUsage.shown.windowB.timeZone,
                    referenceTime: comparisonUsage.shown.windowB.untilTime,
                    hour12,
                  },
                  windows: comparisonWindows,
                  baselineReady: comparisonUsage.shown.baselineReady,
                  baselineUnavailable: comparisonUsage.shown.baselineUnavailable,
                }
              : undefined
          }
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

interface UsageOverviewComparison {
  readonly windows: UsageComparisonWindowsResult;
  readonly shownWindowB: UsageSummaryInput;
  readonly mergedB: MergedUsage<UsageReportingKind>;
  readonly excludedEnvironments: readonly ExcludedComparisonEnvironment[];
  readonly comparableEnvironmentCount: number;
  readonly selectedEnvironmentCount: number;
  readonly baselineReady: boolean;
  readonly baselineUnavailable: boolean;
}

function UsageOverview({
  pinned,
  setPinned,
  chartView,
  onChartViewChange,
  merged,
  shownWindow,
  hour12,
  days,
  hours,
  showingKept,
  metric,
  selectedEnvironments,
  quotaHistoryByEnvironment,
  quotaHistoryPending,
  quotaHistoryBByEnvironment,
  quotaHistoryBPending,
  hiddenProviders,
  refreshingUsage,
  showChatGptSharing,
  onSelectModel,
  comparePreset,
  onComparePresetChange,
  todayMode,
  onTodayModeChange,
  completedDaysOnly,
  onCompletedDaysOnlyChange,
  customRange,
  onCustomRangeChange,
  baselineMode,
  onBaselineModeChange,
  customBaseline,
  onCustomBaselineChange,
  todayDay,
  retentionDays,
  fullYesterdayFormatted,
  fullYesterdayLoading,
  comparison,
}: {
  readonly pinned: UsageReportingKind | null;
  readonly setPinned: (value: UsageReportingKind | null) => void;
  readonly chartView: UsageChartView;
  readonly onChartViewChange: (view: UsageChartView) => void;
  readonly merged: MergedUsage<UsageReportingKind>;
  readonly shownWindow: UsageSummaryInput;
  readonly hour12: boolean;
  readonly days: readonly string[];
  readonly hours: readonly string[];
  readonly showingKept: boolean;
  readonly metric: "tokens" | "cost";
  readonly selectedEnvironments: readonly EnvironmentUsageStatus[];
  readonly quotaHistoryByEnvironment: ReadonlyMap<EnvironmentId, EnvironmentQuotaHistoryStatus>;
  readonly quotaHistoryPending: boolean;
  readonly quotaHistoryBByEnvironment: ReadonlyMap<EnvironmentId, EnvironmentQuotaHistoryStatus>;
  readonly quotaHistoryBPending: boolean;
  readonly hiddenProviders: ReadonlySet<UsageReportingKind>;
  readonly refreshingUsage: boolean;
  readonly showChatGptSharing: boolean;
  readonly onSelectModel: (key: string) => void;
  readonly comparePreset: UsageComparePreset;
  readonly onComparePresetChange: (preset: UsageComparePreset) => void;
  readonly todayMode: UsageComparisonTodayMode;
  readonly onTodayModeChange: (mode: UsageComparisonTodayMode) => void;
  readonly completedDaysOnly: boolean;
  readonly onCompletedDaysOnlyChange: (completedOnly: boolean) => void;
  readonly customRange: UsageDayRange;
  readonly onCustomRangeChange: (range: UsageDayRange) => void;
  readonly baselineMode: UsageComparisonBaselineMode;
  readonly onBaselineModeChange: (mode: UsageComparisonBaselineMode) => void;
  readonly customBaseline: UsageDayRange | undefined;
  readonly onCustomBaselineChange: (range: UsageDayRange | undefined) => void;
  readonly todayDay: UsageDay;
  readonly retentionDays: number | "unlimited";
  readonly fullYesterdayFormatted: string | null;
  readonly fullYesterdayLoading: boolean;
  readonly comparison: UsageOverviewComparison | null;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const shownHourly = shownWindow.resolution === "hour";
  const loading = usageLoading(showingKept, selectedEnvironments, refreshingUsage, hiddenProviders);
  const loadingPartial = loading.partial === true;
  const loadingProviders = new Set(
    PROVIDER_ORDER.filter((provider) => loading.everyProvider || loading.providers.has(provider)),
  );
  const providersWithDataA = new Set(providersWithUsage(merged.providers));
  const providersWithDataB = new Set(
    comparison && comparison.baselineReady && !comparison.baselineUnavailable
      ? providersWithUsage(comparison.mergedB.providers)
      : [],
  );
  const activeProviders = [...PROVIDER_ORDER].filter(
    (provider) =>
      providersWithDataA.has(provider) ||
      providersWithDataB.has(provider) ||
      loading.providers.has(provider),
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

  const baselineReady = comparison?.baselineReady ?? false;
  const baselineUnavailable = comparison?.baselineUnavailable ?? false;
  const rawSummary = comparison
    ? buildUsageComparisonSummary(merged, comparison.mergedB, comparison.windows)
    : null;
  const comparisonSummary =
    comparison && rawSummary
      ? {
          ...rawSummary,
          costUsd: withBaselineStatus(rawSummary.costUsd, baselineReady, baselineUnavailable),
          totalTokens: withBaselineStatus(
            rawSummary.totalTokens,
            baselineReady,
            baselineUnavailable,
          ),
          uncachedInputTokens: withBaselineStatus(
            rawSummary.uncachedInputTokens,
            baselineReady,
            baselineUnavailable,
          ),
          cachedInputTokens: withBaselineStatus(
            rawSummary.cachedInputTokens,
            baselineReady,
            baselineUnavailable,
          ),
          cacheCreationTokens: withBaselineStatus(
            rawSummary.cacheCreationTokens,
            baselineReady,
            baselineUnavailable,
          ),
          outputTokens: withBaselineStatus(
            rawSummary.outputTokens,
            baselineReady,
            baselineUnavailable,
          ),
          reasoningTokens: withBaselineStatus(
            rawSummary.reasoningTokens,
            baselineReady,
            baselineUnavailable,
          ),
          records: withBaselineStatus(rawSummary.records, baselineReady, baselineUnavailable),
          sessions: withBaselineStatus(rawSummary.sessions, baselineReady, baselineUnavailable),
          cacheHitRatePercent: withBaselineStatus(
            rawSummary.cacheHitRatePercent,
            baselineReady,
            baselineUnavailable,
          ),
          cacheSavingsUsd: withBaselineStatus(
            rawSummary.cacheSavingsUsd,
            baselineReady,
            baselineUnavailable,
          ),
        }
      : null;

  const currentAllUnpriced = isAllWindowUnpriced(merged);
  const baselineAllUnpriced =
    comparison !== null &&
    baselineReady &&
    !baselineUnavailable &&
    isAllWindowUnpriced(comparison.mergedB);
  const heroDelta =
    comparisonSummary === null
      ? null
      : metric === "cost"
        ? comparisonSummary.costUsd
        : comparisonSummary.totalTokens;
  const heroCurrentCostUnpriced =
    metric === "cost" &&
    ((heroDelta?.state === "unpriced" && heroDelta.current === null) || currentAllUnpriced);
  const cacheSavingsCurrentUnpriced =
    (comparisonSummary?.cacheSavingsUsd.state === "unpriced" &&
      comparisonSummary.cacheSavingsUsd.current === null) ||
    currentAllUnpriced;
  const cacheSavingsBaselineUnpriced =
    comparisonSummary?.cacheSavingsUsd.state === "unpriced" &&
    comparisonSummary.cacheSavingsUsd.baseline === null;

  const daysB = comparison
    ? enumerateDays(comparison.shownWindowB.sinceDay, comparison.shownWindowB.untilDay)
    : [];
  const hoursB =
    comparison &&
    comparison.shownWindowB.sinceTime !== undefined &&
    comparison.shownWindowB.untilTime !== undefined
      ? enumerateHourStarts(comparison.shownWindowB.sinceTime, comparison.shownWindowB.untilTime)
      : [];
  const periodsA = shownHourly ? hours : days;
  const periodsB = shownHourly ? hoursB : daysB;
  const cacheHitCurrent = cacheHitPercentFromTotals(merged);
  const cacheHitBaseline = comparison ? cacheHitPercentFromTotals(comparison.mergedB) : null;

  return (
    <div aria-busy={loadingPartial} className="flex flex-col gap-10">
      <UsageCompareBar
        preset={comparePreset}
        onPresetChange={onComparePresetChange}
        todayMode={todayMode}
        onTodayModeChange={onTodayModeChange}
        completedDaysOnly={completedDaysOnly}
        onCompletedDaysOnlyChange={onCompletedDaysOnlyChange}
        customRange={customRange}
        onCustomRangeChange={onCustomRangeChange}
        baselineMode={baselineMode}
        onBaselineModeChange={onBaselineModeChange}
        customBaseline={customBaseline}
        onCustomBaselineChange={onCustomBaselineChange}
        windows={comparison?.windows ?? null}
        metric={metric}
        todayDay={todayDay}
        fullYesterdayFormatted={fullYesterdayFormatted}
        fullYesterdayLoading={fullYesterdayLoading}
        retentionDays={retentionDays}
        excludedEnvironments={comparison?.excludedEnvironments ?? []}
        selectedEnvironmentCount={
          comparison?.selectedEnvironmentCount ?? selectedEnvironments.length
        }
        comparableEnvironmentCount={
          comparison?.comparableEnvironmentCount ?? selectedEnvironments.length
        }
        mixedUnpricedWarning={comparisonSummary?.mixedUnpricedWarning ?? false}
        unpricedShareA={merged.costQuality.unpricedShare}
        unpricedShareB={comparison?.mergedB.costQuality.unpricedShare ?? 0}
        baselineUnavailable={baselineUnavailable}
        hour12={hour12}
      />

      {sourceMessages.map((message) => (
        <p key={message} className="text-sm text-muted-foreground">
          {message}
        </p>
      ))}

      <UsageSummary
        pinned={pinned}
        setPinned={setPinned}
        chartView={chartView}
        onChartViewChange={onChartViewChange}
        merged={merged}
        metric={metric}
        shownWindow={shownWindow}
        days={days}
        hours={hours}
        hour12={hour12}
        activeProviders={activeProviders}
        providersWithDataA={providersWithDataA}
        providersWithDataB={providersWithDataB}
        loadingProviders={loadingProviders}
        loading={loadingPartial}
        showChatGptSharing={showChatGptSharing}
        quotaHistoryByEnvironment={quotaHistoryByEnvironment}
        comparison={
          comparison && comparisonSummary
            ? {
                windows: comparison.windows,
                mergedB: comparison.mergedB,
                summary: comparisonSummary,
                baselineReady,
                baselineUnavailable,
                heroCurrentCostUnpriced,
                chartCompare: {
                  days: daysB,
                  daily: comparison.mergedB.daily,
                  hours: hoursB,
                  hourly: comparison.mergedB.hourly,
                  referenceTime: comparison.shownWindowB.untilTime,
                  loading: !baselineReady,
                  baselineUnavailable,
                  currentUnpriced: currentAllUnpriced,
                  baselineUnpriced: baselineAllUnpriced,
                  currentLabel: gt`Current`,
                  baselineLabel: gt`Baseline`,
                },
              }
            : null
        }
      />

      {comparison && comparisonSummary ? (
        <section className="flex flex-col gap-2">
          <h2 className="text-sm font-medium text-foreground">
            <T>Totals</T>
          </h2>
          <dl className="grid grid-cols-2 gap-x-6 gap-y-4 py-1 md:grid-cols-3 lg:grid-cols-6">
            <CompareMetric
              loading={loadingPartial}
              label={gt`Processed tokens`}
              value={formatTokens(merged.totalTokens, locale)}
              baselineValue={formatTokens(comparison.mergedB.totalTokens, locale)}
              delta={comparisonSummary.totalTokens}
              baselineReady={baselineReady}
              baselineUnavailable={baselineUnavailable}
            />
            <CompareMetric
              loading={loadingPartial}
              label={gt`Cached input`}
              value={formatTokens(merged.cachedInputTokens, locale)}
              baselineValue={formatTokens(comparison.mergedB.cachedInputTokens, locale)}
              delta={comparisonSummary.cachedInputTokens}
              baselineReady={baselineReady}
              baselineUnavailable={baselineUnavailable}
            />
            <CompareMetric
              loading={loadingPartial}
              label={gt`Uncached input`}
              value={formatTokens(merged.uncachedInputTokens, locale)}
              baselineValue={formatTokens(comparison.mergedB.uncachedInputTokens, locale)}
              delta={comparisonSummary.uncachedInputTokens}
              baselineReady={baselineReady}
              baselineUnavailable={baselineUnavailable}
            />
            <CompareMetric
              loading={loadingPartial}
              label={gt({ context: "output tokens" })`Output`}
              value={formatTokens(merged.outputTokens, locale)}
              baselineValue={formatTokens(comparison.mergedB.outputTokens, locale)}
              delta={comparisonSummary.outputTokens}
              baselineReady={baselineReady}
              baselineUnavailable={baselineUnavailable}
            />
            <CompareMetric
              loading={loadingPartial}
              label={gt`Cache savings`}
              value={
                cacheSavingsCurrentUnpriced
                  ? gt`Unpriced`
                  : formatCacheSavings(merged.costQuality, m, locale)
              }
              baselineValue={
                cacheSavingsBaselineUnpriced
                  ? gt`Unpriced`
                  : formatCacheSavings(comparison.mergedB.costQuality, m, locale)
              }
              delta={comparisonSummary.cacheSavingsUsd}
              baselineReady={baselineReady}
              baselineUnavailable={baselineUnavailable}
            />
            <CompareMetric
              loading={loadingPartial}
              label={gt`Cache hit`}
              value={
                cacheHitCurrent === null
                  ? "-"
                  : formatPercent(cacheHitCurrent / 100, undefined, locale)
              }
              baselineValue={
                cacheHitBaseline === null
                  ? "-"
                  : formatPercent(cacheHitBaseline / 100, undefined, locale)
              }
              delta={comparisonSummary.cacheHitRatePercent}
              baselineReady={baselineReady}
              baselineUnavailable={baselineUnavailable}
            />
          </dl>
        </section>
      ) : null}

      {comparison === null && merged.totalTokens > 0 ? (
        <UsageTotals merged={merged} metric={metric} loading={loadingPartial} />
      ) : null}

      <UsageBreakdown
        merged={merged}
        metric={metric}
        shownWindow={shownWindow}
        hours={hours}
        hour12={hour12}
        activeProviders={rankProvidersByMetric(activeProviders, merged.providers, metric)}
        loadingProviders={loadingProviders}
        loading={loadingPartial}
        quotaHistoryByEnvironment={quotaHistoryByEnvironment}
        quotaHistoryPending={quotaHistoryPending}
        comparison={
          comparison && comparisonSummary
            ? {
                summary: comparisonSummary,
                shownWindowB: comparison.shownWindowB,
                mergedB: comparison.mergedB,
                periodsA,
                periodsB,
                baselineReady,
                baselineUnavailable,
                currentAllUnpriced,
                baselineAllUnpriced,
                quotaHistoryBByEnvironment,
                quotaHistoryBPending,
              }
            : null
        }
        onSelectModel={onSelectModel}
      />
    </div>
  );
}

function CompareMetric({
  label,
  value,
  loading,
  baselineValue,
  delta,
  baselineReady,
  baselineUnavailable,
}: {
  readonly label: string;
  readonly value: string;
  readonly loading: boolean;
  readonly baselineValue: string;
  readonly delta: UsageMetricDelta;
  readonly baselineReady: boolean;
  readonly baselineUnavailable: boolean;
}) {
  const gt = useGT();
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd
        className={cn("text-base font-medium text-foreground tabular-nums", figureClass(loading))}
      >
        {value}
      </dd>
      {!baselineReady ? (
        <Skeleton className="h-3.5 w-16" />
      ) : baselineUnavailable ? (
        <span className="text-2xs text-muted-foreground">{gt`Unavailable`}</span>
      ) : (
        <div className="flex flex-wrap items-center gap-1 text-2xs text-muted-foreground tabular-nums">
          <span>{gt`vs ${{ value: baselineValue }}`}</span>
          <UsageDeltaBadge
            delta={delta}
            metricLabel={label}
            mode={delta.suppressRawTotalPct ? "dailyAvg" : "total"}
            compact
          />
        </div>
      )}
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
  readonly contractMismatches: MergedUsage<UsageReportingKind>["contractMismatches"];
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
  readonly contractMismatches: MergedUsage<UsageReportingKind>["contractMismatches"];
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
      <MenuTrigger
        render={<Button variant="outline" />}
        aria-label={label}
        className="min-w-0 max-w-60"
      >
        {showUsageStatus && hasIssue ? (
          <CircleAlertIcon
            className="size-4 shrink-0 text-warning-foreground"
            aria-label={gt`Some environments could not report usage`}
          />
        ) : (
          <ServerIcon aria-hidden className="size-4 shrink-0" />
        )}
        <span className="hidden min-w-0 truncate @3xl/usage-page:inline">{label}</span>
        <ChevronDownIcon aria-hidden className="size-3 shrink-0 text-muted-foreground/70" />
      </MenuTrigger>
      <MenuPopup
        align="end"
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
                  ? gt`Connecting…`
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
                  <span dir="auto" className="min-w-0 flex-1 truncate">
                    {environment.label}
                  </span>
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
  readonly hiddenProviders: ReadonlySet<UsageReportingKind>;
  readonly onChange: (hiddenProviders: readonly UsageReportingKind[]) => void;
}) {
  const gt = useGT();
  const visible = PROVIDER_ORDER.filter((provider) => !hiddenProviders.has(provider));
  const label =
    visible.length === PROVIDER_ORDER.length
      ? gt`All providers`
      : visible.length === 0
        ? gt`No providers`
        : visible.length === 1
          ? REPORTING_PRESENTATION[visible[0]!].label
          : gt`${plural(
              { count: visible.length },
              {
                one: part`${{ count: visible.length }} providers`,
                other: part`${{ count: visible.length }} providers`,
              },
            )}`;

  return (
    <Menu>
      <MenuTrigger
        render={<Button variant="outline" />}
        aria-label={label}
        className="min-w-0 max-w-60"
      >
        {visible.length === 1 ? (
          <ProviderMark provider={visible[0]!} className="size-4" />
        ) : (
          <BotIcon aria-hidden className="size-4 shrink-0" />
        )}
        <span className="hidden min-w-0 truncate @4xl/usage-page:inline">{label}</span>
        <ChevronDownIcon aria-hidden className="size-3 shrink-0 text-muted-foreground/70" />
      </MenuTrigger>
      <MenuPopup align="end">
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
              <span className="truncate">{REPORTING_PRESENTATION[provider].label}</span>
            </span>
          </MenuCheckboxItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}
