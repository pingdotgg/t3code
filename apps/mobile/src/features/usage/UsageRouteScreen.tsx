import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { ChatGptUsageSummary } from "./ChatGptUsageSummary";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import {
  EnvironmentId,
  USAGE_CONTRACT_VERSION,
  type UsageProviderKind,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import {
  usagePresetWindow,
  usageShownWindow,
  type UsagePeriodSelection,
} from "@t3tools/shared/usagePeriods";
import { useAtomValue } from "@effect/atom-react";
import { usageHistoryStart } from "../../state/UsageArchiveCoordinator";
import { UsagePeriodControls } from "./UsagePeriodControls";
import { type RouteProp, useIsFocused, useRoute } from "@react-navigation/native";
import { toggleUsageProvider } from "@t3tools/client-runtime/state/usage";
import {
  updatingProvidersLabel,
  usageEnvironmentProgress,
  usageProgress,
} from "@t3tools/client-runtime/state/usage-progress";
import {
  isCompatibleUsageContractVersion,
  isModelCostUnknown,
  usageModelFamilies,
  usageModelShares,
  splitOutputTokens,
  type DailyTotals,
  type HourlyTotals,
  type MergedUsage,
  type ModelFamily,
  type ModelTotals,
  type ProviderTotals,
} from "@t3tools/shared/usageMerge";
import {
  enumerateDays,
  enumerateHourStarts,
  formatCount,
  formatPercent,
  formatTokens,
  formatUsd,
} from "@t3tools/shared/usageFormat";
import { formatUsageContractMismatch, usageSourceMessages } from "@t3tools/shared/usageFormatCopy";
import {
  msg,
  T,
  useGT,
  useLocale,
  useMessages,
  Var,
  plural,
  part,
  type Msg,
} from "gt-react-native";
import { use, useRef, useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { RefreshControl } from "../../components/ui/RefreshControl";
import Animated, { FadeIn, ReduceMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ProviderIcon } from "../../components/ProviderIcon";
import { SymbolView } from "../../components/ui/AppSymbol";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { useReduceMotionEnabled } from "../../lib/appState";
import { AppText as Text } from "../../components/ui/AppText";
import { useWorkspaceSettledContentWidth } from "../layout/workspace-content-width";
import { cn } from "../../lib/cn";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import type { MessageResolver } from "../../i18n/messages";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { useUsage, type EnvironmentUsageStatus } from "../../state/usage";
import { SettingsSection } from "../settings/components/SettingsSection";
import { usageAxisDayLabel, usageAxisHourLabel } from "./usageAxisLabels";
import { CumulativeChart } from "./UsageCumulativeChart";
import { UsageModelShareBar, type ModelShareRow } from "./UsageModelShareBar";
import { UsageAccessCard, type UsageAccessPrompt } from "./UsageAccessCard";
import { UsageDailyChart } from "./UsageDailyChart";
import { toggleUsageEnvironment } from "./usageEnvironmentSelection";
import { useRefreshLimits } from "./UsageLimitsSection";
import { UsageLimitsSection } from "./UsageLimitsPooled";
import type { UsageChartMetric } from "./usageChartData";
import {
  PROVIDER_LABEL,
  PROVIDER_ORDER,
  useProviderColors,
  useUsageMixColors,
} from "./usageProviders";

const VIEW_OPTIONS = [
  { value: "cost", label: msg`API cost` },
  { value: "tokens", label: msg({ context: "usage view tab" })`Tokens` },
] as const satisfies readonly { value: UsageChartMetric; label: string | Msg }[];

const WINDOW_OPTIONS = [
  {
    value: 1,
    label: msg({ context: "short label for the past 24 hours" })`24h`,
    accessibilityLabel: msg("Past 24 hours"),
  },
  {
    value: 7,
    label: msg({ context: "short label for the past 7 days" })`7d`,
    accessibilityLabel: msg("Past 7 days"),
  },
  {
    value: 30,
    label: msg({ context: "short label for the past 30 days" })`30d`,
    accessibilityLabel: msg("Past 30 days"),
  },
  {
    value: 90,
    label: msg({ context: "short label for the past 90 days" })`90d`,
    accessibilityLabel: msg("Past 90 days"),
  },
] as const;

const CHART_HEIGHT = 156;
const WIDE_CHART_HEIGHT = 260;
// Below this the page keeps the phone's single column.
const WIDE_WIDTH = 600;
const MAX_CONTENT_WIDTH = 1080;
const providerLabel = (provider: UsageProviderKind) => PROVIDER_LABEL[provider];
// The charts key each period by `day`.
const hoursAsDays = (hours: readonly HourlyTotals[]): readonly DailyTotals[] =>
  hours.map((hour) => ({ ...hour, day: hour.hourStart }));

export function UsageRouteScreen(props: {
  readonly workspace?: boolean;
  readonly headerTrailing?: ReactNode;
}) {
  const route = useRoute<RouteProp<{ Usage: { tab?: string } | undefined }, "Usage">>();
  return (
    <UsageScreen
      workspace={props.workspace}
      headerTrailing={props.headerTrailing}
      tabParam={route.params?.tab}
    />
  );
}

function UsageScreen(props: {
  readonly workspace?: boolean;
  readonly headerTrailing?: ReactNode;
  readonly tabParam: string | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const [metric, setMetric] = useState<UsageChartMetric>("cost");
  const viewOptions = VIEW_OPTIONS.map((option) => ({ ...option, label: m(option.label) }));
  const windowOptions = WINDOW_OPTIONS.map((option) => ({
    ...option,
    label: m(option.label),
    accessibilityLabel: m(option.accessibilityLabel),
  }));
  const insets = useSafeAreaInsets();
  const headerOnly = use(NativeWorkspaceTabActivityContext)?.headerOnly === true;
  const [entry, setEntry] = useState(() => ({
    tab: props.tabParam,
    section: props.tabParam === "limits" ? ("limits" as const) : ("calculation" as const),
  }));
  if (entry.tab !== props.tabParam) {
    setEntry({
      tab: props.tabParam,
      section: props.tabParam === "limits" ? "limits" : "calculation",
    });
  }
  const showingLimits = entry.section === "limits";
  const [measuredWidth, setWidth] = useState(0);
  // A workspace pane knows its width in the render that resizes it; measuring lags a frame.
  const width = useWorkspaceSettledContentWidth() ?? measuredWidth;
  const wide = width >= WIDE_WIDTH;
  const [windowSelection, setWindowSelection] = useState<{
    period: UsagePeriodSelection;
    window: UsageSummaryInput;
  }>(() => ({
    period: 30,
    window: usagePresetWindow(30),
  }));
  const range = windowSelection.window;
  // Long and custom ranges read the saved archive, which keeps usage after transcripts are gone.
  const archived = !showingLimits && typeof windowSelection.period !== "number";
  const window = archived ? { ...range, savedHistory: true } : range;
  const isPast24Hours = window.resolution === "hour";
  const [selectedEnvironmentIds, setSelectedEnvironmentIds] =
    useState<ReadonlySet<EnvironmentId> | null>(null);
  const [hiddenProviders, setHiddenProviders] = useState<ReadonlySet<UsageProviderKind>>(
    () => new Set(),
  );
  const { merged, environments, selectedEnvironments, isPending, refresh } = useUsage(
    window,
    selectedEnvironmentIds,
    hiddenProviders,
    !headerOnly,
  );
  const firstDay = useAtomValue(usageHistoryStart(archived, selectedEnvironmentIds));
  const trimWindow = <W extends UsageSummaryInput>(next: W) =>
    usageShownWindow(next, firstDay, merged.daily[0]?.day);
  const shownWindow = trimWindow(window);
  const isFocused = useIsFocused();
  const limits = useRefreshLimits(
    selectedEnvironmentIds,
    isFocused && showingLimits && !headerOnly,
  );
  const sourceMessages = usageSourceMessages(
    selectedEnvironments.flatMap((environment) => environment.summary?.sources ?? []),
    m,
  );
  const canReadDiagnostics = selectedEnvironments.some(
    (environment) => environment.canReadDiagnostics,
  );
  const accessPrompts: UsageAccessPrompt[] = selectedEnvironments.flatMap((environment) =>
    environment.accessRequests.map((request) => ({
      ...request,
      environmentId: environment.environmentId,
      environmentLabel: environment.label,
    })),
  );

  const days = enumerateDays(shownWindow.sinceDay, shownWindow.untilDay);
  const chartDays =
    isPast24Hours && window.sinceTime !== undefined && window.untilTime !== undefined
      ? enumerateHourStarts(window.sinceTime, window.untilTime)
      : days;
  const chartTotals = isPast24Hours ? hoursAsDays(merged.hourly) : merged.daily;

  const [refreshingUsage, setRefreshingUsage] = useState(false);
  const refreshingRef = useRef(false);
  const progress = usageProgress(
    selectedEnvironments,
    {
      refreshing: refreshingUsage,
      providerLabel,
    },
    m,
  );
  const selectPreset = (period: Exclude<UsagePeriodSelection, "custom">) =>
    setWindowSelection({ period, window: usagePresetWindow(period) });
  const selectRange = (window: UsageSummaryInput) =>
    setWindowSelection({ period: "custom", window });
  const refreshWindow = () => {
    if (refreshingRef.current) return;
    const { period } = windowSelection;
    const nextWindow = period === "custom" ? range : usagePresetWindow(period);
    if (
      nextWindow.sinceDay !== window.sinceDay ||
      nextWindow.untilDay !== window.untilDay ||
      nextWindow.sinceTime !== window.sinceTime ||
      nextWindow.untilTime !== window.untilTime
    ) {
      setWindowSelection({ period, window: nextWindow });
    }
    refreshingRef.current = true;
    setRefreshingUsage(true);
    void refresh(archived ? { ...nextWindow, savedHistory: true } : nextWindow).finally(() => {
      refreshingRef.current = false;
      setRefreshingUsage(false);
    });
  };

  const chart = {
    merged,
    days: chartDays,
    daily: chartTotals,
    metric,
    sinceDay: shownWindow.sinceDay,
    untilDay: shownWindow.untilDay,
    isPast24Hours,
    timeZone: window.timeZone,
  };

  const showEnvironmentFilter = environments.length > 0 || selectedEnvironmentIds !== null;
  const providerGroup = {
    id: "providers",
    title: gt`Providers`,
    items: [null, ...PROVIDER_ORDER].map((provider) => ({
      id: `provider:${provider ?? "all"}`,
      title: provider === null ? gt`All providers` : PROVIDER_LABEL[provider],
      selected: provider === null ? hiddenProviders.size === 0 : !hiddenProviders.has(provider),
      onPress: () => setHiddenProviders((hidden) => toggleUsageProvider(hidden, provider)),
    })),
  };
  const filterMenu = {
    title: showingLimits ? gt`Filter usage environments` : gt`Filters`,
    icon:
      selectedEnvironmentIds === null && (showingLimits || hiddenProviders.size === 0)
        ? ("line.3.horizontal.decrease" as const)
        : ("line.3.horizontal.decrease.circle.fill" as const),
    items: [
      {
        id: "all",
        title: gt`All environments`,
        selected: selectedEnvironmentIds === null,
        onPress: () => setSelectedEnvironmentIds(null),
      },
      ...environments.map((environment) => ({
        id: `environment:${environment.environmentId}`,
        title: environment.label,
        subtitle: usageEnvironmentStatus(environment, refreshingUsage, m),
        selected:
          selectedEnvironmentIds === null || selectedEnvironmentIds.has(environment.environmentId),
        onPress: () =>
          setSelectedEnvironmentIds((selected) =>
            toggleUsageEnvironment(selected, environments, environment.environmentId),
          ),
      })),
      ...(showingLimits ? [] : [providerGroup]),
    ],
  };

  return (
    <SettingsScreen
      title={gt({ context: "screen title" })`Usage`}
      menus={showEnvironmentFilter ? [filterMenu] : undefined}
      trailing={props.headerTrailing}
      workspaceRoot={props.workspace}
    >
      {headerOnly ? null : (
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          showsVerticalScrollIndicator={false}
          className="flex-1"
          contentContainerClassName="px-5 pt-4"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
          onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
          refreshControl={
            showingLimits || canReadDiagnostics ? (
              <RefreshControl
                refreshing={showingLimits ? limits.refreshing : refreshingUsage}
                onRefresh={showingLimits ? () => void limits.refresh() : refreshWindow}
              />
            ) : undefined
          }
        >
          <View className="w-full gap-4 self-center" style={{ maxWidth: MAX_CONTENT_WIDTH }}>
            <SegmentedControl
              options={[
                { value: "calculation", label: gt`Usage calculation` },
                {
                  value: "limits",
                  label: gt({ context: "usage view tab, subscription limits" })`Limits`,
                },
              ]}
              selected={entry.section}
              onSelect={(section) => setEntry({ tab: props.tabParam, section })}
              role="tab"
            />
            {!showingLimits && (
              <>
                <SegmentedControl options={viewOptions} selected={metric} onSelect={setMetric} />
                <UsagePeriodControls
                  window={trimWindow(range)}
                  period={windowSelection.period}
                  options={windowOptions}
                  firstDay={firstDay}
                  selectPreset={selectPreset}
                  selectRange={selectRange}
                />
              </>
            )}
            <Animated.View
              key={showingLimits ? "limits" : "usage"}
              entering={FadeIn.duration(160).reduceMotion(ReduceMotion.System)}
              className="gap-4"
            >
              {accessPrompts.length > 0 ? (
                <UsageAccessCard prompts={accessPrompts} />
              ) : showingLimits ? (
                <UsageLimitsSection
                  now={limits.now}
                  failedLabels={limits.failedLabels}
                  selectedEnvironmentIds={selectedEnvironmentIds}
                  wide={wide}
                />
              ) : (
                <>
                  {hiddenProviders.has("codex") ? null : (
                    <ChatGptUsageSummary selectedEnvironmentIds={selectedEnvironmentIds} />
                  )}
                  {merged.duplicateSources.length > 0 ? (
                    <Text className="text-sm text-foreground-muted">
                      <T>
                        Counted once across environments sharing a transcript directory:{" "}
                        <Var>{merged.duplicateSources.join(", ")}</Var>
                      </T>
                    </Text>
                  ) : null}
                  {isPending ? (
                    <Text className="py-16 text-center text-base text-foreground-muted">
                      <T>Scanning provider transcripts…</T>
                    </Text>
                  ) : selectedEnvironments.length === 0 ? (
                    <Text className="py-16 text-center text-base text-foreground-muted">
                      {environments.length === 0
                        ? gt`Connect an environment to see usage.`
                        : gt`Select an environment to see usage.`}
                    </Text>
                  ) : !canReadDiagnostics ? (
                    <View className="gap-2 py-16">
                      {selectedEnvironments.map((environment) => (
                        <Text
                          key={environment.environmentId}
                          className="text-center text-base text-foreground-muted"
                        >
                          {selectedEnvironments.length > 1 ? `${environment.label}: ` : null}
                          {environment.error}
                        </Text>
                      ))}
                    </View>
                  ) : hiddenProviders.size > 0 &&
                    merged.providers.length === 0 &&
                    sourceMessages.length === 0 &&
                    progress.label === null ? (
                    <Text className="py-16 text-center text-base text-foreground-muted">
                      <T>No activity matches these filters.</T>
                    </Text>
                  ) : (
                    <>
                      {sourceMessages.map((message) => (
                        <Text key={message} className="text-sm text-foreground-muted">
                          {message}
                        </Text>
                      ))}
                      <UsageUpdating dimmed={progress.dimmed} label={progress.label}>
                        {wide ? (
                          <View className="flex-row gap-6">
                            <View className="w-72 gap-4 rounded-[24px] border-continuous bg-grouped-card p-4">
                              <UsageSummary merged={merged} metric={metric} />
                              <UsageRows entries={merged.providers} metric={metric} />
                            </View>
                            <View className="min-w-0 flex-1">
                              <ChartCard
                                {...chart}
                                height={WIDE_CHART_HEIGHT}
                                fill
                                title={
                                  isPast24Hours
                                    ? metric === "cost"
                                      ? gt`Hourly cost`
                                      : gt`Hourly processed tokens`
                                    : metric === "cost"
                                      ? gt`Daily cost`
                                      : gt`Daily processed tokens`
                                }
                              />
                            </View>
                          </View>
                        ) : (
                          <ChartCard {...chart} height={CHART_HEIGHT} />
                        )}
                        <TotalsSection
                          merged={merged}
                          isPast24Hours={isPast24Hours}
                          columns={width >= 900 ? 6 : wide ? 3 : 2}
                        />
                        <BreakdownSection merged={merged} metric={metric} wide={wide} />
                        {merged.models.length > 0 ? (
                          <ModelSection merged={merged} metric={metric} wide={wide} />
                        ) : null}
                      </UsageUpdating>
                    </>
                  )}
                </>
              )}
            </Animated.View>
          </View>
        </ScrollView>
      )}
    </SettingsScreen>
  );
}

function UsageUpdating({
  dimmed,
  label,
  children,
}: {
  readonly dimmed: boolean;
  readonly label: string | null;
  readonly children: ReactNode;
}) {
  const reduceMotion = useReduceMotionEnabled();
  // The delay keeps a quick refresh from flashing the content.
  const dimStyle = {
    opacity: dimmed ? 0.5 : 1,
    transitionProperty: "opacity",
    transitionDuration: reduceMotion ? 0 : 150,
    transitionDelay: dimmed ? 150 : 0,
  } as const;

  return (
    <View>
      <Animated.View style={dimStyle} className="gap-6" accessibilityState={{ busy: dimmed }}>
        {children}
      </Animated.View>
      {label !== null ? (
        <Animated.View
          entering={FadeIn.delay(150).duration(150).reduceMotion(ReduceMotion.System)}
          accessibilityLiveRegion="polite"
          pointerEvents="none"
          className="absolute right-4 top-4 h-5 max-w-[55%] flex-row items-center gap-1.5"
        >
          <AppActivityIndicator size="small" colorClassName="accent-adaptive-sky-600-400" />
          <Text className="shrink text-sm text-adaptive-sky-600-400" numberOfLines={1}>
            {label}
          </Text>
        </Animated.View>
      ) : null}
    </View>
  );
}

function ChartCard(props: {
  readonly merged: MergedUsage;
  readonly days: readonly string[];
  readonly daily: readonly DailyTotals[];
  readonly metric: UsageChartMetric;
  readonly sinceDay: string;
  readonly untilDay: string;
  readonly isPast24Hours: boolean;
  readonly timeZone: string;
  readonly height: number;
  /** Replaces the summary when it sits beside the chart. */
  readonly title?: string;
  /** Grows the chart past `height` to match a taller neighbouring column. */
  readonly fill?: boolean;
}) {
  const { merged, metric } = props;
  const locale = useLocale();
  const hasActivity = props.daily.some((period) => period.totalTokens > 0 || period.costUsd > 0);
  const gt = useGT();
  const [mode, setMode] = useState<"interval" | "cumulative">("interval");
  const [fillHeight, setFillHeight] = useState(0);
  const height = props.fill ? Math.max(fillHeight, props.height) : props.height;
  const chart = hasActivity ? (
    mode === "cumulative" ? (
      <CumulativeChart days={props.days} daily={props.daily} metric={metric} height={height} />
    ) : (
      <UsageDailyChart days={props.days} daily={props.daily} metric={metric} height={height} />
    )
  ) : (
    <View style={{ height }} className="items-center justify-center">
      <Text className="text-base text-foreground-muted">
        <T>No activity in this window.</T>
      </Text>
    </View>
  );

  return (
    <View
      className={`gap-4 rounded-[24px] border-continuous bg-grouped-card p-4${props.fill ? " flex-1" : ""}`}
    >
      {props.title ? (
        <Text className="text-sm font-t3-medium text-foreground">{props.title}</Text>
      ) : (
        <UsageSummary merged={merged} metric={metric} />
      )}

      <Text className="text-xs text-foreground-muted">{gt`Chart type`}</Text>
      <SegmentedControl
        options={[
          { value: "interval", label: props.isPast24Hours ? gt`Hourly` : gt`Daily` },
          { value: "cumulative", label: gt`Cumulative` },
        ]}
        selected={mode}
        onSelect={setMode}
      />
      {props.fill ? (
        // Absolute so the measured slot can shrink again when the neighbour gets shorter.
        <View
          className="flex-1"
          style={{ minHeight: props.height }}
          onLayout={(event) => setFillHeight(event.nativeEvent.layout.height)}
        >
          <View className="absolute inset-0">{chart}</View>
        </View>
      ) : (
        chart
      )}

      <View className="flex-row items-center justify-between">
        <Text className="text-xs text-foreground-tertiary">
          {props.isPast24Hours
            ? usageAxisHourLabel(props.days[0] ?? "", locale, props.timeZone)
            : usageAxisDayLabel(props.sinceDay, locale)}
        </Text>
        <Text className="text-xs text-foreground-tertiary">
          {props.isPast24Hours
            ? usageAxisHourLabel(props.days[props.days.length - 1] ?? "", locale, props.timeZone)
            : usageAxisDayLabel(props.untilDay, locale)}
        </Text>
      </View>
      {props.title ? null : <UsageRows entries={merged.providers} metric={metric} />}
    </View>
  );
}

function sessionLabel(count: number, locale: string, resolve: MessageResolver) {
  const formatted = formatCount(count, locale);
  return resolve(
    msg`${plural({ count }, { one: part`${{ formatted }} session`, other: part`${{ formatted }} sessions` })}`,
  );
}

function tokenLabel(count: number, tokens: string, resolve: MessageResolver) {
  return resolve(
    msg`${plural({ count }, { one: part`${{ tokens }} token`, other: part`${{ tokens }} tokens` })}`,
  );
}

function UsageSummary({
  merged,
  metric,
}: {
  readonly merged: MergedUsage;
  readonly metric: UsageChartMetric;
}) {
  const m = useMessages();
  const gt = useGT();
  const locale = useFormattingLocale();
  const sessions = sessionLabel(merged.sessions, locale, m);
  return (
    <View
      accessible
      accessibilityLabel={
        metric === "tokens"
          ? `${tokenLabel(merged.totalTokens, formatCount(merged.totalTokens, locale), m)}, ${sessions}`
          : undefined
      }
      className="gap-0.5"
    >
      <Text
        className="text-4xl font-t3-bold tabular-nums text-foreground"
        adjustsFontSizeToFit
        numberOfLines={1}
      >
        {metric === "cost"
          ? formatUsd(merged.costUsd, locale)
          : formatTokens(merged.totalTokens, locale)}
      </Text>
      <Text className="text-sm text-foreground-muted">
        {sessions}
        {metric === "cost" ? ` · ${gt`API estimate`}` : null}
      </Text>
    </View>
  );
}

function ModelSection(props: {
  readonly merged: MergedUsage;
  readonly metric: UsageChartMetric;
  readonly wide: boolean;
}) {
  const gt = useGT();
  const families = usageModelFamilies(props.merged.models);
  return (
    <SettingsSection title={gt`By model`}>
      <View className="gap-4 p-4">
        <UsageModelShareBar groups={modelShareGroups(families, props.metric)} />
        <UsageRows entries={families} metric={props.metric} columns={props.wide ? 2 : 1} />
      </View>
    </SettingsSection>
  );
}

function UsageRows({
  entries,
  metric,
  columns = 1,
}: {
  readonly entries: MergedUsage["providers"] | readonly ModelFamily[];
  readonly metric: UsageChartMetric;
  readonly columns?: 1 | 2;
}) {
  const [openFamilies, setOpenFamilies] = useState<ReadonlySet<string>>(() => new Set());
  if (entries.length === 0) return null;
  const byMetric = (a: ProviderTotals | ModelTotals, b: ProviderTotals | ModelTotals) =>
    metric === "cost"
      ? b.costUsd - a.costUsd || b.totalTokens - a.totalTokens
      : b.totalTokens - a.totalTokens || b.costUsd - a.costUsd;
  const toggleFamily = (key: string) =>
    setOpenFamilies((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  // Hermes lacks toSorted.
  const rows = entries
    .map((entry) =>
      "totals" in entry
        ? { key: entry.key, totals: entry.totals, models: entry.models }
        : { key: entry.provider, totals: entry, models: [] },
    )
    .sort((a, b) => byMetric(a.totals, b.totals));
  return (
    <View className="flex-row flex-wrap gap-y-4">
      {rows.map(({ key, totals, models }, index) => {
        const family = models.length > 1;
        const open = family && openFamilies.has(key);
        return (
          <View
            key={key}
            className={cn(
              "gap-3",
              columns === 1 ? "w-full" : index % 2 === 0 ? "w-1/2 pr-4" : "w-1/2 pl-4",
            )}
          >
            <UsageRow
              entry={totals}
              metric={metric}
              family={
                family ? { size: models.length, open, onToggle: () => toggleFamily(key) } : null
              }
            />
            {open
              ? [...models]
                  .sort(byMetric)
                  .map((model) => (
                    <UsageRow key={model.model} entry={model} metric={metric} nested />
                  ))
              : null}
          </View>
        );
      })}
    </View>
  );
}

function UsageRow({
  entry,
  metric,
  family = null,
  nested = false,
}: {
  readonly entry: ProviderTotals | ModelTotals;
  readonly metric: UsageChartMetric;
  readonly family?: {
    readonly size: number;
    readonly open: boolean;
    readonly onToggle: () => void;
  } | null;
  readonly nested?: boolean;
}) {
  const colors = useProviderColors();
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const cost = metric === "cost";
  const { provider } = entry;
  const model = "model" in entry;
  const unpriced = model && isModelCostUnknown(entry);
  const amount = unpriced
    ? gt({ context: "model with no known price" })`Unpriced`
    : formatUsd(entry.costUsd, locale);
  const tokens = formatTokens(entry.totalTokens, locale);
  const share =
    cost && unpriced
      ? null
      : formatPercent(cost ? entry.costShare : entry.tokenShare, undefined, locale);
  const name = model ? entry.model : PROVIDER_LABEL[provider];
  const familySize =
    family === null
      ? null
      : gt`${plural(
          { count: family.size },
          {
            one: part`${{ formatted: formatCount(family.size, locale) }} model`,
            other: part`${{ formatted: formatCount(family.size, locale) }} models`,
          },
        )}`;
  const detail = nested
    ? null
    : model
      ? [PROVIDER_LABEL[provider], familySize].filter(Boolean).join(" · ")
      : sessionLabel(entry.sessions, locale, m);
  const spokenTokens = tokenLabel(entry.totalTokens, formatCount(entry.totalTokens, locale), m);
  const accessibilityLabel = [
    name,
    detail,
    cost ? amount : spokenTokens,
    share && (cost ? gt`${{ share }} of cost` : gt`${{ share }} of tokens`),
    cost ? spokenTokens : amount,
  ]
    .filter(Boolean)
    .join(", ");
  const content = (
    <>
      {nested ? null : (
        <ProviderIcon provider={provider === "claude" ? "claudeAgent" : provider} size={20} />
      )}
      <View className="min-w-0 flex-1 gap-0.5">
        <View className="flex-row items-center gap-1.5">
          <Text
            className={cn(
              "shrink font-t3-medium",
              nested ? "text-sm text-foreground-muted" : "text-base text-foreground",
            )}
            numberOfLines={2}
          >
            {name}
          </Text>
          {family ? (
            <SymbolView
              name={family.open ? "chevron.down" : "chevron.right"}
              size={10}
              tintColorClassName="accent-foreground-muted"
            />
          ) : null}
        </View>
        <View className="flex-row items-center gap-1.5">
          {model ? null : (
            <View className="size-2 rounded-full" style={{ backgroundColor: colors[provider] }} />
          )}
          <Text className="shrink text-sm tabular-nums text-foreground-muted">
            {[share, detail].filter(Boolean).join(" · ")}
          </Text>
        </View>
      </View>
      <View className="max-w-[46%] items-end gap-0.5">
        <Text
          className={cn(
            "font-t3-medium tabular-nums text-foreground",
            nested ? "text-sm" : "text-base",
          )}
        >
          {cost ? amount : tokens}
        </Text>
        <Text className="text-sm tabular-nums text-foreground-muted">
          {cost ? tokenLabel(entry.totalTokens, tokens, m) : amount}
        </Text>
      </View>
    </>
  );
  const className = cn("flex-row items-center gap-3", nested && "pl-8");
  return family ? (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: family.open }}
      accessibilityLabel={accessibilityLabel}
      className={className}
      onPress={family.onToggle}
    >
      {content}
    </Pressable>
  ) : (
    <View accessible accessibilityLabel={accessibilityLabel} className={className}>
      {content}
    </View>
  );
}

function TotalsSection(props: {
  readonly merged: MergedUsage;
  readonly isPast24Hours: boolean;
  readonly columns: number;
}) {
  const { merged } = props;
  const gt = useGT();
  const locale = useFormattingLocale();
  const activePeriods = (props.isPast24Hours ? merged.hourly : merged.daily).filter(
    (period) => period.totalTokens > 0,
  ).length;
  const periodAverage = activePeriods === 0 ? 0 : merged.totalTokens / activePeriods;
  const observedInput = merged.uncachedInputTokens + merged.cachedInputTokens;
  const cachedShare = observedInput === 0 ? 0 : merged.cachedInputTokens / observedInput;
  const { thinking } = splitOutputTokens(merged);

  return (
    <SettingsSection title={gt`Totals`}>
      <View className="flex-row flex-wrap gap-y-5 px-2 py-4">
        <MetricCell
          columns={props.columns}
          label={gt`Processed tokens`}
          value={formatTokens(merged.totalTokens, locale)}
          detail={
            props.isPast24Hours
              ? gt`${{ tokens: formatTokens(periodAverage, locale) }} per active hour`
              : gt`${{ tokens: formatTokens(periodAverage, locale) }} per active day`
          }
        />
        <MetricCell
          columns={props.columns}
          label={gt`Cache savings`}
          value={formatUsd(merged.costQuality.cacheSavingsUsd, locale)}
          detail={
            merged.costUsd > 0
              ? gt`${{
                  ratio: new Intl.NumberFormat(locale, {
                    minimumFractionDigits: 1,
                    maximumFractionDigits: 1,
                  }).format(merged.costQuality.cacheSavingsUsd / merged.costUsd),
                }}x the raw cost`
              : gt({
                  context: "detail under the cache savings amount, compared with full input prices",
                })`vs full input rates`
          }
        />
        <MetricCell
          columns={props.columns}
          label={gt`Cached input`}
          value={formatTokens(merged.cachedInputTokens, locale)}
          detail={gt`${{ share: formatPercent(cachedShare, undefined, locale) }} of observed input`}
        />
        <MetricCell
          columns={props.columns}
          label={gt`Uncached input`}
          value={formatTokens(merged.uncachedInputTokens, locale)}
          detail={gt`${plural(
            { n: merged.cacheCreationTokens },
            {
              one: part`${{ tokens: formatTokens(merged.cacheCreationTokens, locale) }} token written to cache`,
              other: part`${{ tokens: formatTokens(merged.cacheCreationTokens, locale) }} tokens written to cache`,
            },
          )}`}
        />
        <MetricCell
          columns={props.columns}
          label={gt({ context: "output tokens" })`Output`}
          value={formatTokens(merged.outputTokens, locale)}
          detail={
            thinking > 0 ? gt`incl. ${{ tokens: formatTokens(thinking, locale) }} reasoning` : null
          }
        />
        <MetricCell
          columns={props.columns}
          label={gt({ context: "share of usage records with no known price" })`Unpriced`}
          value={formatPercent(merged.costQuality.unpricedShare, undefined, locale)}
          detail={gt({
            context: "detail under a percentage of usage records that have no known price",
          })`of records, excluded from cost`}
        />
      </View>
    </SettingsSection>
  );
}

function BreakdownSection(props: {
  readonly merged: MergedUsage;
  readonly metric: UsageChartMetric;
  readonly wide: boolean;
}) {
  const tokens = props.metric === "tokens";
  const { categoryCost, speedCost } = props.merged;
  const { thinking, otherOutput } = splitOutputTokens(props.merged);
  const colors = useUsageMixColors();
  const gt = useGT();
  const locale = useFormattingLocale();
  const byType = [
    {
      label: gt({ context: "input tokens" })`Input`,
      value: tokens ? props.merged.uncachedInputTokens : categoryCost.input,
      color: colors.input,
    },
    {
      label: gt`Cache read`,
      value: tokens ? props.merged.cachedInputTokens : categoryCost.cacheRead,
      color: colors.cacheRead,
    },
    {
      label: gt`Cache write`,
      value: tokens ? props.merged.cacheCreationTokens : categoryCost.cacheWrite,
      color: colors.cacheWrite,
    },
    {
      label: gt`Thinking`,
      value: tokens ? thinking : 0,
      color: colors.other,
    },
    {
      label: tokens && thinking > 0 ? gt`Other output` : gt({ context: "output tokens" })`Output`,
      value: tokens ? otherOutput : categoryCost.output,
      color: colors.output,
    },
    // Reported cost with no rates to split it, or from older servers. Below a
    // cent it is rounding, not usage.
    {
      label: gt({ context: "cost category" })`Other`,
      value: !tokens && categoryCost.unsplit >= 0.005 ? categoryCost.unsplit : 0,
      color: colors.other,
    },
  ];
  const bySpeed = [
    {
      label: gt({ context: "model speed tier" })`Standard`,
      value: speedCost.standard,
      color: colors.standard,
    },
    {
      label: gt({ context: "model speed tier" })`Fast`,
      value: speedCost.fast,
      color: colors.fast,
    },
    {
      label: gt({ context: "model speed tier" })`Ultrafast`,
      value: speedCost.ultrafast,
      color: colors.ultrafast,
    },
  ];
  if (tokens ? props.merged.totalTokens <= 0 : props.merged.costUsd <= 0) return null;

  return (
    <SettingsSection
      title={
        tokens
          ? gt({ context: "usage view tab" })`Tokens`
          : gt({ context: "section heading" })`Cost`
      }
    >
      <View className={props.wide ? "flex-row" : undefined}>
        <View className={props.wide ? "min-w-0 flex-1" : undefined}>
          <ShareBar label={gt`By type`} segments={byType} metric={props.metric} />
        </View>
        {!tokens && speedCost.fast + speedCost.ultrafast > 0 ? (
          <View
            className={
              props.wide
                ? "min-w-0 flex-1 border-l border-border-subtle"
                : "border-t border-border-subtle"
            }
          >
            <ShareBar
              label={gt`By speed`}
              segments={bySpeed}
              metric="cost"
              aside={gt`${{ cost: formatUsd(speedCost.premium, locale) }} premium`}
            />
          </View>
        ) : null}
      </View>
    </SettingsSection>
  );
}

function ShareBar(props: {
  readonly metric: UsageChartMetric;
  readonly label: string;
  readonly segments: readonly { label: string; value: number; color: string }[];
  readonly aside?: string;
}) {
  const locale = useFormattingLocale();
  const visible = props.segments.filter((segment) => segment.value > 0);
  const total = visible.reduce((sum, segment) => sum + segment.value, 0);
  if (total <= 0) return null;

  return (
    <View className="gap-3 p-4">
      <View className="flex-row items-baseline justify-between gap-3">
        <Text className="text-sm text-foreground-muted">{props.label}</Text>
        {props.aside ? (
          <Text className="text-sm tabular-nums text-foreground-muted">{props.aside}</Text>
        ) : null}
      </View>
      <View className="h-2 flex-row gap-0.5">
        {visible.map((segment) => (
          <View
            key={segment.label}
            className="h-full rounded-sm"
            // Grow by percent share: flex-grow values summing under 1 leave part of the track empty.
            style={{ flex: (segment.value / total) * 100, backgroundColor: segment.color }}
          />
        ))}
      </View>
      <View className="flex-row flex-wrap gap-x-4 gap-y-1.5">
        {visible.map((segment) => (
          <View key={segment.label} className="flex-row items-center gap-1.5">
            <View className="size-2 rounded-sm" style={{ backgroundColor: segment.color }} />
            <Text className="text-sm text-foreground-muted">{segment.label}</Text>
            <Text className="text-sm tabular-nums text-foreground">
              {props.metric === "tokens"
                ? formatTokens(segment.value, locale)
                : formatUsd(segment.value, locale)}
            </Text>
          </View>
        ))}
      </View>
    </View>
  );
}

function MetricCell(props: {
  readonly label: string;
  readonly value: string;
  readonly detail: string | null;
  readonly columns: number;
}) {
  return (
    <View accessible className="gap-0.5 px-2" style={{ width: `${100 / props.columns}%` }}>
      <Text className="text-sm text-foreground-muted">{props.label}</Text>
      <Text className="text-xl font-t3-medium tabular-nums text-foreground">{props.value}</Text>
      {props.detail ? (
        <Text className="text-xs text-foreground-tertiary">{props.detail}</Text>
      ) : null}
    </View>
  );
}

function modelShareGroups(families: readonly ModelFamily[], metric: UsageChartMetric) {
  return usageModelShares<ModelShareRow>(
    families.map(({ key, totals }) => ({
      key,
      provider: totals.provider,
      model: totals.model,
      value: metric === "tokens" ? totals.totalTokens : totals.costUsd,
    })),
  );
}

function usageEnvironmentStatus(
  environment: EnvironmentUsageStatus,
  refreshing: boolean,
  resolve: MessageResolver,
): string {
  if (
    environment.summary &&
    !isCompatibleUsageContractVersion(environment.summary.contractVersion, USAGE_CONTRACT_VERSION)
  ) {
    return formatUsageContractMismatch(
      environment.label,
      {
        direction:
          environment.summary.contractVersion < USAGE_CONTRACT_VERSION
            ? "serverBehind"
            : "clientBehind",
      },
      resolve,
    );
  }
  if (environment.error)
    return environment.summary
      ? resolve(msg`${{ error: environment.error }} Showing saved totals.`)
      : environment.error;
  if (!environment.isConnected)
    return environment.summary
      ? resolve(msg("Disconnected · showing saved usage"))
      : resolve(msg("Waiting for connection…"));
  const progress = usageEnvironmentProgress(environment, refreshing);
  if (progress.phase === "loading") return resolve(msg("Loading usage…"));
  if (progress.phase === "stale") return resolve(msg("Updating usage…"));
  if (progress.phase === "partway")
    return updatingProvidersLabel(progress.providers, providerLabel, resolve);
  return resolve(msg("Usage up to date"));
}
