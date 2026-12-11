import { useAtomValue } from "@effect/atom-react";
import { usageProgress } from "@t3tools/client-runtime/state/usage-progress";
import {
  normalizeUsagePagePreferences,
  selectedUsageEnvironmentSet,
  serializeUsageEnvironmentSelection,
  toggleUsageEnvironment,
  type UsagePagePreferences,
  type UsagePageWindowDays,
} from "@t3tools/client-runtime/usage-preferences";
import { type EnvironmentId, type UsageProviderKind } from "@t3tools/contracts";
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
import { usageSourceMessages } from "@t3tools/shared/usageFormatCopy";
import { CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";
import { collectExternalUsageLinks } from "@t3tools/shared/usageLimitsCopy";
import { isModelCostUnknown, type DailyTotals, type MergedUsage } from "@t3tools/shared/usageMerge";
import { msg, part, plural, type Msg } from "gt-i18n";
import { type ReactNode, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Platform } from "nitro-ui-core";
import { useNavigation } from "nitro-ui-navigation";
import { createListDataSource, List, type ListRenderers, Text, View } from "nitro-ui-renderer";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { preferencesAtom, readPreferences, savePreferences } from "../../state/preferences.ts";
import { useUsage } from "../../state/usage.ts";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import {
  ManageUsage,
  selectPresentations,
  UsageLimitsSection,
  useRefreshLimits,
} from "./UsageLimits.tsx";
import { buildChartDays, type UsageChartMetric } from "./usageChartData.ts";
import { UsageDailyChart } from "./UsageDailyChart.tsx";
import { useProviderColors, useUsageMixColors } from "./usageColors.ts";
import { PROVIDER_LABEL } from "./usageProviders.ts";
import { useSafeArea } from "../../ui/safeArea.ts";

type UsageView = UsageChartMetric | "limits";
const VIEW_OPTIONS = [
  { value: "cost", label: msg({ context: "usage view tab" })`Cost` },
  { value: "tokens", label: msg({ context: "usage view tab" })`Tokens` },
  { value: "limits", label: msg({ context: "usage view tab, subscription limits" })`Limits` },
] as const satisfies readonly { value: UsageView; label: string | Msg }[];

const WINDOW_OPTIONS = [
  { value: 1, label: msg({ context: "short label for the past 24 hours" })`24h` },
  { value: 7, label: msg({ context: "short label for the past 7 days" })`7d` },
  { value: 30, label: msg({ context: "short label for the past 30 days" })`30d` },
  { value: 90, label: msg({ context: "short label for the past 90 days" })`90d` },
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
  const m = useMessages();
  const viewOptions = VIEW_OPTIONS.map((option) => ({ ...option, label: m(option.label) }));
  const windowOptions = WINDOW_OPTIONS.map((option) => ({ ...option, label: m(option.label) }));
  const insets = useSafeArea("left", "right", "bottom");
  const savedUsagePreferences = useAtomValue(
    preferencesAtom,
    (preferences) => preferences.usagePagePreferences,
  );
  const updateUsagePreferences = (
    transform: (current: UsagePagePreferences) => UsagePagePreferences,
  ) => {
    void savePreferences({
      usagePagePreferences: normalizeUsagePagePreferences(
        transform(readPreferences().usagePagePreferences),
      ),
    });
  };
  const view: UsageView = savedUsagePreferences.metric;
  const setView = (metric: UsageView) =>
    updateUsagePreferences((current) => ({ ...current, metric }));
  const savedWindowDays = savedUsagePreferences.windowDays;
  const [windowSelection, setWindowSelection] = useState(() => ({
    days: savedWindowDays,
    window: makeWindow(savedWindowDays, undefined, savedWindowDays === 1 ? "hour" : "day"),
  }));
  if (windowSelection.days !== savedWindowDays) {
    setWindowSelection({
      days: savedWindowDays,
      window: makeWindow(savedWindowDays, undefined, savedWindowDays === 1 ? "hour" : "day"),
    });
  }
  const { days: windowDays, window } = windowSelection;
  const isPast24Hours = windowDays === 1;
  const savedEnvironmentIds = savedUsagePreferences.selectedEnvironmentIds ?? null;
  const selectedEnvironmentIds = useMemo(
    () => selectedUsageEnvironmentSet(savedEnvironmentIds),
    [savedEnvironmentIds],
  );
  const { merged, environments, selectedEnvironments, isPending, refresh } = useUsage(
    window,
    selectedEnvironmentIds,
  );
  const isFocused = useIsFocused();
  const showingLimits = view === "limits";
  const limits = useRefreshLimits(selectedEnvironmentIds, isFocused && showingLimits);
  const sourceMessages = usageSourceMessages(
    selectedEnvironments.flatMap((environment) => environment.summary?.sources ?? []),
    m,
  );
  const canReadDiagnostics = selectedEnvironments.some(
    (environment) => environment.canReadDiagnostics,
  );
  const metric: UsageChartMetric = view === "tokens" ? "tokens" : "cost";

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

  const selectWindow = (days: UsagePageWindowDays) => {
    setWindowSelection({ days, window: makeWindow(days, undefined, days === 1 ? "hour" : "day") });
    updateUsagePreferences((current) => ({ ...current, windowDays: days }));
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
    updateUsagePreferences((current) => ({
      ...current,
      selectedEnvironmentIds:
        id === null
          ? null
          : serializeUsageEnvironmentSelection(
              toggleUsageEnvironment(
                selectedUsageEnvironmentSet(current.selectedEnvironmentIds),
                environments,
                id,
              ),
            ),
    }));

  const environmentFilter = {
    items: [
      {
        id: "all",
        title: m(msg("All environments")),
        group: m(msg("Environments")),
        on: selectedEnvironmentIds === null,
      },
      ...environments.map((environment) => ({
        id: environment.environmentId,
        title: environment.label,
        group: m(msg("Environments")),
        on: selectedEnvironmentIds?.has(environment.environmentId) ?? false,
      })),
    ],
    onSelect: (id: string) =>
      selectEnvironment(
        environments.find((environment) => environment.environmentId === id)?.environmentId ?? null,
      ),
  };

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

  add("view", <SegmentedControl options={viewOptions} selected={view} onSelect={setView} />);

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
        options={windowOptions}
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
          {m(
            msg`Counted once across environments sharing a transcript directory: ${{ sources: merged.duplicateSources.join(", ") }}`,
          )}
        </Text>,
      );
    }
    if (isPending) {
      muted("pending", m(msg("Scanning provider transcripts…")));
    } else if (selectedEnvironments.length === 0) {
      muted(
        "none",
        environments.length === 0
          ? m(msg("Connect an environment to see usage."))
          : m(msg("Select an environment to see usage.")),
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
      <NavigationBar
        title={{ text: m(msg({ context: "screen title" })`Usage`) }}
        railCompose
        {...(showEnvironmentFilter ? { filters: environmentFilter } : {})}
      />
      <List
        dataSource={rows}
        renderers={renderers}
        estimatedItemSize={120}
        showsVerticalScrollIndicator={false}
        contentPadding={{
          left: insets.left + 20,
          right: insets.right + 20,
          top: 8,
          bottom: Platform.OS === "android" ? insets.bottom + 88 : 18,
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

function ChatGptUsageSummary(props: {
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
}) {
  const theme = useTheme();
  const m = useMessages();
  const colors = useProviderColors();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const usage = collectExternalUsageLinks(
    selectPresentations(presentations, props.selectedEnvironmentIds),
    m,
  ).find((link) => link.url === CHATGPT_USAGE_URL);
  if (!usage) return null;
  return (
    <View layout={{ gap: 4 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Dot color={colors.codex} size={10} />
        <Text fontSize={14} color={theme.foreground} layout={{ flex: 1 }}>
          {m(msg("ChatGPT shared usage"))}
        </Text>
        <ManageUsage url={usage.url} />
      </View>
      <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
        {m(
          msg`${{ accounts: usage.accounts.join(", ") }}. Open ChatGPT with the account you connected.`,
        )}
      </Text>
    </View>
  );
}

function UsageSummary(props: { readonly merged: MergedUsage; readonly metric: UsageChartMetric }) {
  const { merged, metric } = props;
  const theme = useTheme();
  const m = useMessages();
  const locale = useFormattingLocale();
  return (
    <View layout={{ gap: 2 }}>
      <Text fontSize={14} color={theme.secondary}>
        {metric === "cost" ? m(msg("Raw token cost")) : m(msg("Processed tokens"))}
      </Text>
      <Text fontSize={36} fontWeight="bold" color={theme.foreground}>
        {metric === "cost"
          ? `${formatUsd(merged.costUsd, locale)}*`
          : formatTokens(merged.totalTokens, locale)}
      </Text>
      <Text fontSize={14} color={theme.secondary}>
        {metric === "cost"
          ? m(msg("* if billed at full API rate"))
          : m(
              msg`${plural({ count: merged.sessions }, { one: part`Across ${{ sessions: formatCount(merged.sessions, locale) }} session`, other: part`Across ${{ sessions: formatCount(merged.sessions, locale) }} sessions` })}`,
            )}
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
  const m = useMessages();
  const colors = useProviderColors();
  const locale = useFormattingLocale();
  const [scrubIndex, setScrubIndex] = useState<number | null>(null);
  const hasActivity = props.daily.some((period) => period.totalTokens > 0);
  const axisLabel = (index: number, day: string) =>
    props.isPast24Hours
      ? formatHourShort(props.days[index] ?? "", props.timeZone)
      : formatDayShort(day, locale);

  const chartDays = buildChartDays(props.days, props.daily, props.metric);
  const scrubbed =
    scrubIndex !== null && scrubIndex >= 0 && scrubIndex < chartDays.length
      ? chartDays[scrubIndex]!
      : null;

  return (
    <View
      layout={{ gap: 16, padding: 16 }}
      style={{ background: theme.groupedCard, cornerRadius: 24, cornerCurve: "continuous" }}
    >
      <View layout={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
        <View layout={{ flex: 1 }}>
          {scrubbed !== null ? (
            <View layout={{ gap: 2 }}>
              <Text fontSize={14} color={theme.secondary}>
                {axisLabel(scrubIndex!, scrubbed.day)}
              </Text>
              <Text fontSize={36} fontWeight="bold" color={theme.foreground}>
                {props.metric === "cost"
                  ? formatUsd(scrubbed.total, locale)
                  : formatTokens(scrubbed.total, locale)}
              </Text>
              <Text fontSize={14} color={theme.secondary} numberOfLines={1} iosRenderer="label">
                {scrubbed.values.length > 0
                  ? scrubbed.values
                      .map(
                        (entry) =>
                          `${PROVIDER_LABEL[entry.provider]} ${
                            props.metric === "cost"
                              ? formatUsd(entry.value, locale)
                              : formatTokens(entry.value, locale)
                          }`,
                      )
                      .join(" · ")
                  : m(msg("No activity in this window."))}
              </Text>
            </View>
          ) : (
            <UsageSummary merged={props.merged} metric={props.metric} />
          )}
        </View>
        {props.progressLabel === null ? null : (
          <Text
            fontSize={14}
            color={theme.working}
            numberOfLines={1}
            iosRenderer="label"
            layout={{ maxWidth: 180 }}
          >
            {props.progressLabel}
          </Text>
        )}
      </View>
      {hasActivity ? (
        <UsageDailyChart
          days={props.days}
          daily={props.daily}
          metric={props.metric}
          height={CHART_HEIGHT}
          onSelectIndex={setScrubIndex}
        />
      ) : (
        <View layout={{ height: CHART_HEIGHT, justifyContent: "center", alignItems: "center" }}>
          <Text fontSize={16} color={theme.secondary}>
            {m(msg("No activity in this window."))}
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
  const m = useMessages();
  const colors = useProviderColors();
  const locale = useFormattingLocale();
  const ordered = [...merged.providers].sort((a, b) =>
    metric === "cost" ? b.costUsd - a.costUsd : b.totalTokens - a.totalTokens,
  );
  return (
    <SectionCard title={m(msg("Providers"))}>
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
                    ? formatUsd(provider.costUsd, locale)
                    : formatTokens(provider.totalTokens, locale)}
                </Text>
              </View>
              <ShareBar share={share} color={colors[provider.provider]} />
              <Text fontSize={14} color={theme.secondary}>
                {metric === "cost"
                  ? m(
                      msg`${{ share: formatPercent(share, undefined, locale) }} of cost · ${{ tokens: formatTokens(provider.totalTokens, locale) }} tokens`,
                    )
                  : m(
                      msg`${{ share: formatPercent(share, undefined, locale) }} of tokens · ${{ cost: formatUsd(provider.costUsd, locale) }}`,
                    )}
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
  const m = useMessages();
  const locale = useFormattingLocale();
  const activePeriods = (props.isPast24Hours ? merged.hourly : merged.daily).filter(
    (period) => period.totalTokens > 0,
  ).length;
  const periodAverage = activePeriods === 0 ? 0 : merged.totalTokens / activePeriods;
  const observedInput = merged.uncachedInputTokens + merged.cachedInputTokens;
  const cachedShare = observedInput === 0 ? 0 : merged.cachedInputTokens / observedInput;
  const cells = [
    {
      label: m(msg("Processed tokens")),
      value: formatTokens(merged.totalTokens, locale),
      detail: props.isPast24Hours
        ? m(msg`${{ tokens: formatTokens(periodAverage, locale) }} per active hour`)
        : m(msg`${{ tokens: formatTokens(periodAverage, locale) }} per active day`),
    },
    {
      label: m(msg("Cache savings")),
      value: formatUsd(merged.costQuality.cacheSavingsUsd, locale),
      detail:
        merged.costUsd > 0
          ? m(
              msg`${{
                ratio: new Intl.NumberFormat(locale, {
                  minimumFractionDigits: 1,
                  maximumFractionDigits: 1,
                }).format(merged.costQuality.cacheSavingsUsd / merged.costUsd),
              }}x the raw cost`,
            )
          : m(
              msg({
                context: "detail under the cache savings amount, compared with full input prices",
              })`vs full input rates`,
            ),
    },
    {
      label: m(msg("Cached input")),
      value: formatTokens(merged.cachedInputTokens, locale),
      detail: m(msg`${{ share: formatPercent(cachedShare, undefined, locale) }} of observed input`),
    },
    {
      label: m(msg("Uncached input")),
      value: formatTokens(merged.uncachedInputTokens, locale),
      detail: m(msg`${{ tokens: formatTokens(merged.cacheCreationTokens, locale) }} cache writes`),
    },
    {
      label: m(msg({ context: "output tokens" })`Output`),
      value: formatTokens(merged.outputTokens, locale),
      detail: m(msg`incl. ${{ tokens: formatTokens(merged.reasoningTokens, locale) }} reasoning`),
    },
    {
      label: m(msg({ context: "share of usage records with no known price" })`Unpriced`),
      value: formatPercent(merged.costQuality.unpricedShare, undefined, locale),
      detail: m(
        msg({
          context: "detail under a percentage of usage records that have no known price",
        })`of records, excluded from cost`,
      ),
    },
  ];
  const pairs = [cells.slice(0, 2), cells.slice(2, 4), cells.slice(4, 6)];
  return (
    <SectionCard title={m(msg("Totals"))}>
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
  readonly locale: string;
}) {
  const theme = useTheme();
  const visible = props.segments.filter((segment) => segment.value > 0);
  const total = visible.reduce((sum, segment) => sum + segment.value, 0);
  if (total <= 0) return null;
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
            // Grow by percent share: flex-grow values summing under 1 leave part of the track empty.
            layout={{ flex: (segment.value / total) * 100 }}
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
              {formatUsd(segment.value, props.locale)}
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
  const m = useMessages();
  const locale = useFormattingLocale();
  return (
    <SectionCard title={m(msg({ context: "section heading" })`Cost`)}>
      <CostShareBar
        label={m(msg("By type"))}
        locale={locale}
        segments={[
          {
            label: m(msg({ context: "input tokens" })`Input`),
            value: categoryCost.input,
            color: colors.input,
          },
          { label: m(msg("Cache read")), value: categoryCost.cacheRead, color: colors.cacheRead },
          {
            label: m(msg("Cache write")),
            value: categoryCost.cacheWrite,
            color: colors.cacheWrite,
          },
          {
            label: m(msg({ context: "output tokens" })`Output`),
            value: categoryCost.output,
            color: colors.output,
          },
          // Reported cost with no rates to split it, or from older servers. Below a cent it is rounding.
          {
            label: m(msg({ context: "cost category" })`Other`),
            value: categoryCost.unsplit >= 0.005 ? categoryCost.unsplit : 0,
            color: colors.other,
          },
        ]}
      />
      {speedCost.fast + speedCost.ultrafast > 0 ? (
        <View>
          <Hairline />
          <CostShareBar
            label={m(msg("By speed"))}
            locale={locale}
            aside={m(msg`${{ cost: formatUsd(speedCost.premium, locale) }} premium`)}
            segments={[
              {
                label: m(msg({ context: "model speed tier" })`Standard`),
                value: speedCost.standard,
                color: colors.standard,
              },
              {
                label: m(msg({ context: "model speed tier" })`Fast`),
                value: speedCost.fast,
                color: colors.fast,
              },
              {
                label: m(msg({ context: "model speed tier" })`Ultrafast`),
                value: speedCost.ultrafast,
                color: colors.ultrafast,
              },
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
  const m = useMessages();
  const colors = useProviderColors();
  const locale = useFormattingLocale();
  const ordered = [...merged.models].sort((a, b) =>
    metric === "cost"
      ? b.costUsd - a.costUsd || b.totalTokens - a.totalTokens
      : b.totalTokens - a.totalTokens || b.costUsd - a.costUsd,
  );
  return (
    <SectionCard title={m(msg("By model"))}>
      {ordered.map((model, index) => {
        const unknown = isModelCostUnknown(model);
        const detail =
          metric === "tokens"
            ? unknown
              ? m(
                  msg`${{ share: formatPercent(model.tokenShare, undefined, locale) }} of tokens · no known rates`,
                )
              : m(
                  msg`${{ share: formatPercent(model.tokenShare, undefined, locale) }} of tokens · ${{ cost: formatUsd(model.costUsd, locale) }}`,
                )
            : unknown
              ? m(
                  msg`no known rates · ${{ tokens: formatTokens(model.totalTokens, locale) }} tokens`,
                )
              : m(
                  msg`${{ share: formatPercent(model.costShare, undefined, locale) }} of cost · ${{ tokens: formatTokens(model.totalTokens, locale) }} tokens`,
                );
        return (
          <View key={`${model.provider}:${model.model}`}>
            {index > 0 ? <Hairline /> : null}
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 12, padding: 16 }}>
              <Dot color={colors[model.provider]} size={10} />
              <View layout={{ flex: 1, gap: 2 }}>
                <Text fontSize={16} color={theme.foreground} numberOfLines={1} iosRenderer="label">
                  {model.model}
                </Text>
                <Text fontSize={14} color={theme.secondary} numberOfLines={1} iosRenderer="label">
                  {detail}
                </Text>
              </View>
              <Text fontSize={16} color={theme.foreground}>
                {metric === "tokens"
                  ? formatTokens(model.totalTokens, locale)
                  : unknown
                    ? m(msg({ context: "model with no known price" })`Unpriced`)
                    : formatUsd(model.costUsd, locale)}
              </Text>
            </View>
          </View>
        );
      })}
    </SectionCard>
  );
}
