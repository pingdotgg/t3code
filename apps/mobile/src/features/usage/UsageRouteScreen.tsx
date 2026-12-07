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
} from "@t3tools/shared/usagePayments";
import { useAtomValue } from "@effect/atom-react";
import { usageHistoryStart } from "../../state/UsageArchiveCoordinator";
import { UsagePeriodControls } from "./UsagePeriodControls";
import { type RouteProp, useIsFocused, useRoute } from "@react-navigation/native";
import {
  updatingProvidersLabel,
  usageEnvironmentProgress,
  usageProgress,
} from "@t3tools/client-runtime/state/usage-progress";
import {
  isCompatibleUsageContractVersion,
  isModelCostUnknown,
  usageModelShares,
  type DailyTotals,
  type HourlyTotals,
  type MergedUsage,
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
import { View } from "react-native";
import { RefreshControl } from "../../components/ui/RefreshControl";
import Animated, { FadeIn, ReduceMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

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
import { modelShareColor, UsageModelShareBar, type ModelShareRow } from "./UsageModelShareBar";
import {
  SubscriptionSummary,
  useSubscriptionBill,
  type SubscriptionBill,
} from "./UsageSubscription";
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

type UsageView = UsageChartMetric | "subscription";
const VIEW_OPTIONS = [
  { value: "cost", label: msg`API cost` },
  { value: "subscription", label: msg`Subscription` },
  { value: "tokens", label: msg({ context: "usage view tab" })`Tokens` },
] as const satisfies readonly { value: UsageView; label: string | Msg }[];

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

const CHART_HEIGHT = 180;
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
  const [metricChoice, setMetricChoice] = useState<UsageView>("cost");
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
  const subscription = !showingLimits && metricChoice === "subscription";
  // Long and custom ranges read the saved archive, which keeps usage after transcripts are gone.
  const archived = subscription || (!showingLimits && typeof windowSelection.period !== "number");
  const window = archived ? { ...range, savedHistory: true } : range;
  const isPast24Hours = window.resolution === "hour";
  const [selectedEnvironmentIds, setSelectedEnvironmentIds] =
    useState<ReadonlySet<EnvironmentId> | null>(null);
  const data = useUsage(window, selectedEnvironmentIds, !headerOnly);
  const { merged, environments, selectedEnvironments, isPending, refresh } = data;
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
  const bill = useSubscriptionBill(
    shownWindow,
    selectedEnvironmentIds,
    data,
    subscription && !headerOnly,
  );
  const chartTotals = isPast24Hours
    ? hoursAsDays(bill?.hourly ?? merged.hourly)
    : (bill?.daily ?? merged.daily);

  const [refreshingUsage, setRefreshingUsage] = useState(false);
  const refreshingRef = useRef(false);
  const metric: UsageChartMetric = metricChoice === "tokens" ? "tokens" : "cost";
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

  const summary = bill ? (
    <SubscriptionSummary bill={bill} month={shownWindow.untilDay.slice(0, 7)} />
  ) : (
    <UsageSummary merged={merged} metric={metric} />
  );
  const chart = {
    providers: bill
      ? [...bill.providers]
          .sort(([, a], [, b]) => b.costUsd - a.costUsd)
          .map(([provider]) => provider)
      : merged.providers.map((provider) => provider.provider),
    days: chartDays,
    daily: chartTotals,
    metric,
    sinceDay: shownWindow.sinceDay,
    untilDay: shownWindow.untilDay,
    isPast24Hours,
    timeZone: window.timeZone,
  };
  const providers = <ProviderSection merged={merged} metric={metric} bill={bill} compact={wide} />;

  const showEnvironmentFilter = environments.length > 0 || selectedEnvironmentIds !== null;
  const environmentMenu = {
    title: gt`Filter usage environments`,
    icon:
      selectedEnvironmentIds === null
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
    ],
  };

  return (
    <SettingsScreen
      title={gt({ context: "screen title" })`Usage`}
      menus={showEnvironmentFilter ? [environmentMenu] : undefined}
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
          <View className="w-full gap-6 self-center" style={{ maxWidth: MAX_CONTENT_WIDTH }}>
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
                <SegmentedControl
                  options={viewOptions}
                  selected={metricChoice}
                  onSelect={setMetricChoice}
                />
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
              className="gap-6"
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
                  <ChatGptUsageSummary selectedEnvironmentIds={selectedEnvironmentIds} />
                  {merged.duplicateSources.length > 0 ? (
                    <Text className="text-sm text-foreground-muted">
                      <T>
                        Counted once across environments sharing a transcript directory:{" "}
                        <Var>{merged.duplicateSources.join(", ")}</Var>
                      </T>
                    </Text>
                  ) : null}
                  {isPending || (subscription && bill === null) ? (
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
                            <View className="w-72 gap-6">
                              <View className="rounded-[24px] border-continuous bg-grouped-card p-4">
                                {summary}
                              </View>
                              {providers}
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
                          <>
                            <ChartCard {...chart} summary={summary} height={CHART_HEIGHT} />
                            {providers}
                          </>
                        )}
                        <TotalsSection
                          merged={merged}
                          isPast24Hours={isPast24Hours}
                          columns={width >= 900 ? 6 : wide ? 3 : 2}
                        />
                        {bill ? null : <CostSection merged={merged} wide={wide} />}
                        <ModelsSection
                          merged={merged}
                          metric={metric}
                          bill={bill}
                          columns={wide ? 2 : 1}
                        />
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
  /** Providers in the legend. */
  readonly providers: readonly UsageProviderKind[];
  readonly days: readonly string[];
  readonly daily: readonly DailyTotals[];
  readonly metric: UsageChartMetric;
  readonly sinceDay: string;
  readonly untilDay: string;
  readonly isPast24Hours: boolean;
  readonly timeZone: string;
  readonly height: number;
  readonly summary?: ReactNode;
  /** Replaces the summary when it sits beside the chart. */
  readonly title?: string;
  /** Grows the chart past `height` to match a taller neighbouring column. */
  readonly fill?: boolean;
}) {
  const { metric } = props;
  const colors = useProviderColors();
  const locale = useLocale();
  // Subscription periods carry cost without tokens.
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
        props.summary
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

      <View className="gap-2">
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
        <View className="flex-row flex-wrap items-center gap-x-4 gap-y-1">
          {props.providers.map((provider) => (
            <View key={provider} className="flex-row items-center gap-1.5">
              <View className="size-2 rounded-full" style={{ backgroundColor: colors[provider] }} />
              <Text className="text-xs text-foreground-muted">{PROVIDER_LABEL[provider]}</Text>
            </View>
          ))}
        </View>
      </View>
    </View>
  );
}

function UsageSummary(props: { readonly merged: MergedUsage; readonly metric: UsageChartMetric }) {
  const { merged, metric } = props;
  const gt = useGT();
  const locale = useFormattingLocale();
  return (
    <View className="gap-0.5">
      <Text className="text-sm text-foreground-muted">
        {metric === "cost" ? gt`Raw token cost` : gt`Processed tokens`}
      </Text>
      <Text className="text-4xl font-t3-bold tabular-nums text-foreground">
        {metric === "cost"
          ? `${formatUsd(merged.costUsd, locale)}*`
          : formatTokens(merged.totalTokens, locale)}
      </Text>
      <Text className="text-sm text-foreground-muted">
        {metric === "cost"
          ? gt`* if billed at full API rate`
          : gt`${plural(
              { count: merged.sessions },
              {
                one: part`Across ${{ sessions: formatCount(merged.sessions, locale) }} session`,
                other: part`Across ${{ sessions: formatCount(merged.sessions, locale) }} sessions`,
              },
            )}`}
      </Text>
    </View>
  );
}

function ProviderSection(props: {
  readonly merged: MergedUsage;
  readonly metric: UsageChartMetric;
  /** Shows payments prorated over the period instead of API prices. */
  readonly bill: SubscriptionBill | null;
  /** Drops the share bar so the list fits beside the chart. */
  readonly compact: boolean;
}) {
  const { merged, metric, bill } = props;
  const colors = useProviderColors();
  const gt = useGT();
  const locale = useFormattingLocale();
  const totals = new Map(merged.providers.map((provider) => [provider.provider, provider]));
  const value = (provider: UsageProviderKind) =>
    bill
      ? (bill.providers.get(provider)?.costUsd ?? 0)
      : metric === "cost"
        ? (totals.get(provider)?.costUsd ?? 0)
        : (totals.get(provider)?.totalTokens ?? 0);
  // Hermes lacks toSorted.
  const ordered = PROVIDER_ORDER.filter(
    (provider) => totals.has(provider) || bill?.providers.has(provider),
  ).sort((a, b) => value(b) - value(a));
  if (ordered.length === 0) return null;

  return (
    <SettingsSection title={gt`Providers`}>
      {ordered.map((kind, index) => {
        const provider = totals.get(kind);
        const tokens = provider?.totalTokens ?? 0;
        const paid = bill?.providers.get(kind);
        const share = bill
          ? bill.costUsd > 0
            ? value(kind) / bill.costUsd
            : 0
          : metric === "cost"
            ? (provider?.costShare ?? 0)
            : (provider?.tokenShare ?? 0);
        return (
          <View
            key={kind}
            className={cn(
              props.compact ? "gap-0.5 px-4 py-3" : "gap-2 p-4",
              index > 0 && "border-t border-border-subtle",
            )}
          >
            <View className="flex-row items-baseline justify-between gap-3">
              <View className="flex-row items-center gap-2">
                <View className="size-2.5 rounded-full" style={{ backgroundColor: colors[kind] }} />
                <Text
                  className={
                    props.compact ? "text-base text-foreground" : "text-lg text-foreground"
                  }
                >
                  {PROVIDER_LABEL[kind]}
                </Text>
              </View>
              <Text
                className={
                  props.compact
                    ? "text-base tabular-nums text-foreground"
                    : "text-lg tabular-nums text-foreground"
                }
              >
                {bill
                  ? paid
                    ? formatUsd(paid.costUsd, locale)
                    : "-"
                  : metric === "cost"
                    ? formatUsd(value(kind), locale)
                    : formatTokens(tokens, locale)}
              </Text>
            </View>
            {props.compact ? null : (
              <View className="h-1 flex-row overflow-hidden rounded-full bg-subtle">
                <View
                  className="h-full rounded-full"
                  style={{ flex: share, backgroundColor: colors[kind] }}
                />
                <View style={{ flex: 1 - share }} />
              </View>
            )}
            <Text className="text-sm text-foreground-muted">
              {bill
                ? paid
                  ? gt`${{ share: formatPercent(share, undefined, locale) }} of subscription · ${{ paid: formatUsd(paid.paid, locale) }} paid`
                  : gt`Not entered`
                : metric === "cost"
                  ? gt`${{ share: formatPercent(share, undefined, locale) }} of cost · ${{ tokens: formatTokens(tokens, locale) }} ${plural(
                      { n: Math.round(tokens) },
                      {
                        one: "token",
                        other: "tokens",
                      },
                    )}`
                  : gt`${{ share: formatPercent(share, undefined, locale) }} of tokens · ${{ cost: formatUsd(provider?.costUsd ?? 0, locale) }}`}
            </Text>
          </View>
        );
      })}
    </SettingsSection>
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

  return (
    <SettingsSection title={gt`Totals`}>
      <View className="flex-row flex-wrap">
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
          detail={gt`incl. ${{ tokens: formatTokens(merged.reasoningTokens, locale) }} reasoning`}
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

function CostSection(props: { readonly merged: MergedUsage; readonly wide: boolean }) {
  const { categoryCost, speedCost } = props.merged;
  const colors = useUsageMixColors();
  const gt = useGT();
  const locale = useFormattingLocale();
  const byType = [
    {
      label: gt({ context: "input tokens" })`Input`,
      value: categoryCost.input,
      color: colors.input,
    },
    { label: gt`Cache read`, value: categoryCost.cacheRead, color: colors.cacheRead },
    { label: gt`Cache write`, value: categoryCost.cacheWrite, color: colors.cacheWrite },
    {
      label: gt({ context: "output tokens" })`Output`,
      value: categoryCost.output,
      color: colors.output,
    },
    // Reported cost with no rates to split it, or from older servers. Below a
    // cent it is rounding, not usage.
    {
      label: gt({ context: "cost category" })`Other`,
      value: categoryCost.unsplit >= 0.005 ? categoryCost.unsplit : 0,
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
  if (props.merged.costUsd <= 0) return null;

  return (
    <SettingsSection title={gt({ context: "section heading" })`Cost`}>
      <View className={props.wide ? "flex-row" : undefined}>
        <View className={props.wide ? "min-w-0 flex-1" : undefined}>
          <ShareBar label={gt`By type`} segments={byType} />
        </View>
        {speedCost.fast + speedCost.ultrafast > 0 ? (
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
              aside={gt`${{ cost: formatUsd(speedCost.premium, locale) }} premium`}
            />
          </View>
        ) : null}
      </View>
    </SettingsSection>
  );
}

function ShareBar(props: {
  readonly label: string;
  readonly segments: readonly { label: string; value: number; color: string }[];
  readonly aside?: string;
}) {
  const locale = useFormattingLocale();
  const visible = props.segments.filter((segment) => segment.value > 0);
  if (visible.length === 0) return null;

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
            style={{ flex: segment.value, backgroundColor: segment.color }}
          />
        ))}
      </View>
      <View className="flex-row flex-wrap gap-x-4 gap-y-1.5">
        {visible.map((segment) => (
          <View key={segment.label} className="flex-row items-center gap-1.5">
            <View className="size-2 rounded-sm" style={{ backgroundColor: segment.color }} />
            <Text className="text-sm text-foreground-muted">{segment.label}</Text>
            <Text className="text-sm tabular-nums text-foreground">
              {formatUsd(segment.value, locale)}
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
  readonly detail: string;
  readonly columns: number;
}) {
  return (
    <View className="gap-0.5 p-4" style={{ width: `${100 / props.columns}%` }}>
      <Text className="text-sm text-foreground-muted">{props.label}</Text>
      <Text className="text-xl font-t3-medium tabular-nums text-foreground">{props.value}</Text>
      <Text className="text-xs text-foreground-tertiary">{props.detail}</Text>
    </View>
  );
}

function ModelsSection(props: {
  readonly merged: MergedUsage;
  readonly metric: UsageChartMetric;
  readonly bill: SubscriptionBill | null;
  readonly columns: 1 | 2;
}) {
  const { merged, metric, bill } = props;
  const colors = useProviderColors();
  const unattributedColor = useUsageMixColors().input;
  const gt = useGT();
  const locale = useFormattingLocale();
  const attributed = new Map(
    bill?.models.map((row) => [`${row.provider}:${row.model}`, row.costUsd]),
  );
  const unattributed = bill?.unassigned ?? 0;
  const rows = merged.models.map((model) => {
    const key = `${model.provider}:${model.model}`;
    return {
      model,
      key,
      value: bill
        ? (attributed.get(key) ?? 0)
        : metric === "tokens"
          ? model.totalTokens
          : model.costUsd,
    };
  });
  if (rows.length === 0 && unattributed <= 0) return null;

  // Hermes lacks toSorted.
  const ordered = rows.sort(
    (a, b) =>
      b.value - a.value ||
      (metric === "tokens" && !bill
        ? b.model.costUsd - a.model.costUsd
        : b.model.totalTokens - a.model.totalTokens),
  );
  const groups = usageModelShares<ModelShareRow>(
    ordered.map(({ model, key, value }) => ({
      key,
      provider: model.provider,
      model: model.model,
      value,
    })),
  );
  const shades = new Map(
    groups.flatMap((group) =>
      group.models.map((model) => [
        model.key,
        modelShareColor(colors[group.provider], model.shade),
      ]),
    ),
  );
  const subscriptionDetail = (cost: number, tokens: number) =>
    gt`${{ share: formatPercent(bill && bill.costUsd > 0 ? cost / bill.costUsd : 0, undefined, locale) }} of subscription · ${{ tokens: formatTokens(tokens, locale) }} ${plural(
      { n: Math.round(tokens) },
      {
        one: "token",
        other: "tokens",
      },
    )}`;
  const cells = ordered.map(({ model, key, value }) => {
    const paid = attributed.has(key);
    return {
      key,
      color: shades.get(key) ?? colors[model.provider],
      name: model.model,
      detail: bill
        ? paid
          ? subscriptionDetail(value, model.totalTokens)
          : gt`Not entered · ${{ tokens: formatTokens(model.totalTokens, locale) }} ${plural(
              { n: Math.round(model.totalTokens) },
              {
                one: "token",
                other: "tokens",
              },
            )}`
        : metric === "tokens"
          ? isModelCostUnknown(model)
            ? gt`${{ share: formatPercent(model.tokenShare, undefined, locale) }} of tokens · no known rates`
            : gt`${{ share: formatPercent(model.tokenShare, undefined, locale) }} of tokens · ${{ cost: formatUsd(model.costUsd, locale) }}`
          : isModelCostUnknown(model)
            ? gt`no known rates · ${{ tokens: formatTokens(model.totalTokens, locale) }} ${plural(
                { n: Math.round(model.totalTokens) },
                {
                  one: "token",
                  other: "tokens",
                },
              )}`
            : gt`${{ share: formatPercent(model.costShare, undefined, locale) }} of cost · ${{ tokens: formatTokens(model.totalTokens, locale) }} ${plural(
                { n: Math.round(model.totalTokens) },
                {
                  one: "token",
                  other: "tokens",
                },
              )}`,
      value: bill
        ? paid
          ? formatUsd(value, locale)
          : "-"
        : metric === "tokens"
          ? formatTokens(model.totalTokens, locale)
          : isModelCostUnknown(model)
            ? gt({ context: "model with no known price" })`Unpriced`
            : formatUsd(model.costUsd, locale),
      rate:
        bill && paid && model.totalTokens > 0
          ? gt`${{ rate: formatUsd((value * 1e6) / model.totalTokens, locale) }} per 1M tokens`
          : null,
    };
  });
  if (unattributed > 0) {
    cells.push({
      key: "unattributed",
      color: unattributedColor,
      name: gt`No attributable usage`,
      detail: subscriptionDetail(unattributed, 0),
      value: formatUsd(unattributed, locale),
      rate: null,
    });
  }

  return (
    <SettingsSection title={gt`By model`}>
      <View className="px-4 pt-4 pb-2">
        <UsageModelShareBar groups={groups} unattributed={unattributed} />
      </View>
      <View className="flex-row flex-wrap">
        {cells.map((cell, index) => (
          <View
            key={cell.key}
            className={cn(
              "flex-row items-center gap-3 p-4",
              index >= props.columns && "border-t border-border-subtle",
              index % props.columns === 1 && "border-l border-border-subtle",
            )}
            style={{ width: `${100 / props.columns}%` }}
          >
            <View
              className="size-2.5 shrink-0 rounded-full"
              style={{ backgroundColor: cell.color }}
            />
            <View className="min-w-0 flex-1 gap-0.5">
              <Text className="text-base text-foreground" numberOfLines={1}>
                {cell.name}
              </Text>
              <Text className="text-sm text-foreground-muted">{cell.detail}</Text>
            </View>
            <View className="items-end gap-0.5">
              <Text className="text-base tabular-nums text-foreground">{cell.value}</Text>
              {cell.rate === null ? null : (
                <Text className="text-xs tabular-nums text-foreground-tertiary">{cell.rate}</Text>
              )}
            </View>
          </View>
        ))}
      </View>
    </SettingsSection>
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
