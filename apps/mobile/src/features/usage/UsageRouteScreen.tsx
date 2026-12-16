import { useUiTranslation } from "../../lib/useUiTranslation";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AndroidHeaderIconButton } from "../../components/ui/AndroidScreenHeader.android";
import { AndroidScopeFilters } from "../../components/ui/AndroidScopeFilters.android";
import { ChatGptUsageSummary } from "./ChatGptUsageSummary";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { Atom } from "effect/reactivity";
import { EnvironmentId, USAGE_CONTRACT_VERSION, type UsageProviderKind } from "@t3tools/contracts";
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
  splitOutputTokens,
  type DailyTotals,
  type MergedUsage,
} from "@t3tools/shared/usageMerge";
import {
  enumerateDays,
  enumerateHourStarts,
  formatCount,
  formatPercent,
  formatTokens,
  formatUsd,
  makeWindow,
} from "@t3tools/shared/usageFormat";
import { formatUsageContractMismatch, usageSourceMessages } from "@t3tools/shared/usageFormatCopy";
import { deriveUsageProviderOrder } from "@t3tools/shared/providerOrder";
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
import { Platform, Pressable, View } from "react-native";
import { RefreshControl } from "../../components/ui/RefreshControl";
import Animated, { FadeIn, ReduceMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ProviderIcon } from "../../components/ProviderIcon";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { useReduceMotionEnabled } from "../../lib/appState";
import { AppText as Text } from "../../components/ui/AppText";
import {
  findAppBarMenuItem,
  menuActionsFromAppBarItems,
} from "../../components/ui/menuActionItems";
import { useWorkspaceSettledContentWidth } from "../layout/workspace-content-width";
import { useSelectWorkspaceTab } from "../layout/workspace/useSelectWorkspaceTab";
import { cn } from "../../lib/cn";
import { MOBILE_SHAPE } from "../../lib/designTokens";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import type { MessageResolver } from "../../i18n/messages";
import { useAtomValueWhileVisible } from "../home/home-route-visibility";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { environmentPresentations } from "../../state/presentation";
import { useUsage, type EnvironmentUsageStatus } from "../../state/usage";
import { ListSection } from "../../components/ui/ListSection";
import { usageAxisDayLabel, usageAxisHourLabel } from "./usageAxisLabels";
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

type UsageView = UsageChartMetric | "limits";
const VIEW_OPTIONS = [
  { value: "cost", label: msg({ context: "usage view tab" })`Cost` },
  { value: "tokens", label: msg({ context: "usage view tab" })`Tokens` },
  { value: "limits", label: msg({ context: "usage view tab, subscription limits" })`Limits` },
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

const CHART_HEIGHT = 156;
const WIDE_CHART_HEIGHT = 260;
// Below this the page keeps the phone's single column.
const WIDE_WIDTH = 600;
const MAX_CONTENT_WIDTH = 1080;
const providerLabel = (provider: UsageProviderKind) => PROVIDER_LABEL[provider];

const usageProviderOrderAtom = Atom.family((selectedIdsKey: string) =>
  Atom.make((get) => {
    const selectedIds =
      selectedIdsKey === "" ? null : new Set(JSON.parse(selectedIdsKey) as EnvironmentId[]);
    const presentations = get(environmentPresentations.presentationsWithProvidersAtom);
    // Hermes lacks toSorted.
    const sources = [...presentations.entries()]
      .filter(([id]) => selectedIds === null || selectedIds.has(id))
      .map(([, presentation]) => presentation)
      .sort((left, right) => {
        const leftPrimary = left.entry.target._tag === "PrimaryConnectionTarget";
        const rightPrimary = right.entry.target._tag === "PrimaryConnectionTarget";
        if (leftPrimary === rightPrimary) return 0;
        return leftPrimary ? -1 : 1;
      })
      .map((presentation) => ({
        providerInstanceOrder: presentation.serverConfig?.settings?.providerInstanceOrder,
        providers: presentation.serverConfig?.providers,
        providerInstances: presentation.serverConfig?.settings?.providerInstances,
      }));
    return deriveUsageProviderOrder(sources, PROVIDER_ORDER).join(",");
  }).pipe(Atom.withLabel(`mobile:usage-provider-order:${selectedIdsKey || "all"}`)),
);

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
  const t = useUiTranslation();
  const selectTab = useSelectWorkspaceTab();
  const viewOptions = VIEW_OPTIONS.map((option) => ({ ...option, label: m(option.label) }));
  const windowOptions = WINDOW_OPTIONS.map((option) => ({
    ...option,
    label: m(option.label),
    accessibilityLabel: m(option.accessibilityLabel),
  }));
  const insets = useSafeAreaInsets();
  const headerOnly = use(NativeWorkspaceTabActivityContext)?.headerOnly === true;
  const [selection, setSelection] = useState(() => ({
    params: props.tabParam,
    view: (props.tabParam === "usage" ? "cost" : "limits") as UsageView,
  }));
  if (selection.params !== props.tabParam) {
    setSelection({
      params: props.tabParam,
      view: props.tabParam === "usage" ? "cost" : "limits",
    });
  }
  const { view } = selection;
  const setView = (view: UsageView) => setSelection({ params: props.tabParam, view });
  const [measuredWidth, setWidth] = useState(0);
  // A workspace pane knows its width in the render that resizes it; measuring lags a frame.
  const width = useWorkspaceSettledContentWidth() ?? measuredWidth;
  const wide = width >= WIDE_WIDTH;
  const [windowSelection, setWindowSelection] = useState(() => ({
    days: 30,
    window: makeWindow(30),
  }));
  const { days: windowDays, window } = windowSelection;
  const isPast24Hours = windowDays === 1;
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
  const selectedEnvironmentIdsKey =
    selectedEnvironmentIds === null ? "" : JSON.stringify([...selectedEnvironmentIds].sort());
  const orderedUsageProvidersKey = useAtomValueWhileVisible(
    usageProviderOrderAtom(selectedEnvironmentIdsKey),
    use(NativeWorkspaceTabActivityContext)?.active ?? true,
  );
  const orderedUsageProviders = orderedUsageProvidersKey
    ? (orderedUsageProvidersKey.split(",") as UsageProviderKind[])
    : PROVIDER_ORDER;
  const isFocused = useIsFocused();
  const limits = useRefreshLimits(
    selectedEnvironmentIds,
    isFocused && view === "limits" && !headerOnly,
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

  const days = enumerateDays(window.sinceDay, window.untilDay);
  const chartDays =
    isPast24Hours && window.sinceTime !== undefined && window.untilTime !== undefined
      ? enumerateHourStarts(window.sinceTime, window.untilTime)
      : days;
  const chartTotals: readonly DailyTotals[] = isPast24Hours
    ? merged.hourly.map((hour) => ({
        day: hour.hourStart,
        costUsd: hour.costUsd,
        totalTokens: hour.totalTokens,
        byProvider: hour.byProvider,
      }))
    : merged.daily;

  const [refreshingUsage, setRefreshingUsage] = useState(false);
  const refreshingRef = useRef(false);
  const showingLimits = view === "limits";
  const metric: UsageChartMetric = view === "tokens" ? "tokens" : "cost";
  const progress = usageProgress(
    selectedEnvironments,
    {
      refreshing: refreshingUsage,
      providerLabel,
    },
    m,
  );
  const selectWindow = (days: number) => {
    setWindowSelection({
      days,
      window: makeWindow(days, undefined, days === 1 ? "hour" : "day"),
    });
  };
  const refreshWindow = () => {
    if (refreshingRef.current) return;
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
    setRefreshingUsage(true);
    void refresh(nextWindow).finally(() => {
      refreshingRef.current = false;
      setRefreshingUsage(false);
    });
  };

  const chart = {
    merged,
    days: chartDays,
    daily: chartTotals,
    metric,
    providerOrder: orderedUsageProviders,
    sinceDay: window.sinceDay,
    untilDay: window.untilDay,
    isPast24Hours,
    timeZone: window.timeZone,
  };
  const showEnvironmentFilter = environments.length > 0 || selectedEnvironmentIds !== null;
  const allEnvironmentsLabel = gt`All environments`;
  const providerGroup = {
    id: "providers",
    title: gt`Providers`,
    items: [null, ...orderedUsageProviders].map((provider) => ({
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
        title: allEnvironmentsLabel,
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
  const environmentLabel =
    selectedEnvironmentIds === null
      ? allEnvironmentsLabel
      : selectedEnvironments.length > 1
        ? t("{count} selected", { count: selectedEnvironments.length })
        : (selectedEnvironments[0]?.label ?? t("No environment selected"));
  const androidEnvironmentChipLabel =
    selectedEnvironmentIds === null ? gt`Environment` : environmentLabel;
  const inlineEnvironmentFilter = Platform.OS === "android";

  return (
    <SettingsScreen
      title={gt({ context: "screen title" })`Usage`}
      titleContent={
        inlineEnvironmentFilter ? (
          <AndroidScopeFilters
            pill
            environment={{
              title: filterMenu.title,
              label: androidEnvironmentChipLabel,
              accessibilityValue: environmentLabel,
              active:
                selectedEnvironmentIds !== null || (!showingLimits && hiddenProviders.size > 0),
              actions: menuActionsFromAppBarItems(filterMenu.items),
            }}
            onSelect={(id) => findAppBarMenuItem(filterMenu.items, id)?.onPress()}
          />
        ) : undefined
      }
      actions={
        showingLimits || canReadDiagnostics
          ? [
              {
                icon: "arrow.clockwise",
                accessibilityLabel: showingLimits ? gt`Refresh limits` : gt`Refresh usage`,
                disabled: showingLimits ? limits.refreshing || !limits.canRefresh : refreshingUsage,
                onPress: showingLimits ? () => void limits.refresh() : refreshWindow,
              },
            ]
          : undefined
      }
      trailing={
        props.headerTrailing || (Platform.OS === "android" && props.workspace) ? (
          <>
            {props.headerTrailing}
            {Platform.OS === "android" && props.workspace ? (
              <AndroidHeaderIconButton
                accessibilityLabel={gt`Settings`}
                icon="gearshape"
                onPress={() => selectTab("settings")}
              />
            ) : null}
          </>
        ) : undefined
      }
      menus={!inlineEnvironmentFilter && showEnvironmentFilter ? [filterMenu] : undefined}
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
            {wide ? (
              <View className="flex-row items-center gap-3">
                {showingLimits ? (
                  <View className="flex-1" />
                ) : (
                  <SegmentedControl
                    options={windowOptions}
                    selected={windowDays}
                    onSelect={selectWindow}
                    size="compact"
                    className="flex-1"
                  />
                )}
                <SegmentedControl
                  options={viewOptions}
                  selected={view}
                  onSelect={setView}
                  size="compact"
                  role="tab"
                  className="flex-1"
                />
              </View>
            ) : (
              <SegmentedControl
                options={viewOptions}
                selected={view}
                onSelect={setView}
                role="tab"
              />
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
                  {wide ? null : (
                    <SegmentedControl
                      options={windowOptions}
                      selected={windowDays}
                      onSelect={selectWindow}
                      size="compact"
                    />
                  )}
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
                    selectedEnvironments.some((environment) => environment.error !== null) ? (
                      <View className="gap-2 py-16">
                        {selectedEnvironments.map((environment) =>
                          environment.error === null ? null : (
                            <Text
                              key={environment.environmentId}
                              className="text-center text-base text-foreground-muted"
                            >
                              {selectedEnvironments.length > 1 ? `${environment.label}: ` : null}
                              {environment.error}
                            </Text>
                          ),
                        )}
                      </View>
                    ) : (
                      <Text className="py-16 text-center text-base text-foreground-muted">
                        {gt`No usage data available from the selected environments.`}
                      </Text>
                    )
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
                            <View
                              className={cn(
                                "w-72 gap-4 bg-grouped-card p-4",
                                Platform.OS === "ios" && "border-continuous",
                              )}
                              style={{
                                borderRadius:
                                  Platform.OS === "android"
                                    ? MOBILE_SHAPE.group.android
                                    : MOBILE_SHAPE.group.ios,
                              }}
                            >
                              <UsageSummary merged={merged} metric={metric} />
                              <ProviderUsageRows
                                entries={merged.providers}
                                metric={metric}
                                providerOrder={orderedUsageProviders}
                              />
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
                        <ModelsSection merged={merged} metric={metric} columns={wide ? 2 : 1} />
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
      <Animated.View style={dimStyle} className="gap-4" accessibilityState={{ busy: dimmed }}>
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
  readonly providerOrder: readonly UsageProviderKind[];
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
  const t = useUiTranslation();
  const { merged, metric } = props;
  const locale = useLocale();
  const hasActivity = props.daily.some((period) => period.totalTokens > 0);
  const [fillHeight, setFillHeight] = useState(0);
  const height = props.fill ? Math.max(fillHeight, props.height) : props.height;
  const chart = hasActivity ? (
    <UsageDailyChart
      days={props.days}
      daily={props.daily}
      metric={metric}
      height={height}
      providerOrder={props.providerOrder}
    />
  ) : (
    <View style={{ height }} className="items-center justify-center">
      <Text className="text-base text-foreground-muted">{t("No activity in this window.")}</Text>
    </View>
  );

  return (
    <View
      className={cn(
        "gap-4 bg-grouped-card p-4",
        Platform.OS === "ios" && "border-continuous",
        props.fill && "flex-1",
      )}
      style={{
        borderRadius:
          Platform.OS === "android" ? MOBILE_SHAPE.group.android : MOBILE_SHAPE.group.ios,
      }}
    >
      {props.title ? (
        <Text className="text-sm font-t3-medium text-foreground">{props.title}</Text>
      ) : (
        <UsageSummary merged={merged} metric={metric} />
      )}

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
      {props.title ? null : (
        <ProviderUsageRows
          entries={merged.providers}
          metric={metric}
          providerOrder={props.providerOrder}
        />
      )}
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

function ProviderUsageRows({
  entries,
  metric,
  providerOrder,
}: {
  readonly entries: MergedUsage["providers"];
  readonly metric: UsageChartMetric;
  readonly providerOrder: readonly UsageProviderKind[];
}) {
  const colors = useProviderColors();
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  if (entries.length === 0) return null;
  const cost = metric === "cost";
  const rankByProvider = new Map(providerOrder.map((provider, index) => [provider, index]));
  // Hermes lacks toSorted.
  const ordered = [...entries].sort(
    (a, b) =>
      (rankByProvider.get(a.provider) ?? Number.MAX_SAFE_INTEGER) -
      (rankByProvider.get(b.provider) ?? Number.MAX_SAFE_INTEGER),
  );

  return (
    <View className="flex-row flex-wrap gap-y-4">
      {ordered.map((entry) => {
        const { provider } = entry;
        const amount = formatUsd(entry.costUsd, locale);
        const tokens = formatTokens(entry.totalTokens, locale);
        const share = formatPercent(cost ? entry.costShare : entry.tokenShare, undefined, locale);
        const name = PROVIDER_LABEL[provider];
        const detail = sessionLabel(entry.sessions, locale, m);
        const spokenTokens = tokenLabel(
          entry.totalTokens,
          formatCount(entry.totalTokens, locale),
          m,
        );
        return (
          <View
            key={provider}
            accessible
            accessibilityLabel={[
              name,
              detail,
              cost ? amount : spokenTokens,
              cost ? gt`${{ share }} of cost` : gt`${{ share }} of tokens`,
              cost ? spokenTokens : amount,
            ]
              .filter(Boolean)
              .join(", ")}
            className="w-full flex-row items-center gap-3"
          >
            <ProviderIcon provider={provider === "claude" ? "claudeAgent" : provider} size={20} />
            <View className="min-w-0 flex-1 gap-0.5">
              <Text className="text-base font-t3-medium text-foreground" numberOfLines={2}>
                {name}
              </Text>
              <View className="flex-row items-center gap-1.5">
                <View
                  className="size-2 rounded-full"
                  style={{ backgroundColor: colors[provider] }}
                />
                <Text className="shrink text-sm tabular-nums text-foreground-muted">
                  {[share, detail].filter(Boolean).join(" · ")}
                </Text>
              </View>
            </View>
            <View className="max-w-[46%] items-end gap-0.5">
              <Text className="text-base font-t3-medium tabular-nums text-foreground">
                {cost ? amount : tokens}
              </Text>
              <Text className="text-sm tabular-nums text-foreground-muted">
                {cost ? tokenLabel(entry.totalTokens, tokens, m) : amount}
              </Text>
            </View>
          </View>
        );
      })}
    </View>
  );
}

function TotalsSection(props: {
  readonly merged: MergedUsage;
  readonly isPast24Hours: boolean;
  readonly columns: number;
}) {
  const t = useUiTranslation();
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
    <ListSection title={gt`Totals`}>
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
        {merged.outputTokensPerSecond === undefined ? null : (
          <MetricCell
            columns={props.columns}
            label={t("Average output speed")}
            value={t("{rate} tokens/s", {
              rate: Math.round(merged.outputTokensPerSecond * 10) / 10,
            })}
          />
        )}
      </View>
    </ListSection>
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
    { label: gt`Standard`, value: speedCost.standard, color: colors.standard },
    { label: gt`Fast`, value: speedCost.fast, color: colors.fast },
    { label: gt`Ultrafast`, value: speedCost.ultrafast, color: colors.ultrafast },
  ];
  if (tokens ? props.merged.totalTokens <= 0 : props.merged.costUsd <= 0) return null;

  return (
    <ListSection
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
    </ListSection>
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
  readonly detail?: string | null;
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

const MODEL_COLLAPSE_THRESHOLD = 5;

function ModelsSection(props: {
  readonly merged: MergedUsage;
  readonly metric: UsageChartMetric;
  readonly columns: 1 | 2;
}) {
  const t = useUiTranslation();
  const { merged, metric } = props;
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const [expanded, setExpanded] = useState(false);
  if (merged.models.length === 0) return null;

  const cost = metric === "cost";
  // Hermes lacks toSorted.
  const ordered = [...merged.models].sort((a, b) =>
    cost
      ? b.costUsd - a.costUsd || b.totalTokens - a.totalTokens
      : b.totalTokens - a.totalTokens || b.costUsd - a.costUsd,
  );
  const canCollapse = ordered.length > MODEL_COLLAPSE_THRESHOLD;
  const visible = canCollapse && !expanded ? ordered.slice(0, MODEL_COLLAPSE_THRESHOLD) : ordered;

  return (
    <ListSection title={gt`By model`}>
      <View className="flex-row flex-wrap">
        {visible.map((model, index) => {
          const unpriced = isModelCostUnknown(model);
          const tokens = formatTokens(model.totalTokens, locale);
          const amount = unpriced ? null : formatUsd(model.costUsd, locale);
          const share =
            cost && unpriced
              ? null
              : formatPercent(cost ? model.costShare : model.tokenShare, undefined, locale);
          const formattedTokens = tokenLabel(model.totalTokens, tokens, m);
          const spokenTokens = tokenLabel(
            model.totalTokens,
            formatCount(model.totalTokens, locale),
            m,
          );
          const detail =
            metric === "tokens"
              ? [share, amount].filter(Boolean).join(" · ")
              : [share, formattedTokens].filter(Boolean).join(" · ");
          const speedLabel =
            model.outputTokensPerSecond === undefined
              ? null
              : t("{rate} tokens/s", {
                  rate: Math.round(model.outputTokensPerSecond * 10) / 10,
                });
          const primaryLabel =
            metric === "tokens"
              ? tokens
              : unpriced
                ? gt({ context: "model with no known price" })`Unpriced`
                : (amount ?? "");
          return (
            <View
              key={`${model.provider}:${model.model}`}
              accessible
              accessibilityLabel={[
                model.model,
                PROVIDER_LABEL[model.provider],
                metric === "tokens"
                  ? spokenTokens
                  : unpriced
                    ? gt({ context: "model with no known price" })`Unpriced`
                    : amount,
                share && (cost ? gt`${{ share }} of cost` : gt`${{ share }} of tokens`),
                cost ? spokenTokens : amount,
                speedLabel,
              ]
                .filter(Boolean)
                .join(", ")}
              className={cn(
                "flex-row items-center gap-3 p-4",
                index >= props.columns && "border-t border-border-subtle",
                index % props.columns === 1 && "border-l border-border-subtle",
              )}
              style={{ width: `${100 / props.columns}%` }}
            >
              <ProviderIcon
                provider={model.provider === "claude" ? "claudeAgent" : model.provider}
                size={20}
              />
              <View className="min-w-0 flex-1 gap-0.5">
                <View className="flex-row items-baseline justify-between gap-3">
                  <Text
                    className="min-w-0 flex-1 text-base font-t3-medium text-foreground"
                    numberOfLines={2}
                  >
                    {model.model}
                  </Text>
                  <Text className="shrink-0 text-right text-base font-t3-medium tabular-nums text-foreground">
                    {primaryLabel}
                  </Text>
                </View>
                <View className="flex-row items-baseline justify-between gap-3">
                  <Text
                    className="min-w-0 flex-1 text-sm tabular-nums text-foreground-muted"
                    numberOfLines={1}
                  >
                    {detail}
                  </Text>
                  {speedLabel ? (
                    <Text className="shrink-0 text-right text-sm tabular-nums text-foreground-muted">
                      {speedLabel}
                    </Text>
                  ) : null}
                </View>
              </View>
            </View>
          );
        })}
      </View>
      {canCollapse ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => setExpanded((value) => !value)}
          className="min-h-[48px] items-center justify-center border-t border-border-subtle active:opacity-60"
        >
          <Text className="text-sm font-t3-medium text-foreground-muted">
            {expanded ? gt`Show fewer` : gt`Show all ${{ count: ordered.length }} models`}
          </Text>
        </Pressable>
      ) : null}
    </ListSection>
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
