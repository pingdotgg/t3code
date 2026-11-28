import { useAtomValue } from "@effect/atom-react";
import {
  updatingProvidersLabel,
  usageEnvironmentProgress,
  usageProgress,
} from "@t3tools/client-runtime/state/usage-progress";
import {
  type EnvironmentId,
  USAGE_CONTRACT_VERSION,
  type UsageProviderKind,
} from "@t3tools/contracts";
import {
  enumerateDays,
  enumerateHourStarts,
  formatCount,
  formatDayShort,
  formatHourShort,
  formatPercent,
  formatTokens,
  formatUsd,
  makeWindow,
} from "@t3tools/shared/usageFormat";
import { formatUsageContractMismatch, usageSourceMessages } from "@t3tools/shared/usageFormatCopy";
import { CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";
import { collectExternalUsageLinks } from "@t3tools/shared/usageLimitsCopy";
import {
  isCompatibleUsageContractVersion,
  isModelCostUnknown,
  type DailyTotals,
  type MergedUsage,
} from "@t3tools/shared/usageMerge";
import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useNavigation } from "react-nitro-navigation";
import {
  createListDataSource,
  List,
  type ListRenderers,
  Text,
  useSafeAreaInsets,
  View,
} from "react-nitro-renderer";

import { environmentPresentations } from "../../state/environments.ts";
import { type EnvironmentUsageStatus, useUsage } from "../../state/usage.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import {
  ManageUsage,
  selectPresentations,
  UsageLimitsSection,
  useRefreshLimits,
} from "./UsageLimits.tsx";
import { buildChartBars, type UsageChartMetric } from "./usageChartData.ts";
import { useProviderColors, useUsageMixColors } from "./usageColors.ts";
import { toggleUsageEnvironment } from "./usageEnvironmentSelection.ts";
import { PROVIDER_LABEL } from "./usageProviders.ts";

type UsageView = UsageChartMetric | "limits";
const VIEW_OPTIONS = [
  { value: "cost", label: "Cost" },
  { value: "tokens", label: "Tokens" },
  { value: "limits", label: "Limits" },
] as const satisfies readonly { value: UsageView; label: string }[];

const WINDOW_OPTIONS = [
  { value: 1, label: "24h" },
  { value: 7, label: "7d" },
  { value: 30, label: "30d" },
  { value: 90, label: "90d" },
] as const;

const CHART_HEIGHT = 180;
const providerLabel = (provider: UsageProviderKind) => PROVIDER_LABEL[provider];

type Blocks = { block: { readonly node: ReactNode } };
const renderers: ListRenderers<Blocks> = { block: ({ item }) => item.data.node };

function useIsFocused(): boolean {
  const navigation = useNavigation();
  return useSyncExternalStore(
    (onChange) => {
      const offFocus = navigation.addListener("focus", onChange);
      const offBlur = navigation.addListener("blur", onChange);
      return () => {
        offFocus();
        offBlur();
      };
    },
    () => navigation.isFocused(),
  );
}

export function UsageScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const [view, setView] = useState<UsageView>("limits");
  const [windowSelection, setWindowSelection] = useState(() => ({
    days: 30,
    window: makeWindow(30),
  }));
  const { days: windowDays, window } = windowSelection;
  const isPast24Hours = windowDays === 1;
  const [selectedEnvironmentIds, setSelectedEnvironmentIds] =
    useState<ReadonlySet<EnvironmentId> | null>(null);
  const [filterOpen, setFilterOpen] = useState(false);
  const { merged, environments, selectedEnvironments, isPending, refresh } = useUsage(
    window,
    selectedEnvironmentIds,
  );
  const isFocused = useIsFocused();
  const showingLimits = view === "limits";
  const limits = useRefreshLimits(selectedEnvironmentIds, isFocused && showingLimits);
  const sourceMessages = usageSourceMessages(
    selectedEnvironments.flatMap((environment) => environment.summary?.sources ?? []),
  );
  const canReadDiagnostics = selectedEnvironments.some(
    (environment) => environment.canReadDiagnostics,
  );
  const metric: UsageChartMetric = view === "tokens" ? "tokens" : "cost";

  const [refreshingUsage, setRefreshingUsage] = useState(false);
  const refreshingRef = useRef(false);
  const progress = usageProgress(selectedEnvironments, {
    refreshing: refreshingUsage,
    providerLabel,
  });

  const selectWindow = (days: number) =>
    setWindowSelection({ days, window: makeWindow(days, undefined, days === 1 ? "hour" : "day") });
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

  const chartDays =
    isPast24Hours && window.sinceTime !== undefined && window.untilTime !== undefined
      ? enumerateHourStarts(window.sinceTime, window.untilTime)
      : enumerateDays(window.sinceDay, window.untilDay);
  const chartTotals: readonly DailyTotals[] = isPast24Hours
    ? merged.hourly.map((hour) => ({
        day: hour.hourStart,
        costUsd: hour.costUsd,
        totalTokens: hour.totalTokens,
        byProvider: hour.byProvider,
      }))
    : merged.daily;

  const showEnvironmentFilter = environments.length > 1 || selectedEnvironmentIds !== null;
  const selectEnvironment = (id: EnvironmentId | null) =>
    setSelectedEnvironmentIds((selected) =>
      id === null ? null : toggleUsageEnvironment(selected, environments, id),
    );

  const blocks: { key: string; node: ReactNode }[] = [];
  const add = (key: string, node: ReactNode) => blocks.push({ key, node });
  const muted = (key: string, text: string) =>
    add(
      key,
      <Text
        fontSize={16}
        color={theme.secondary}
        textAlign="center"
        numberOfLines={0}
        layout={{ paddingTop: 64, paddingBottom: 64 }}
      >
        {text}
      </Text>,
    );

  add(
    "header",
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        paddingTop: 12,
        paddingBottom: 8,
        paddingLeft: 4,
      }}
    >
      <Text fontSize={30} fontWeight="bold" color={theme.foreground} layout={{ flex: 1 }}>
        Usage
      </Text>
      {showEnvironmentFilter ? (
        <Pressable
          onPress={() => setFilterOpen((open) => !open)}
          layout={{ width: 44, height: 44, justifyContent: "center", alignItems: "center" }}
        >
          <Icon
            name={
              selectedEnvironmentIds === null
                ? "line.3.horizontal.decrease"
                : "line.3.horizontal.decrease.circle.fill"
            }
            size={22}
            color={theme.primary}
          />
        </Pressable>
      ) : null}
    </View>,
  );
  if (showEnvironmentFilter && filterOpen) {
    add(
      "environments",
      <EnvironmentFilter
        environments={environments}
        selectedEnvironmentIds={selectedEnvironmentIds}
        refreshing={refreshingUsage}
        onSelect={selectEnvironment}
      />,
    );
  }
  add("view", <SegmentedControl options={VIEW_OPTIONS} selected={view} onSelect={setView} />);

  if (showingLimits) {
    add(
      "limits",
      <UsageLimitsSection
        now={limits.now}
        failedLabels={limits.failedLabels}
        selectedEnvironmentIds={selectedEnvironmentIds}
      />,
    );
  } else {
    add(
      "window",
      <SegmentedControl
        options={WINDOW_OPTIONS}
        selected={windowDays}
        onSelect={selectWindow}
        compact
      />,
    );
    add("chatgpt", <ChatGptUsageSummary selectedEnvironmentIds={selectedEnvironmentIds} />);
    if (merged.duplicateSources.length > 0) {
      add(
        "duplicates",
        <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
          {`Counted once across environments sharing a transcript directory: ${merged.duplicateSources.join(", ")}`}
        </Text>,
      );
    }
    if (isPending) {
      muted("pending", "Scanning provider transcripts…");
    } else if (selectedEnvironments.length === 0) {
      muted(
        "none",
        environments.length === 0
          ? "Connect an environment to see usage."
          : "Select an environment to see usage.",
      );
    } else if (!canReadDiagnostics) {
      add(
        "denied",
        <View layout={{ gap: 8, paddingTop: 64, paddingBottom: 64 }}>
          {selectedEnvironments.map((environment) => (
            <Text
              key={environment.environmentId}
              fontSize={16}
              color={theme.secondary}
              textAlign="center"
              numberOfLines={0}
            >
              {`${selectedEnvironments.length > 1 ? `${environment.label}: ` : ""}${environment.error ?? ""}`}
            </Text>
          ))}
        </View>,
      );
    } else {
      for (const message of sourceMessages) {
        add(
          `source:${message}`,
          <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
            {message}
          </Text>,
        );
      }
      const dim = (node: ReactNode) => (
        <View style={{ opacity: progress.dimmed ? 0.5 : 1 }}>{node}</View>
      );
      add(
        "chart",
        dim(
          <ChartCard
            merged={merged}
            days={chartDays}
            daily={chartTotals}
            metric={metric}
            isPast24Hours={isPast24Hours}
            sinceDay={window.sinceDay}
            untilDay={window.untilDay}
            timeZone={window.timeZone}
            progressLabel={progress.label}
          />,
        ),
      );
      if (merged.providers.length > 0) {
        add("providers", dim(<ProviderSection merged={merged} metric={metric} />));
      }
      add("totals", dim(<TotalsSection merged={merged} isPast24Hours={isPast24Hours} />));
      if (merged.costUsd > 0) add("cost", dim(<CostSection merged={merged} />));
      if (merged.models.length > 0) {
        add("models", dim(<ModelsSection merged={merged} metric={metric} />));
      }
    }
  }

  const [rows] = useState(() => createListDataSource<Blocks>());
  // The native List owns its rows outside React.
  useEffect(() => {
    rows.replaceData(
      blocks.map((block) => ({ type: "block", key: block.key, data: { node: block.node } })),
    );
  });

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <List
        dataSource={rows}
        renderers={renderers}
        estimatedItemSize={120}
        showsVerticalScrollIndicator={false}
        contentPadding={{
          top: insets.top,
          bottom: Math.max(insets.bottom, 18) + 18,
          left: 20,
          right: 20,
        }}
        layout={{ flex: 1 }}
        {...(showingLimits || canReadDiagnostics
          ? {
              refreshControl: {
                refreshing: showingLimits ? limits.refreshing : refreshingUsage,
                onRefresh: showingLimits ? () => void limits.refresh() : refreshWindow,
              },
            }
          : {})}
      />
    </View>
  );
}

function SectionCard(props: { readonly title?: string; readonly children: ReactNode }) {
  const theme = useTheme();
  return (
    <View layout={{ gap: 8, paddingTop: 12 }}>
      {props.title === undefined ? null : (
        <Text fontSize={15} color={theme.secondary} layout={{ paddingLeft: 20 }}>
          {props.title}
        </Text>
      )}
      <View
        layout={{ overflow: "hidden" }}
        style={{ background: theme.groupedCard, cornerRadius: 24, cornerCurve: "continuous" }}
      >
        {props.children}
      </View>
    </View>
  );
}

function Hairline() {
  const theme = useTheme();
  return <View layout={{ height: 1 }} style={{ background: theme.separator }} />;
}

function Dot(props: { readonly color: string; readonly size: number; readonly square?: boolean }) {
  return (
    <View
      layout={{ width: props.size, height: props.size }}
      style={{
        background: props.color,
        cornerRadius: props.square === true ? 2 : props.size / 2,
      }}
    />
  );
}

function EnvironmentFilter(props: {
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly refreshing: boolean;
  readonly onSelect: (id: EnvironmentId | null) => void;
}) {
  const theme = useTheme();
  const { selectedEnvironmentIds } = props;
  const row = (input: {
    key: string;
    title: string;
    subtitle?: string;
    selected: boolean;
    onPress: () => void;
  }) => (
    <Pressable
      key={input.key}
      onPress={input.onPress}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: 52,
        paddingLeft: 18,
        paddingRight: 18,
        paddingTop: 8,
        paddingBottom: 8,
      }}
    >
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={16} color={theme.foreground} numberOfLines={1}>
          {input.title}
        </Text>
        {input.subtitle === undefined ? null : (
          <Text fontSize={13} color={theme.secondary} numberOfLines={2}>
            {input.subtitle}
          </Text>
        )}
      </View>
      {input.selected ? <Icon name="checkmark" size={16} color={theme.primary} /> : null}
    </Pressable>
  );
  return (
    <SectionCard title="Filter usage environments">
      {row({
        key: "all",
        title: "All environments",
        selected: selectedEnvironmentIds === null,
        onPress: () => props.onSelect(null),
      })}
      {props.environments.map((environment) => (
        <View key={environment.environmentId}>
          <Hairline />
          {row({
            key: environment.environmentId,
            title: environment.label,
            subtitle: usageEnvironmentStatus(environment, props.refreshing),
            selected:
              selectedEnvironmentIds === null ||
              selectedEnvironmentIds.has(environment.environmentId),
            onPress: () => props.onSelect(environment.environmentId),
          })}
        </View>
      ))}
    </SectionCard>
  );
}

function ChatGptUsageSummary(props: {
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
}) {
  const theme = useTheme();
  const colors = useProviderColors();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const usage = collectExternalUsageLinks(
    selectPresentations(presentations, props.selectedEnvironmentIds),
  ).find((link) => link.url === CHATGPT_USAGE_URL);
  if (!usage) return null;
  return (
    <View layout={{ gap: 4 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Dot color={colors.codex} size={10} />
        <Text fontSize={14} color={theme.foreground} layout={{ flex: 1 }}>
          ChatGPT shared usage
        </Text>
        <ManageUsage url={usage.url} />
      </View>
      <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
        {`${usage.accounts.join(", ")}. Open ChatGPT with the account you connected.`}
      </Text>
    </View>
  );
}

function UsageSummary(props: { readonly merged: MergedUsage; readonly metric: UsageChartMetric }) {
  const { merged, metric } = props;
  const theme = useTheme();
  return (
    <View layout={{ gap: 2 }}>
      <Text fontSize={14} color={theme.secondary}>
        {metric === "cost" ? "Raw token cost" : "Processed tokens"}
      </Text>
      <Text fontSize={36} fontWeight="bold" color={theme.foreground}>
        {metric === "cost" ? `${formatUsd(merged.costUsd)}*` : formatTokens(merged.totalTokens)}
      </Text>
      <Text fontSize={14} color={theme.secondary}>
        {metric === "cost"
          ? "* if billed at full API rate"
          : `Across ${formatCount(merged.sessions)} ${merged.sessions === 1 ? "session" : "sessions"}`}
      </Text>
    </View>
  );
}

function ChartCard(props: {
  readonly merged: MergedUsage;
  readonly days: readonly string[];
  readonly daily: readonly DailyTotals[];
  readonly metric: UsageChartMetric;
  readonly isPast24Hours: boolean;
  readonly sinceDay: string;
  readonly untilDay: string;
  readonly timeZone: string;
  readonly progressLabel: string | null;
}) {
  const theme = useTheme();
  const colors = useProviderColors();
  const hasActivity = props.daily.some((period) => period.totalTokens > 0);
  const axisLabel = (index: number, day: string) =>
    props.isPast24Hours
      ? formatHourShort(props.days[index] ?? "", props.timeZone)
      : formatDayShort(day);

  return (
    <View
      layout={{ gap: 16, padding: 16 }}
      style={{ background: theme.groupedCard, cornerRadius: 24, cornerCurve: "continuous" }}
    >
      <View layout={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
        <View layout={{ flex: 1 }}>
          <UsageSummary merged={props.merged} metric={props.metric} />
        </View>
        {props.progressLabel === null ? null : (
          <Text fontSize={14} color={theme.working} numberOfLines={1} layout={{ maxWidth: 180 }}>
            {props.progressLabel}
          </Text>
        )}
      </View>
      {hasActivity ? (
        <View
          layout={{ height: CHART_HEIGHT, flexDirection: "row", alignItems: "flex-end", gap: 1 }}
        >
          {buildChartBars(props.days, props.daily, props.metric, CHART_HEIGHT).map((bar) => (
            <View
              key={bar.day}
              layout={{
                flex: 1,
                height: bar.height,
                flexDirection: "column-reverse",
                overflow: "hidden",
              }}
              style={{ cornerRadius: 2, maskedCorners: ["topLeft", "topRight"] }}
            >
              {bar.segments.map((segment) => (
                <View
                  key={segment.provider}
                  layout={{ height: segment.height }}
                  style={{ background: colors[segment.provider] }}
                />
              ))}
            </View>
          ))}
        </View>
      ) : (
        <View layout={{ height: CHART_HEIGHT, justifyContent: "center", alignItems: "center" }}>
          <Text fontSize={16} color={theme.secondary}>
            No activity in this window.
          </Text>
        </View>
      )}
      <View layout={{ gap: 8 }}>
        <View layout={{ flexDirection: "row", justifyContent: "space-between" }}>
          <Text fontSize={12} color={theme.tertiary}>
            {axisLabel(0, props.sinceDay)}
          </Text>
          <Text fontSize={12} color={theme.tertiary}>
            {axisLabel(props.days.length - 1, props.untilDay)}
          </Text>
        </View>
        <View
          layout={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            columnGap: 16,
            rowGap: 4,
          }}
        >
          {props.merged.providers.map((provider) => (
            <View
              key={provider.provider}
              layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}
            >
              <Dot color={colors[provider.provider]} size={8} />
              <Text fontSize={12} color={theme.secondary}>
                {PROVIDER_LABEL[provider.provider]}
              </Text>
            </View>
          ))}
        </View>
      </View>
    </View>
  );
}

function ShareBar(props: { readonly share: number; readonly color: string }) {
  const theme = useTheme();
  return (
    <View
      layout={{ height: 4, flexDirection: "row", overflow: "hidden" }}
      style={{ background: theme.subtle, cornerRadius: 2 }}
    >
      <View layout={{ flex: props.share }} style={{ background: props.color, cornerRadius: 2 }} />
      <View layout={{ flex: 1 - props.share }} />
    </View>
  );
}

function ProviderSection(props: {
  readonly merged: MergedUsage;
  readonly metric: UsageChartMetric;
}) {
  const { merged, metric } = props;
  const theme = useTheme();
  const colors = useProviderColors();
  const ordered = [...merged.providers].sort((a, b) =>
    metric === "cost" ? b.costUsd - a.costUsd : b.totalTokens - a.totalTokens,
  );
  return (
    <SectionCard title="Providers">
      {ordered.map((provider, index) => {
        const share = metric === "cost" ? provider.costShare : provider.tokenShare;
        return (
          <View key={provider.provider}>
            {index > 0 ? <Hairline /> : null}
            <View layout={{ gap: 8, padding: 16 }}>
              <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Dot color={colors[provider.provider]} size={10} />
                <Text fontSize={18} color={theme.foreground} layout={{ flex: 1 }}>
                  {PROVIDER_LABEL[provider.provider]}
                </Text>
                <Text fontSize={18} color={theme.foreground}>
                  {metric === "cost"
                    ? formatUsd(provider.costUsd)
                    : formatTokens(provider.totalTokens)}
                </Text>
              </View>
              <ShareBar share={share} color={colors[provider.provider]} />
              <Text fontSize={14} color={theme.secondary}>
                {metric === "cost"
                  ? `${formatPercent(share)} of cost · ${formatTokens(provider.totalTokens)} tokens`
                  : `${formatPercent(share)} of tokens · ${formatUsd(provider.costUsd)}`}
              </Text>
            </View>
          </View>
        );
      })}
    </SectionCard>
  );
}

function MetricCell(props: {
  readonly label: string;
  readonly value: string;
  readonly detail: string;
}) {
  const theme = useTheme();
  return (
    <View layout={{ flex: 1, gap: 2, padding: 16 }}>
      <Text fontSize={14} color={theme.secondary}>
        {props.label}
      </Text>
      <Text fontSize={20} fontWeight="medium" color={theme.foreground}>
        {props.value}
      </Text>
      <Text fontSize={12} color={theme.tertiary} numberOfLines={0}>
        {props.detail}
      </Text>
    </View>
  );
}

function TotalsSection(props: { readonly merged: MergedUsage; readonly isPast24Hours: boolean }) {
  const { merged } = props;
  const activePeriods = (props.isPast24Hours ? merged.hourly : merged.daily).filter(
    (period) => period.totalTokens > 0,
  ).length;
  const periodAverage = activePeriods === 0 ? 0 : merged.totalTokens / activePeriods;
  const observedInput = merged.uncachedInputTokens + merged.cachedInputTokens;
  const cachedShare = observedInput === 0 ? 0 : merged.cachedInputTokens / observedInput;
  const cells = [
    {
      label: "Processed tokens",
      value: formatTokens(merged.totalTokens),
      detail: `${formatTokens(periodAverage)} per active ${props.isPast24Hours ? "hour" : "day"}`,
    },
    {
      label: "Cache savings",
      value: formatUsd(merged.costQuality.cacheSavingsUsd),
      detail:
        merged.costUsd > 0
          ? `${(merged.costQuality.cacheSavingsUsd / merged.costUsd).toFixed(1)}x the raw cost`
          : "vs full input rates",
    },
    {
      label: "Cached input",
      value: formatTokens(merged.cachedInputTokens),
      detail: `${formatPercent(cachedShare)} of observed input`,
    },
    {
      label: "Uncached input",
      value: formatTokens(merged.uncachedInputTokens),
      detail: `${formatTokens(merged.cacheCreationTokens)} cache writes`,
    },
    {
      label: "Output",
      value: formatTokens(merged.outputTokens),
      detail: `incl. ${formatTokens(merged.reasoningTokens)} reasoning`,
    },
    {
      label: "Unpriced",
      value: formatPercent(merged.costQuality.unpricedShare),
      detail: "of records, excluded from cost",
    },
  ];
  const pairs = [cells.slice(0, 2), cells.slice(2, 4), cells.slice(4, 6)];
  return (
    <SectionCard title="Totals">
      {pairs.map((pair) => (
        <View key={pair[0]!.label} layout={{ flexDirection: "row" }}>
          {pair.map((cell) => (
            <MetricCell key={cell.label} {...cell} />
          ))}
        </View>
      ))}
    </SectionCard>
  );
}

function CostShareBar(props: {
  readonly label: string;
  readonly segments: readonly { label: string; value: number; color: string }[];
  readonly aside?: string;
}) {
  const theme = useTheme();
  const visible = props.segments.filter((segment) => segment.value > 0);
  if (visible.length === 0) return null;
  return (
    <View layout={{ gap: 12, padding: 16 }}>
      <View layout={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
        <Text fontSize={14} color={theme.secondary}>
          {props.label}
        </Text>
        {props.aside === undefined ? null : (
          <Text fontSize={14} color={theme.secondary}>
            {props.aside}
          </Text>
        )}
      </View>
      <View layout={{ height: 8, flexDirection: "row", gap: 2 }}>
        {visible.map((segment) => (
          <View
            key={segment.label}
            layout={{ flex: segment.value }}
            style={{ background: segment.color, cornerRadius: 2 }}
          />
        ))}
      </View>
      <View layout={{ flexDirection: "row", flexWrap: "wrap", columnGap: 16, rowGap: 6 }}>
        {visible.map((segment) => (
          <View key={segment.label} layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Dot color={segment.color} size={8} square />
            <Text fontSize={14} color={theme.secondary}>
              {segment.label}
            </Text>
            <Text fontSize={14} color={theme.foreground}>
              {formatUsd(segment.value)}
            </Text>
          </View>
        ))}
      </View>
    </View>
  );
}

function CostSection(props: { readonly merged: MergedUsage }) {
  const { categoryCost, speedCost } = props.merged;
  const colors = useUsageMixColors();
  return (
    <SectionCard title="Cost">
      <CostShareBar
        label="By type"
        segments={[
          { label: "Input", value: categoryCost.input, color: colors.input },
          { label: "Cache read", value: categoryCost.cacheRead, color: colors.cacheRead },
          { label: "Cache write", value: categoryCost.cacheWrite, color: colors.cacheWrite },
          { label: "Output", value: categoryCost.output, color: colors.output },
          // Reported cost with no rates to split it, or from older servers. Below a cent it is rounding.
          {
            label: "Other",
            value: categoryCost.unsplit >= 0.005 ? categoryCost.unsplit : 0,
            color: colors.other,
          },
        ]}
      />
      {speedCost.fast + speedCost.ultrafast > 0 ? (
        <View>
          <Hairline />
          <CostShareBar
            label="By speed"
            aside={`${formatUsd(speedCost.premium)} premium`}
            segments={[
              { label: "Standard", value: speedCost.standard, color: colors.standard },
              { label: "Fast", value: speedCost.fast, color: colors.fast },
              { label: "Ultrafast", value: speedCost.ultrafast, color: colors.ultrafast },
            ]}
          />
        </View>
      ) : null}
    </SectionCard>
  );
}

function ModelsSection(props: { readonly merged: MergedUsage; readonly metric: UsageChartMetric }) {
  const { merged, metric } = props;
  const theme = useTheme();
  const colors = useProviderColors();
  const ordered = [...merged.models].sort((a, b) =>
    metric === "cost"
      ? b.costUsd - a.costUsd || b.totalTokens - a.totalTokens
      : b.totalTokens - a.totalTokens || b.costUsd - a.costUsd,
  );
  return (
    <SectionCard title="By model">
      {ordered.map((model, index) => {
        const unknown = isModelCostUnknown(model);
        const detail =
          metric === "tokens"
            ? unknown
              ? `${formatPercent(model.tokenShare)} of tokens · no known rates`
              : `${formatPercent(model.tokenShare)} of tokens · ${formatUsd(model.costUsd)}`
            : unknown
              ? `no known rates · ${formatTokens(model.totalTokens)} tokens`
              : `${formatPercent(model.costShare)} of cost · ${formatTokens(model.totalTokens)} tokens`;
        return (
          <View key={`${model.provider}:${model.model}`}>
            {index > 0 ? <Hairline /> : null}
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 12, padding: 16 }}>
              <Dot color={colors[model.provider]} size={10} />
              <View layout={{ flex: 1, gap: 2 }}>
                <Text fontSize={16} color={theme.foreground} numberOfLines={1}>
                  {model.model}
                </Text>
                <Text fontSize={14} color={theme.secondary} numberOfLines={1}>
                  {detail}
                </Text>
              </View>
              <Text fontSize={16} color={theme.foreground}>
                {metric === "tokens"
                  ? formatTokens(model.totalTokens)
                  : unknown
                    ? "Unpriced"
                    : formatUsd(model.costUsd)}
              </Text>
            </View>
          </View>
        );
      })}
    </SectionCard>
  );
}

function usageEnvironmentStatus(environment: EnvironmentUsageStatus, refreshing: boolean): string {
  if (
    environment.summary &&
    !isCompatibleUsageContractVersion(environment.summary.contractVersion, USAGE_CONTRACT_VERSION)
  ) {
    return formatUsageContractMismatch(environment.label, {
      direction:
        environment.summary.contractVersion < USAGE_CONTRACT_VERSION
          ? "serverBehind"
          : "clientBehind",
    });
  }
  if (environment.error) {
    return environment.summary ? `${environment.error} Showing saved totals.` : environment.error;
  }
  if (!environment.isConnected) {
    return environment.summary ? "Disconnected · showing saved usage" : "Waiting for connection…";
  }
  const progress = usageEnvironmentProgress(environment, refreshing);
  if (progress.phase === "loading") return "Loading usage…";
  if (progress.phase === "stale") return "Updating usage…";
  if (progress.phase === "partway")
    return updatingProvidersLabel(progress.providers, providerLabel);
  return "Usage up to date";
}
