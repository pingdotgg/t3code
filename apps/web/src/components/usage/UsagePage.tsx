import { ChatGptUsageButton } from "../settings/ChatGptUsageButton";
import { usesChatGptSharing } from "@t3tools/shared/usageLimits";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { useAtomValue } from "@effect/atom-react";
import type { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import * as Atom from "effect/reactivity/Atom";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  USAGE_CONTRACT_VERSION,
  type UsageDay,
  type UsageReportingKind,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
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
  buildUsageComparisonSummary,
  cacheHitPercentFromTotals,
  computeComparisonWindows,
  computeMetricDelta,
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
  isModelCostUnknown,
  mergeUsage,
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
import {
  updateClientSettings,
  useClientSettings,
  usePrimarySettings,
} from "../../hooks/useSettings";
import { resolveHour12 } from "../../timestampFormat";
import { appAtomRegistry } from "~/rpc/atomRegistry";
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
import {
  enumerateDays,
  enumerateHourStarts,
  formatCount,
  formatDateTimeShort,
  formatDayShort,
  formatPercent,
  formatTokens,
  formatUsd,
  makeWindow,
} from "@t3tools/shared/usageFormat";
import {
  formatUsageContractMismatch,
  formatCacheSavings,
  usageSourceMessages,
} from "@t3tools/shared/usageFormatCopy";
import { Button, InlineButton } from "../ui/button";
import { ProjectPinButton } from "../ProjectPinButton";
import { ProviderMark } from "~/fork/usage/ProviderMark";
import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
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
import type { UsageAccessPrompt } from "@t3tools/client-runtime/state/usage-access";
import { UsageAccessQuestion } from "./UsageAccessDialog";
import {
  UsageCompareBar,
  UsageDeltaBadge,
  type UsageComparePreset,
} from "~/fork/usage/UsageCompareBar";
import { UsageLimitsSection } from "./UsageLimits";
import { UsagePriceOverrides } from "./UsagePriceOverrides";
import { UsageProviderChart } from "./UsageProviderChart";
import {
  ModelEfficiencyCell,
  ModelEfficiencyComparisonCell,
  ProviderWindowEfficiencyLines,
} from "~/fork/usage/UsageQuotaEfficiencyDisplay";
import {
  SpeedPremium,
  UsageModelDialog,
  type UsageModelComparisonContext,
} from "./UsageModelDialog";
import { UsageShareBar } from "./UsageShareBar";
import {
  breakdownHourLabel,
  costTypeSegments,
  modelShare,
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
  REPORTING_PRESENTATION,
  isNativeUsageProvider,
  providersWithUsage,
  rankProvidersByMetric,
} from "./usageProviders";
import {
  readUsagePagePreferences,
  saveUsagePagePreferences,
  type UsagePagePreferences,
} from "./usagePagePreferences";

function isUsageMetric(value: string | null | undefined): value is UsageMetric {
  return METRIC_OPTIONS.some((option) => option.value === value);
}

function isUsageWindowDays(value: number): value is UsagePagePreferences["windowDays"] {
  return WINDOW_OPTIONS.some((option) => option.days === value);
}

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

function isProviderCostUnknown(
  models: readonly ModelTotals<UsageReportingKind>[],
  provider: UsageReportingKind,
): boolean {
  const owned = models.filter((model) => model.provider === provider);
  return owned.length > 0 && owned.every(isModelCostUnknown);
}

function formatSignedValue(delta: number | null, format: (value: number) => string): string {
  if (delta === null || !Number.isFinite(delta)) return "-";
  if (delta === 0 || Object.is(delta, -0)) return format(0);
  const abs = format(Math.abs(delta));
  return delta > 0 ? `+${abs}` : `-${abs}`;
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
  const [windowSelection, setWindowSelection] = useState(() => ({
    days: preferences.windowDays,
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
  const [customRange, setCustomRange] = useState<UsageDayRange>(() => {
    const today = formatUsageDayInTimeZone(Date.now(), windowSelection.window.timeZone);
    return { sinceDay: shiftUsageDay(today, -6), untilDay: today };
  });
  const [baselineMode, setBaselineMode] = useState<UsageComparisonBaselineMode>("previous");
  const [customBaseline, setCustomBaseline] = useState<UsageDayRange | undefined>(undefined);

  const [isRefreshing, setIsRefreshing] = useState(false);
  const [limitsNow, setLimitsNow] = useState(() => Date.now());
  const refreshingRef = useRef(false);
  const modalActionsRef = useRef<DialogPrimitive.Root.Actions | null>(null);
  const [priceDialog, setPriceDialog] = useState<{ readonly model?: string } | null>(null);
  const [selectedEnvironmentIds, setSelectedEnvironmentIds] =
    useState<ReadonlySet<EnvironmentId> | null>(null);
  const hiddenProviders = new Set(preferences.hiddenProviders);
  const { days: windowDays, window } = windowSelection;
  const isPast24Hours = windowDays === 1;
  const timeZone = window.timeZone;
  const todayDay = formatUsageDayInTimeZone(compareNowMs, timeZone);

  const comparisonWindows = comparing
    ? computeComparisonWindows(
        {
          preset: comparePreset,
          todayMode,
          completedDaysOnly,
          customRange,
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
      window: makeWindow(days, undefined, days === 1 ? "hour" : "day"),
    });
  };
  const handleComparePresetChange = (nextPreset: UsageComparePreset) => {
    setCompareNowMs(Date.now());
    if (nextPreset === "7d" || nextPreset === "30d" || nextPreset === "90d") {
      const nextDays = nextPreset === "7d" ? 7 : nextPreset === "30d" ? 30 : 90;
      updatePreferences({ comparePreset: nextPreset, windowDays: nextDays });
      setWindowSelection({
        days: nextDays,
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
    setCustomRange(range);
    setBaselineMode("previous");
    setCustomBaseline(undefined);
    updatePreferences({ metric: "tokens", comparePreset: "custom" });
  };
  const selectMetric = (nextMetric: UsageMetric) => {
    if (nextMetric === "limits") setLimitsNow(Date.now());
    updatePreferences({ metric: nextMetric });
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
    const metricOption = METRIC_OPTIONS.find((option) => option.command === command);
    const periodOption = WINDOW_OPTIONS.find((option) => option.command === command);
    if (!metricOption && !periodOption) return;

    event.preventDefault();
    event.stopPropagation();
    if (metricOption) selectMetric(metricOption.value);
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
      // Read history after the provider refresh can record its newest sample.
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
          customRange,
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
    const nextWindow = makeWindow(windowDays, undefined, isPast24Hours ? "hour" : "day");
    if (
      nextWindow.sinceDay !== window.sinceDay ||
      nextWindow.untilDay !== window.untilDay ||
      nextWindow.sinceTime !== window.sinceTime ||
      nextWindow.untilTime !== window.untilTime
    ) {
      setWindowSelection({ days: windowDays, window: nextWindow });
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

  const windowLabel =
    shownHourly && shownWindow.sinceTime !== undefined && shownWindow.untilTime !== undefined
      ? gt`${{ start: formatDateTimeShort(shownWindow.sinceTime, shownWindow.timeZone, hour12, locale) }} to ${{ end: formatDateTimeShort(shownWindow.untilTime, shownWindow.timeZone, hour12, locale) }}`
      : gt`${{ start: formatDayShort(shownWindow.sinceDay, locale) }} to ${{ end: formatDayShort(shownWindow.untilDay, locale) }}`;
  const windowOptionLabel = WINDOW_OPTIONS.find((option) => option.days === windowDays)?.label;
  const metricOptionLabel = METRIC_OPTIONS.find((option) => option.value === metric)?.label;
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
            showUsageStatus={!hideUsagePeriod}
            refreshing={refreshingUsage}
            isPartial={isPartial}
            duplicateSources={merged.duplicateSources}
            contractMismatches={merged.contractMismatches}
            onOpenModelPrices={() => setPriceDialog({})}
          />
        </WorkspaceBreadcrumbItem>
        <WorkspaceBreadcrumbSeparator />
        <WorkspaceBreadcrumbItem current className="min-w-10">
          <UsageProviderFilter
            hiddenProviders={hiddenProviders}
            onChange={(next) => updatePreferences({ hiddenProviders: next })}
          />
        </WorkspaceBreadcrumbItem>
      </WorkspaceBreadcrumb>
      {!hideUsagePeriod ? (
        <span className="hidden min-w-0 truncate text-xs text-muted-foreground @7xl/usage-header:block">
          {windowLabel}
        </span>
      ) : null}
      <div className="ms-auto hidden shrink-0 items-center justify-end gap-2 @4xl/usage-header:flex">
        {/* Limits manages its own period controls. The period sits before the metric
            tabs so dropping it never moves them. */}
        {hideUsagePeriod ? null : (
          <ToggleGroup
            aria-label={gt`Usage period`}
            variant="segmented"
            value={[String(windowDays)]}
            onValueChange={(next) => {
              const value = next[0];
              if (value) selectWindow(Number(value));
            }}
          >
            {WINDOW_OPTIONS.map((option) => (
              <Toggle key={option.days} value={String(option.days)} title={shortcutTitle(option)}>
                {m(option.label)}
              </Toggle>
            ))}
          </ToggleGroup>
        )}
        {metric === "tokens" || metric === "limits" ? (
          <ToggleGroup
            aria-label={gt`Quota estimate scale`}
            variant="segmented"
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
        <ToggleGroup
          aria-label={gt`Usage metric`}
          variant="segmented"
          value={[metric]}
          onValueChange={(next) => {
            const value = next[0];
            if (isUsageMetric(value)) selectMetric(value);
          }}
        >
          {METRIC_OPTIONS.map((option) => (
            <Toggle key={option.value} value={option.value} title={shortcutTitle(option)}>
              {m(option.label)}
            </Toggle>
          ))}
        </ToggleGroup>
        <Button
          onClick={refreshWindow}
          aria-label={showingLimits ? gt`Refresh limits` : gt`Refresh usage`}
          aria-busy={isRefreshing}
          disabled={isRefreshing || (!hideUsagePeriod && !canReadDiagnostics)}
          size="icon-sm"
          variant="ghost"
        >
          <RefreshIcon size="sm" refreshing={isRefreshing} />
        </Button>
      </div>
      <div className="ms-auto flex shrink-0 items-center justify-end gap-1 @4xl/usage-header:hidden">
        {hideUsagePeriod ? null : (
          <Select value={String(windowDays)} onValueChange={(value) => selectWindow(Number(value))}>
            <SelectTrigger
              aria-label={gt`Usage period`}
              size="compact"
              variant="ghost"
              className="w-auto min-w-0"
            >
              <SelectValue>{windowOptionLabel && m(windowOptionLabel)}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {WINDOW_OPTIONS.map((option) => (
                <SelectItem
                  key={option.days}
                  value={String(option.days)}
                  title={shortcutTitle(option)}
                >
                  {m(option.label)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        )}
        <Select
          value={metric}
          onValueChange={(value) => {
            if (isUsageMetric(value)) selectMetric(value);
          }}
        >
          <SelectTrigger
            aria-label={gt`Usage metric`}
            size="compact"
            variant="ghost"
            className="w-auto min-w-0"
          >
            <SelectValue>{metricOptionLabel && m(metricOptionLabel)}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {METRIC_OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value} title={shortcutTitle(option)}>
                {m(option.label)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        {metric === "tokens" || metric === "limits" ? (
          <Select
            value={quotaEfficiencyScale}
            onValueChange={(value) => {
              if (value === "per_1_percent" || value === "per_100_percent") {
                void updateClientSettings({ usageQuotaEfficiencyScale: value });
              }
            }}
          >
            <SelectTrigger
              aria-label={gt`Quota estimate scale`}
              size="compact"
              variant="ghost"
              className="w-auto min-w-0"
            >
              <SelectValue>
                {quotaEfficiencyScale === "per_100_percent" ? gt`/ 100%` : gt`/ 1%`}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem value="per_1_percent">{gt`/ 1%`}</SelectItem>
              <SelectItem value="per_100_percent">{gt`/ 100%`}</SelectItem>
            </SelectPopup>
          </Select>
        ) : null}
        <Button
          onClick={refreshWindow}
          aria-label={showingLimits ? gt`Refresh limits` : gt`Refresh usage`}
          aria-busy={isRefreshing}
          disabled={isRefreshing || (!hideUsagePeriod && !canReadDiagnostics)}
          size="icon-sm"
          variant="ghost"
        >
          <RefreshIcon size="sm" refreshing={isRefreshing} />
        </Button>
      </div>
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
                customRange={customRange}
                onCustomRangeChange={(nextRange) => {
                  setCompareNowMs(Date.now());
                  setCustomRange(nextRange);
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
  const quotaEfficiencyScale = useClientSettings((settings) => settings.usageQuotaEfficiencyScale);
  const [breakdown, setBreakdown] = useState<"model" | "time">("model");
  const shownHourly = shownWindow.resolution === "hour";
  const loading = usageLoading(showingKept, selectedEnvironments, refreshingUsage, hiddenProviders);
  // Copy the primitive; JSX reads of loading.partial would merge all derivations into one compiler cache
  // scope.
  const loadingPartial = loading.partial === true;
  const unpricedShare = formatPercent(merged.costQuality.unpricedShare, undefined, locale);
  const loadingProviders = new Set(
    PROVIDER_ORDER.filter((provider) => loading.everyProvider || loading.providers.has(provider)),
  );
  const providersWithDataA = new Set(providersWithUsage(merged.providers));
  const providersWithDataB = new Set(
    comparison && comparison.baselineReady && !comparison.baselineUnavailable
      ? providersWithUsage(comparison.mergedB.providers)
      : [],
  );
  // Only loading.providers excludes hidden providers without data. Filter a fresh array so the compiler can
  // cache independently.
  const activeProviders = [...PROVIDER_ORDER].filter(
    (provider) =>
      providersWithDataA.has(provider) ||
      providersWithDataB.has(provider) ||
      loading.providers.has(provider),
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
  const breakdownPeriods: readonly (
    | DailyTotals<UsageReportingKind>
    | HourlyTotals<UsageReportingKind>
  )[] = (shownHourly ? merged.hourly : merged.daily).toReversed();
  const breakdownModels =
    breakdown === "model" && metric === "tokens"
      ? sortModelsByTokens(merged.models)
      : merged.models;
  const breakdownPeak = breakdownModels.reduce(
    (peak, model) => Math.max(peak, metric === "tokens" ? model.totalTokens : model.costUsd),
    0,
  );
  const rankedProviders = rankProvidersByMetric(activeProviders, merged.providers, metric);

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

  const formatMetric = (value: number) =>
    metric === "cost" ? formatUsd(value, locale) : formatTokens(value, locale);

  const heroDelta =
    comparisonSummary === null
      ? null
      : metric === "cost"
        ? comparisonSummary.costUsd
        : comparisonSummary.totalTokens;

  const currentAllUnpriced = isAllWindowUnpriced(merged);
  const baselineAllUnpriced =
    comparison !== null &&
    baselineReady &&
    !baselineUnavailable &&
    isAllWindowUnpriced(comparison.mergedB);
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

  const compareModels = comparisonSummary
    ? [...comparisonSummary.models].toSorted((left, right) => {
        if (metric === "tokens") {
          return (
            (right.current?.totalTokens ?? 0) - (left.current?.totalTokens ?? 0) ||
            (right.baseline?.totalTokens ?? 0) - (left.baseline?.totalTokens ?? 0) ||
            (right.current?.costUsd ?? 0) - (left.current?.costUsd ?? 0)
          );
        }
        return (
          (right.current?.costUsd ?? 0) - (left.current?.costUsd ?? 0) ||
          (right.baseline?.costUsd ?? 0) - (left.baseline?.costUsd ?? 0) ||
          (right.current?.totalTokens ?? 0) - (left.current?.totalTokens ?? 0)
        );
      })
    : [];
  const compareModelsPeak = compareModels.reduce(
    (peak, entry) =>
      Math.max(
        peak,
        metric === "tokens"
          ? Math.max(entry.current?.totalTokens ?? 0, entry.baseline?.totalTokens ?? 0)
          : Math.max(entry.current?.costUsd ?? 0, entry.baseline?.costUsd ?? 0),
      ),
    0,
  );

  const cacheHitCurrent = cacheHitPercentFromTotals(merged);
  const cacheHitBaseline = comparison ? cacheHitPercentFromTotals(comparison.mergedB) : null;

  const periodsA = shownHourly ? hours : days;
  const periodsB = shownHourly ? hoursB : daysB;
  const entriesA: readonly (DailyTotals<UsageReportingKind> | HourlyTotals<UsageReportingKind>)[] =
    shownHourly ? merged.hourly : merged.daily;
  const entriesB: readonly (DailyTotals<UsageReportingKind> | HourlyTotals<UsageReportingKind>)[] =
    comparison && baselineReady && !baselineUnavailable
      ? shownHourly
        ? comparison.mergedB.hourly
        : comparison.mergedB.daily
      : [];
  const byPeriodA = new Map<
    string,
    DailyTotals<UsageReportingKind> | HourlyTotals<UsageReportingKind>
  >(entriesA.map((entry) => ["hourStart" in entry ? entry.hourStart : entry.day, entry]));
  const byPeriodB = new Map<
    string,
    DailyTotals<UsageReportingKind> | HourlyTotals<UsageReportingKind>
  >(entriesB.map((entry) => ["hourStart" in entry ? entry.hourStart : entry.day, entry]));
  const alignedSlotCount = comparison ? Math.max(periodsA.length, periodsB.length) : 0;
  const alignedSlotIndices = Array.from({ length: alignedSlotCount }, (_, index) => index);

  return (
    <div aria-busy={loadingPartial} className="flex flex-col gap-6">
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
        <p key={message} className="mb-4 text-sm text-muted-foreground">
          {message}
        </p>
      ))}
      <section className="grid gap-6 lg:grid-cols-[minmax(0,18rem)_minmax(0,1fr)]">
        <div className="flex min-w-0 flex-col gap-5">
          <div className="flex flex-col gap-1.5">
            <p
              className={cn(
                "text-4xl font-semibold text-foreground tabular-nums",
                figureClass(loadingPartial),
              )}
            >
              {metric === "cost"
                ? heroCurrentCostUnpriced
                  ? gt`Unpriced`
                  : formatUsd(merged.costUsd, locale)
                : formatTokens(merged.totalTokens, locale)}
            </p>
            {comparison && heroDelta ? (
              !baselineReady ? (
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Skeleton className="h-4 w-28" />
                  <span>{gt`Loading baseline…`}</span>
                </div>
              ) : baselineUnavailable ? (
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <UsageDeltaBadge
                    delta={heroDelta}
                    metricLabel={metric === "cost" ? gt`Cost` : gt`Tokens`}
                  />
                  <span>{gt`Baseline unavailable`}</span>
                </div>
              ) : heroDelta.state === "unpriced" ? (
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
                  <UsageDeltaBadge
                    delta={heroDelta}
                    metricLabel={metric === "cost" ? gt`Cost` : gt`Tokens`}
                  />
                  <span>
                    {gt`vs ${{
                      value:
                        heroDelta.baseline === null
                          ? gt`Unpriced`
                          : comparison.windows.isUnequalSpan
                            ? `${formatMetric(heroDelta.baseline / comparison.windows.spanDaysB)}${gt`/day`}`
                            : formatMetric(heroDelta.baseline),
                    }}`}
                  </span>
                </div>
              ) : comparison.windows.isUnequalSpan ? (
                <div className="flex flex-col gap-1 text-xs text-muted-foreground tabular-nums">
                  <span>
                    {gt`${{ current: formatMetric(heroDelta.current ?? 0) }} (${{ daysA: comparison.windows.spanDaysA }}d) vs ${{ baseline: formatMetric(heroDelta.baseline ?? 0) }} (${{ daysB: comparison.windows.spanDaysB }}d) · ${{ diff: formatSignedValue(heroDelta.delta, formatMetric) }}`}
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span>
                      {gt`${{ avgA: formatMetric(heroDelta.dailyAvgCurrent ?? 0) }}/day vs ${{ avgB: formatMetric(heroDelta.dailyAvgBaseline ?? 0) }}/day`}
                    </span>
                    <UsageDeltaBadge
                      delta={heroDelta}
                      mode="dailyAvg"
                      metricLabel={metric === "cost" ? gt`Cost` : gt`Tokens`}
                      showNewBaselineHint
                    />
                  </div>
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
                  <UsageDeltaBadge
                    delta={heroDelta}
                    metricLabel={metric === "cost" ? gt`Cost` : gt`Tokens`}
                    showNewBaselineHint
                  />
                  <span>
                    {gt`${{ diff: formatSignedValue(heroDelta.delta, formatMetric) }} vs ${{ baseline: formatMetric(heroDelta.baseline ?? 0) }}`}
                  </span>
                </div>
              )
            ) : null}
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
                {comparison && comparisonSummary && baselineReady && !baselineUnavailable
                  ? ` (${gt`${{ diff: formatSignedValue(comparisonSummary.sessions.delta, (value) => formatCount(value, locale)) }} vs ${{ baseline: formatCount(comparisonSummary.sessions.baseline ?? 0, locale) }}`})`
                  : null}
                {metric === "cost" && ` · ${gt`API estimate`}`}
              </span>
              {metric === "cost" &&
              (merged.costQuality.unpricedShare > 0 ||
                (comparison &&
                  baselineReady &&
                  comparison.mergedB.costQuality.unpricedShare > 0)) ? (
                <Popover>
                  <PopoverTrigger
                    openOnHover
                    render={<InlineButton tone="muted" />}
                    aria-label={gt`Unpriced usage details`}
                  >
                    <InfoIcon className="size-3" aria-hidden />
                  </PopoverTrigger>
                  <PopoverPopup side="top" tooltipStyle>
                    {comparison && baselineReady ? (
                      <T>
                        API estimate excludes <Var>{unpricedShare}</Var> unpriced current records (
                        <Var>
                          {formatPercent(
                            comparison.mergedB.costQuality.unpricedShare,
                            undefined,
                            locale,
                          )}
                        </Var>{" "}
                        baseline).
                      </T>
                    ) : (
                      <T>
                        API estimate excludes <Var>{unpricedShare}</Var> unpriced records.
                      </T>
                    )}
                  </PopoverPopup>
                </Popover>
              ) : null}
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
            const baselineTotals = comparison?.mergedB.providers.find(
              (entry) => entry.provider === provider,
            );
            const share = metric === "cost" ? (totals?.costShare ?? 0) : (totals?.tokenShare ?? 0);
            const providerSessions = totals?.sessions ?? 0;
            const formatted = formatCount(providerSessions, locale);
            const sessionLabel = gt`${plural(
              { count: providerSessions },
              { one: part`${{ formatted }} session`, other: part`${{ formatted }} sessions` },
            )}`;
            const providerLoading = loadingProviders.has(provider);
            const awaitingData =
              providerLoading &&
              !providersWithDataA.has(provider) &&
              !providersWithDataB.has(provider);
            const rawProviderDelta = comparisonSummary?.providers.find(
              (entry) => entry.provider === provider,
            );
            const providerDelta =
              rawProviderDelta && comparison
                ? withBaselineStatus(
                    metric === "cost" ? rawProviderDelta.cost : rawProviderDelta.tokens,
                    baselineReady,
                    baselineUnavailable,
                  )
                : null;
            const currentProviderCostUnpriced =
              (providerDelta?.state === "unpriced" && providerDelta.current === null) ||
              (totals !== undefined && isProviderCostUnknown(merged.models, provider));
            const baselineProviderCostUnpriced =
              metric === "cost" &&
              providerDelta?.state === "unpriced" &&
              providerDelta.baseline === null;
            const unpricedProviderBaselineText = baselineProviderCostUnpriced
              ? gt`Unpriced`
              : comparison && comparison.windows.isUnequalSpan
                ? `${formatMetric((metric === "cost" ? (baselineTotals?.costUsd ?? 0) : (baselineTotals?.totalTokens ?? 0)) / comparison.windows.spanDaysB)}${gt`/day`}`
                : formatMetric(
                    metric === "cost"
                      ? (baselineTotals?.costUsd ?? 0)
                      : (baselineTotals?.totalTokens ?? 0),
                  );
            return (
              <div key={provider} className="flex flex-col gap-1">
                <dl className="flex items-baseline justify-between gap-4">
                  <dt className="flex min-w-0 items-center gap-2 text-sm text-foreground">
                    <span
                      aria-hidden
                      className="size-2 shrink-0 rounded-full"
                      style={{
                        backgroundColor: REPORTING_PRESENTATION[provider].color,
                      }}
                    />
                    <ProviderMark provider={provider} className="size-4" />
                    <span className="flex min-w-0 items-baseline gap-1.5">
                      <span className="truncate">{REPORTING_PRESENTATION[provider].label}</span>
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
                      "flex shrink-0 items-center gap-1.5 text-sm font-medium text-foreground tabular-nums",
                      figureClass(providerLoading),
                    )}
                  >
                    {awaitingData
                      ? "-"
                      : metric === "cost" && currentProviderCostUnpriced
                        ? gt`Unpriced`
                        : formatMetric(
                            metric === "cost" ? (totals?.costUsd ?? 0) : (totals?.totalTokens ?? 0),
                          )}
                    {comparison && providerDelta ? (
                      !baselineReady ? (
                        <Skeleton className="h-4 w-12" />
                      ) : (
                        <UsageDeltaBadge
                          delta={providerDelta}
                          mode={providerDelta.suppressRawTotalPct ? "dailyAvg" : "total"}
                          metricLabel={REPORTING_PRESENTATION[provider].label}
                          compact
                        />
                      )
                    ) : null}
                  </dd>
                </dl>
                <p
                  className={cn(
                    "text-xs text-muted-foreground",
                    figureClass(providerLoading),
                    awaitingData && "invisible",
                  )}
                >
                  {comparison
                    ? !baselineReady
                      ? gt`Loading baseline…`
                      : baselineUnavailable
                        ? gt`Baseline: Unavailable`
                        : providerDelta?.state === "unpriced"
                          ? baselineProviderCostUnpriced || comparison.windows.isUnequalSpan
                            ? gt`vs ${{ value: unpricedProviderBaselineText }}`
                            : gt`vs ${{ baseline: unpricedProviderBaselineText }} · ${{ share: formatPercent(share, undefined, locale) }}`
                          : comparison.windows.isUnequalSpan
                            ? gt`${{ avgA: formatMetric((metric === "cost" ? (totals?.costUsd ?? 0) : (totals?.totalTokens ?? 0)) / comparison.windows.spanDaysA) }}/day vs ${{ avgB: formatMetric((metric === "cost" ? (baselineTotals?.costUsd ?? 0) : (baselineTotals?.totalTokens ?? 0)) / comparison.windows.spanDaysB) }}/day`
                            : gt`vs ${{ baseline: formatMetric(metric === "cost" ? (baselineTotals?.costUsd ?? 0) : (baselineTotals?.totalTokens ?? 0)) }} · ${{ share: formatPercent(share, undefined, locale) }}`
                    : metric === "cost"
                      ? gt`${{ share: formatPercent(share, undefined, locale) }} of cost · ${{ tokens: formatTokens(totals?.totalTokens ?? 0, locale) }} ${plural(
                          { n: Math.round(totals?.totalTokens ?? 0) },
                          {
                            one: "token",
                            other: "tokens",
                          },
                        )}`
                      : gt`${{ share: formatPercent(share, undefined, locale) }} of tokens · ${{ cost: currentProviderCostUnpriced ? gt`Unpriced` : formatUsd(totals?.costUsd ?? 0, locale) }}`}
                </p>
                {metric === "tokens" && !awaitingData && isNativeUsageProvider(provider) ? (
                  <ProviderWindowEfficiencyLines
                    provider={provider}
                    quotaHistoryByEnvironment={quotaHistoryByEnvironment}
                  />
                ) : null}
              </div>
            );
          })}
        </div>

        <div className="flex min-w-0 flex-col gap-3">
          <h2 className="text-sm font-medium text-foreground">
            {shownHourly
              ? metric === "tokens"
                ? gt`Hourly processed tokens`
                : gt`Hourly cost`
              : metric === "tokens"
                ? gt`Daily processed tokens`
                : gt`Daily cost`}
          </h2>
          <UsageProviderChart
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
            compare={
              comparison
                ? {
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
                  }
                : undefined
            }
          />
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-medium text-foreground">
          <T>Totals</T>
        </h2>
        <dl
          className={cn(
            "grid grid-cols-2 gap-x-6 gap-y-4 py-1",
            comparison ? "md:grid-cols-3 lg:grid-cols-6" : "md:grid-cols-5",
          )}
        >
          <Metric
            loading={loadingPartial}
            label={gt`Processed tokens`}
            value={formatTokens(merged.totalTokens, locale)}
            comparison={
              comparison && comparisonSummary
                ? {
                    baselineValue: formatTokens(comparison.mergedB.totalTokens, locale),
                    delta: comparisonSummary.totalTokens,
                    baselineReady,
                    baselineUnavailable,
                  }
                : undefined
            }
          />
          <Metric
            loading={loadingPartial}
            label={gt`Cached input`}
            value={formatTokens(merged.cachedInputTokens, locale)}
            comparison={
              comparison && comparisonSummary
                ? {
                    baselineValue: formatTokens(comparison.mergedB.cachedInputTokens, locale),
                    delta: comparisonSummary.cachedInputTokens,
                    baselineReady,
                    baselineUnavailable,
                  }
                : undefined
            }
          />
          <Metric
            loading={loadingPartial}
            label={gt`Uncached input`}
            value={formatTokens(merged.uncachedInputTokens, locale)}
            comparison={
              comparison && comparisonSummary
                ? {
                    baselineValue: formatTokens(comparison.mergedB.uncachedInputTokens, locale),
                    delta: comparisonSummary.uncachedInputTokens,
                    baselineReady,
                    baselineUnavailable,
                  }
                : undefined
            }
          />
          <Metric
            loading={loadingPartial}
            label={gt({ context: "output tokens" })`Output`}
            value={formatTokens(merged.outputTokens, locale)}
            comparison={
              comparison && comparisonSummary
                ? {
                    baselineValue: formatTokens(comparison.mergedB.outputTokens, locale),
                    delta: comparisonSummary.outputTokens,
                    baselineReady,
                    baselineUnavailable,
                  }
                : undefined
            }
          />
          <Metric
            loading={loadingPartial}
            label={gt`Cache savings`}
            value={
              cacheSavingsCurrentUnpriced
                ? gt`Unpriced`
                : formatCacheSavings(merged.costQuality, m, locale)
            }
            comparison={
              comparison && comparisonSummary
                ? {
                    baselineValue: cacheSavingsBaselineUnpriced
                      ? gt`Unpriced`
                      : formatCacheSavings(comparison.mergedB.costQuality, m, locale),
                    delta: comparisonSummary.cacheSavingsUsd,
                    baselineReady,
                    baselineUnavailable,
                  }
                : undefined
            }
          />
          {comparisonSummary ? (
            <Metric
              loading={loadingPartial}
              label={gt`Cache hit`}
              value={
                cacheHitCurrent === null
                  ? "-"
                  : formatPercent(cacheHitCurrent / 100, undefined, locale)
              }
              comparison={{
                baselineValue:
                  cacheHitBaseline === null
                    ? "-"
                    : formatPercent(cacheHitBaseline / 100, undefined, locale),
                delta: comparisonSummary.cacheHitRatePercent,
                baselineReady,
                baselineUnavailable,
              }}
            />
          ) : null}
        </dl>
      </section>

      {merged.totalTokens > 0 ? (
        <section
          className={cn("grid gap-x-12 gap-y-8 lg:grid-cols-2", figureClass(loadingPartial))}
        >
          {metric === "tokens" ? (
            <UsageShareBar
              label={gt`Tokens by type`}
              segments={tokenTypeSegments(merged)}
              format={(value) => formatTokens(value, locale)}
            />
          ) : (
            <>
              <UsageShareBar
                label={gt`Cost by type`}
                segments={costTypeSegments(merged.categoryCost)}
                format={(value: number) => formatUsd(value, locale)}
              />
              {merged.speedCost.fast + merged.speedCost.ultrafast > 0 ? (
                <UsageShareBar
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
              if (value === "model" || value === "time") setBreakdown(value);
            }}
          >
            {(
              [
                { value: "model", label: gt`Model` },
                { value: "time", label: shownHourly ? gt`Hour` : gt`Day` },
              ] as const
            ).map((option) => (
              <Toggle key={option.value} value={option.value}>
                {option.label}
              </Toggle>
            ))}
          </ToggleGroup>
        </div>

        {breakdown === "model" ? (
          comparison && comparisonSummary ? (
            <div
              className="overflow-x-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              role="region"
              aria-label={gt`Usage comparison by model`}
              tabIndex={0}
            >
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-right text-xs text-muted-foreground">
                    <th className="py-2 pr-3 pl-2 text-left font-normal">#</th>
                    <th className="w-full py-2 text-left font-normal">
                      <T>Model</T>
                    </th>
                    <th className="py-2 pl-4 font-normal">
                      <T>Cost</T>
                    </th>
                    <th className="hidden py-2 pl-4 font-normal sm:table-cell">
                      <T context="column heading, percentage share">Share</T>
                    </th>
                    <th className="py-2 pl-4 font-normal">
                      <T>Tokens</T>
                    </th>
                    <th className="py-2 pl-4 font-normal">
                      <T>Baseline</T>
                    </th>
                    <th className={cn("py-2 pl-4 font-normal", metric !== "tokens" && "pr-2")}>
                      <T>Delta</T>
                    </th>
                    {metric === "tokens" ? (
                      <th className="py-2 pr-2 pl-4 font-normal">
                        {quotaEfficiencyScale === "per_100_percent" ? (
                          <T>Tokens / 100%</T>
                        ) : (
                          <T>Tokens / 1%</T>
                        )}
                      </th>
                    ) : null}
                  </tr>
                </thead>
                <tbody>
                  {compareModels.length === 0 ? (
                    <tr>
                      <td
                        colSpan={metric === "tokens" ? 8 : 7}
                        className="py-6 text-center text-muted-foreground"
                      >
                        <T>No activity in either window.</T>
                      </td>
                    </tr>
                  ) : (
                    compareModels.map((entry, index) => {
                      const key = `${entry.provider}:${entry.model}`;
                      const cur = entry.current;
                      const base = entry.baseline;
                      const currentVal =
                        metric === "tokens" ? (cur?.totalTokens ?? 0) : (cur?.costUsd ?? 0);
                      const hasBar = currentVal > 0 && compareModelsPeak > 0;
                      const curShare = cur ? modelShare(cur, metric) : 0;
                      const baseShare = base ? modelShare(base, metric) : 0;
                      const shareDelta =
                        curShare !== null && baseShare !== null
                          ? withBaselineStatus(
                              computeMetricDelta(curShare * 100, baseShare * 100, "percent"),
                              baselineReady,
                              baselineUnavailable,
                            )
                          : null;
                      const activeDelta = withBaselineStatus(
                        metric === "tokens" ? entry.tokens : entry.cost,
                        baselineReady,
                        baselineUnavailable,
                      );
                      const rowFigures = figureClass(loadingProviders.has(entry.provider));
                      const currentCostUnknown = cur !== null && isModelCostUnknown(cur);
                      const baselineCostUnknown = base !== null && isModelCostUnknown(base);
                      return (
                        <tr
                          key={key}
                          className="relative border-b border-border/50 text-right whitespace-nowrap text-muted-foreground tabular-nums transition-colors hover:bg-muted/50 has-focus-visible:bg-muted/50"
                        >
                          <td className="py-2.5 pr-3 pl-2 text-left text-xs">{index + 1}</td>
                          <td className="py-2.5 text-left whitespace-normal">
                            <button
                              type="button"
                              onClick={() => onSelectModel(key)}
                              className={cn(
                                "flex items-center gap-2 text-left text-foreground outline-none after:absolute after:inset-0",
                                !hasBar && "py-1",
                              )}
                            >
                              <ProviderMark provider={entry.provider} className="size-3.5" />
                              {entry.model}
                            </button>
                            {hasBar ? (
                              <div aria-hidden className={cn("mt-1.5 h-0.5 max-w-48", rowFigures)}>
                                <div
                                  className="h-full rounded-full"
                                  style={{
                                    width: `max(0.5rem, ${(currentVal / compareModelsPeak) * 100}%)`,
                                    backgroundColor: REPORTING_PRESENTATION[entry.provider].color,
                                  }}
                                />
                              </div>
                            ) : null}
                          </td>
                          <td className={cn("py-2.5 pl-4 text-foreground", rowFigures)}>
                            {currentCostUnknown ? (
                              <span className="text-muted-foreground">
                                <T>Unpriced</T>
                              </span>
                            ) : (
                              formatUsd(cur?.costUsd ?? 0, locale)
                            )}
                          </td>
                          <td className={cn("hidden py-2.5 pl-4 sm:table-cell", rowFigures)}>
                            {curShare === null ? (
                              ""
                            ) : (
                              <span className="inline-flex items-center gap-1.5">
                                <span>{formatPercent(curShare, undefined, locale)}</span>
                                {shareDelta && baselineReady && !baselineUnavailable ? (
                                  <UsageDeltaBadge delta={shareDelta} compact />
                                ) : null}
                              </span>
                            )}
                          </td>
                          <td className={cn("py-2.5 pl-4", rowFigures)}>
                            {formatTokens(cur?.totalTokens ?? 0, locale)}
                          </td>
                          <td className={cn("py-2.5 pl-4", rowFigures)}>
                            {!baselineReady ? (
                              <Skeleton className="ms-auto h-4 w-16" />
                            ) : baselineUnavailable ? (
                              gt`Unavailable`
                            ) : metric === "cost" && baselineCostUnknown ? (
                              gt`Unpriced`
                            ) : metric === "cost" ? (
                              formatUsd(base?.costUsd ?? 0, locale)
                            ) : (
                              formatTokens(base?.totalTokens ?? 0, locale)
                            )}
                          </td>
                          <td
                            className={cn("py-2.5 pl-4", metric !== "tokens" && "pr-2", rowFigures)}
                          >
                            {!baselineReady ? (
                              <Skeleton className="ms-auto h-4 w-14" />
                            ) : (
                              <span className="inline-flex items-center justify-end gap-1.5">
                                {baselineReady &&
                                !baselineUnavailable &&
                                activeDelta.state !== "unpriced" ? (
                                  <span className="text-xs text-muted-foreground">
                                    {formatSignedValue(
                                      activeDelta.suppressRawTotalPct
                                        ? activeDelta.dailyAvgDelta
                                        : activeDelta.delta,
                                      formatMetric,
                                    )}
                                  </span>
                                ) : null}
                                <UsageDeltaBadge
                                  delta={activeDelta}
                                  mode={activeDelta.suppressRawTotalPct ? "dailyAvg" : "total"}
                                  metricLabel={entry.model}
                                  compact
                                />
                              </span>
                            )}
                          </td>
                          {metric === "tokens" ? (
                            <td className={cn("py-2.5 pr-2 pl-4 text-right", rowFigures)}>
                              {isNativeUsageProvider(entry.provider) ? (
                                <ModelEfficiencyComparisonCell
                                  provider={entry.provider}
                                  model={entry.model}
                                  quotaHistoryA={quotaHistoryByEnvironment}
                                  quotaHistoryB={quotaHistoryBByEnvironment}
                                  pendingA={quotaHistoryPending}
                                  pendingB={quotaHistoryBPending}
                                  baselineReady={baselineReady}
                                  baselineUnavailable={baselineUnavailable}
                                />
                              ) : (
                                "-"
                              )}
                            </td>
                          ) : null}
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="overflow-x-auto">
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
                    <th className={cn("py-2 pl-6 font-normal", metric !== "tokens" && "pr-2")}>
                      <T>Tokens</T>
                    </th>
                    {metric === "tokens" ? (
                      <th className="py-2 pr-2 pl-6 font-normal">
                        {quotaEfficiencyScale === "per_100_percent" ? (
                          <T>Tokens / 100%</T>
                        ) : (
                          <T>Tokens / 1%</T>
                        )}
                      </th>
                    ) : null}
                  </tr>
                </thead>
                <tbody>
                  {breakdownModels.length === 0 ? (
                    <tr>
                      <td
                        colSpan={metric === "tokens" ? 6 : 5}
                        className="py-6 text-center text-muted-foreground"
                      >
                        <T>No activity in this window.</T>
                      </td>
                    </tr>
                  ) : (
                    breakdownModels.map((model, index) => {
                      const key = `${model.provider}:${model.model}`;
                      const value = metric === "tokens" ? model.totalTokens : model.costUsd;
                      const hasBar = value > 0 && breakdownPeak > 0;
                      const share = modelShare(model, metric === "tokens" ? "tokens" : "cost");
                      const rowFigures = figureClass(loadingProviders.has(model.provider));
                      return (
                        <tr
                          key={key}
                          className="relative border-b border-border/50 text-right whitespace-nowrap text-muted-foreground tabular-nums transition-colors hover:bg-muted/50 has-focus-visible:bg-muted/50"
                        >
                          <td className="py-2.5 pr-3 pl-2 text-left text-xs">{index + 1}</td>
                          <td className="py-2.5 text-left whitespace-normal">
                            <button
                              type="button"
                              onClick={() => onSelectModel(key)}
                              className={cn(
                                "flex items-center gap-2 text-left text-foreground outline-none after:absolute after:inset-0",
                                !hasBar && "py-1",
                              )}
                            >
                              <ProviderMark provider={model.provider} className="size-3.5" />
                              {model.model}
                            </button>
                            {hasBar ? (
                              <div aria-hidden className={cn("mt-1.5 h-0.5 max-w-48", rowFigures)}>
                                <div
                                  className="h-full rounded-full"
                                  style={{
                                    width: `max(0.5rem, ${(value / breakdownPeak) * 100}%)`,
                                    backgroundColor: REPORTING_PRESENTATION[model.provider].color,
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
                              formatUsd(model.costUsd, locale)
                            )}
                          </td>
                          <td className={cn("hidden py-2.5 pl-6 sm:table-cell", rowFigures)}>
                            {share === null ? "" : formatPercent(share, undefined, locale)}
                          </td>
                          <td
                            className={cn("py-2.5 pl-6", metric !== "tokens" && "pr-2", rowFigures)}
                          >
                            {formatTokens(model.totalTokens, locale)}
                          </td>
                          {metric === "tokens" ? (
                            <td className={cn("py-2.5 pr-2 pl-6 text-right", rowFigures)}>
                              {isNativeUsageProvider(model.provider) ? (
                                <ModelEfficiencyCell
                                  provider={model.provider}
                                  model={model.model}
                                  quotaHistoryByEnvironment={quotaHistoryByEnvironment}
                                  isPending={quotaHistoryPending}
                                />
                              ) : (
                                "-"
                              )}
                            </td>
                          ) : null}
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          )
        ) : comparison ? (
          <div
            className="overflow-x-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            role="region"
            aria-label={gt`Usage comparison by time`}
            tabIndex={0}
          >
            <table className="w-full text-sm whitespace-nowrap">
              <thead>
                <tr className="border-b border-border text-left text-xs text-muted-foreground">
                  <th className="py-2 pl-2 font-normal">
                    <T>Period A</T>
                  </th>
                  <th className="py-2 pl-4 text-right font-normal">
                    {metric === "tokens" ? gt`Current (Tokens)` : gt`Current (USD)`}
                  </th>
                  <th className="py-2 pl-6 font-normal">
                    <T>Period B</T>
                  </th>
                  <th className="py-2 pl-4 text-right font-normal">
                    {metric === "tokens" ? gt`Baseline (Tokens)` : gt`Baseline (USD)`}
                  </th>
                  <th className="py-2 pr-2 pl-4 text-right font-normal">
                    <T>Delta</T>
                  </th>
                </tr>
              </thead>
              <tbody>
                {alignedSlotIndices.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-6 text-center text-muted-foreground">
                      <T>No activity in either window.</T>
                    </td>
                  </tr>
                ) : (
                  alignedSlotIndices.map((index) => {
                    const periodA = periodsA[index];
                    const periodB = periodsB[index];
                    const entryA = periodA !== undefined ? byPeriodA.get(periodA) : undefined;
                    const entryB =
                      baselineReady && !baselineUnavailable && periodB !== undefined
                        ? byPeriodB.get(periodB)
                        : undefined;
                    const valA =
                      periodA !== undefined
                        ? metric === "tokens"
                          ? (entryA?.totalTokens ?? 0)
                          : (entryA?.costUsd ?? 0)
                        : null;
                    const valB =
                      baselineReady && !baselineUnavailable && periodB !== undefined
                        ? metric === "tokens"
                          ? (entryB?.totalTokens ?? 0)
                          : (entryB?.costUsd ?? 0)
                        : null;
                    const slotAUnpriced =
                      metric === "cost" && currentAllUnpriced && (entryA?.totalTokens ?? 0) > 0;
                    const slotBUnpriced =
                      metric === "cost" && baselineAllUnpriced && (entryB?.totalTokens ?? 0) > 0;
                    const rowDelta =
                      valA !== null && valB !== null
                        ? computeMetricDelta(
                            valA,
                            valB,
                            metric === "tokens" ? "tokens" : "currency",
                            {
                              currentUnpriced: slotAUnpriced,
                              baselineUnpriced: slotBUnpriced,
                            },
                          )
                        : null;
                    const formatSlotLabel = (
                      period: string | undefined,
                      allPeriods: readonly string[],
                      tz: string,
                    ) => {
                      if (period === undefined) return "-";
                      return shownHourly
                        ? breakdownHourLabel(period, allPeriods, tz, hour12, locale)
                        : formatDayShort(period, locale);
                    };
                    return (
                      <tr
                        key={`${periodA ?? `missing-a-${index}`}:${periodB ?? `missing-b-${index}`}`}
                        className="border-b border-border/50 transition-colors hover:bg-muted/50"
                      >
                        <td className="py-2 pl-2 text-foreground">
                          {formatSlotLabel(periodA, periodsA, shownWindow.timeZone)}
                        </td>
                        <td
                          className={cn(
                            "py-2 pl-4 text-right text-foreground tabular-nums",
                            figureClass(loadingPartial),
                          )}
                        >
                          {valA !== null
                            ? slotAUnpriced
                              ? gt`Unpriced`
                              : formatMetric(valA)
                            : "-"}
                        </td>
                        <td className="py-2 pl-6 text-muted-foreground">
                          {formatSlotLabel(periodB, periodsB, comparison.shownWindowB.timeZone)}
                        </td>
                        <td
                          className={cn(
                            "py-2 pl-4 text-right text-muted-foreground tabular-nums",
                            figureClass(loadingPartial),
                          )}
                        >
                          {!baselineReady ? (
                            <Skeleton className="ms-auto h-4 w-16" />
                          ) : baselineUnavailable ? (
                            gt`Unavailable`
                          ) : valB !== null ? (
                            slotBUnpriced ? (
                              gt`Unpriced`
                            ) : (
                              formatMetric(valB)
                            )
                          ) : (
                            "-"
                          )}
                        </td>
                        <td className="py-2 pr-2 pl-4 text-right tabular-nums">
                          {!baselineReady ? (
                            <Skeleton className="ms-auto h-4 w-14" />
                          ) : baselineUnavailable ? (
                            <span className="text-xs text-muted-foreground">{gt`Unavailable`}</span>
                          ) : rowDelta === null ? (
                            <span className="text-muted-foreground">-</span>
                          ) : (
                            <span className="inline-flex items-center justify-end gap-1.5">
                              <span className="text-xs text-muted-foreground">
                                {formatSignedValue(rowDelta.delta, formatMetric)}
                              </span>
                              <UsageDeltaBadge delta={rowDelta} compact />
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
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
                      {REPORTING_PRESENTATION[provider].label}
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
                      key={"hourStart" in period ? period.hourStart : period.day}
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

function figureClass(loading: boolean) {
  return cn("transition-opacity", loading && "opacity-40 delay-150");
}

function Metric({
  label,
  value,
  loading,
  comparison,
}: {
  readonly label: string;
  readonly value: string;
  readonly loading: boolean;
  readonly comparison?:
    | {
        readonly baselineValue: string;
        readonly delta: UsageMetricDelta;
        readonly baselineReady: boolean;
        readonly baselineUnavailable: boolean;
      }
    | undefined;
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
      {comparison ? (
        !comparison.baselineReady ? (
          <Skeleton className="h-3.5 w-16" />
        ) : comparison.baselineUnavailable ? (
          <span className="text-2xs text-muted-foreground">{gt`Unavailable`}</span>
        ) : (
          <div className="flex flex-wrap items-center gap-1 text-2xs text-muted-foreground tabular-nums">
            <span>{gt`vs ${{ value: comparison.baselineValue }}`}</span>
            <UsageDeltaBadge
              delta={comparison.delta}
              metricLabel={label}
              mode={comparison.delta.suppressRawTotalPct ? "dailyAvg" : "total"}
              compact
            />
          </div>
        )
      ) : null}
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
              <span className="truncate">{REPORTING_PRESENTATION[provider].label}</span>
            </span>
          </MenuCheckboxItem>
        ))}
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
