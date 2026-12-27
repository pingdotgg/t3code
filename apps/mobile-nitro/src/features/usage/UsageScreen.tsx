import { useAtomValue } from "@effect/atom-react";
import { isAtomCommandInterrupted, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { toggleUsageProvider } from "@t3tools/client-runtime/state/usage";
import {
  partitionUsageAccessPrompts,
  resolveEffectiveUsageAccessDefaults,
  usageAccessPromptKey,
} from "@t3tools/client-runtime/state/usage-access";
import { usageProgress } from "@t3tools/client-runtime/state/usage-progress";
import {
  normalizeUsagePagePreferences,
  resolveUsageEnvironmentSelection,
  serializeUsageEnvironmentSelection,
  toggleUsageEnvironment,
  type UsagePagePreferences,
  type UsagePageWindowDays,
} from "@t3tools/client-runtime/usage-preferences";
import type { UsageAccessPrompt } from "@t3tools/client-runtime/state/usage-access";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { withProviderUsageAccess } from "@t3tools/contracts/providerInstance";
import type { UsageProviderKind } from "@t3tools/contracts/usage";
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
import { formatCacheSavings, usageSourceMessages } from "@t3tools/shared/usageFormatCopy";
import { CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";
import { collectExternalUsageLinks } from "@t3tools/shared/usageLimitsCopy";
import {
  isModelCostUnknown,
  splitOutputTokens,
  type DailyTotals,
  type MergedUsage,
} from "@t3tools/shared/usageMerge";
import { msg, part, plural, type Msg } from "gt-i18n";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { ListDataSource, List, type ListRenderers, Text, View } from "nitro-ui-renderer";

import { type MessageResolver, useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { environmentCatalog, environmentPresentations } from "../../state/environments.ts";
import { useEnvironmentSymbol } from "../../state/environmentSymbol.ts";
import { preferencesAtom, readPreferences, savePreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { usageAccessPendingAtom, useUsage } from "../../state/usage.ts";
import { useWrappedUnopened } from "../../state/wrappedNotice.ts";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { filterMenu, NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import type { UsageRoutes } from "../../routes.ts";
import { useTheme } from "../../ui/theme.ts";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import {
  ManageUsage,
  selectPresentations,
  useRefreshLimits,
  useUsageLimitBlocks,
} from "./UsageLimits.tsx";
import { UsageAccessCard } from "./UsageAccessCard.tsx";
import { buildChartDays, type UsageChartMetric } from "./usageChartData.ts";
import { UsageDailyChart } from "./UsageDailyChart.tsx";
import { useProviderColors, useUsageMixColors } from "./usageColors.ts";
import { PROVIDER_LABEL, PROVIDER_ORDER } from "./usageProviders.ts";
import { useListBottomPadding } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";

type UsageView = UsageChartMetric | "limits";
const TOKENS_LABEL = msg({ context: "usage view tab" })`Tokens`;
const VIEW_OPTIONS = [
  { value: "cost", label: msg({ context: "usage view tab" })`Cost` },
  { value: "tokens", label: TOKENS_LABEL },
  { value: "limits", label: msg({ context: "usage view tab, subscription limits" })`Limits` },
] as const satisfies readonly { value: UsageView; label: string | Msg }[];

const WINDOW_OPTIONS = [
  { value: 1, label: msg({ context: "short label for the past 24 hours" })`24h` },
  { value: 7, label: msg({ context: "short label for the past 7 days" })`7d` },
  { value: 30, label: msg({ context: "short label for the past 30 days" })`30d` },
  { value: 90, label: msg({ context: "short label for the past 90 days" })`90d` },
] as const;

const CHART_HEIGHT = 156;
const providerLabel = (provider: UsageProviderKind) => PROVIDER_LABEL[provider];

type BlockItem = { readonly node: ReactNode; readonly signature?: string };
type Blocks = { block: BlockItem };
const renderers: ListRenderers<Blocks> = { block: ({ item }) => item.data.node };
const sameBlock = (left: BlockItem, right: BlockItem) =>
  left.signature !== undefined && right.signature !== undefined
    ? left.signature === right.signature
    : left.node === right.node;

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

const updateUsagePreferences = (
  transform: (current: UsagePagePreferences) => UsagePagePreferences,
) => {
  void savePreferences({
    usagePagePreferences: normalizeUsagePagePreferences(
      transform(readPreferences().usagePagePreferences),
    ),
  });
};

const makeUsageWindowSelection = (days: UsagePageWindowDays) => ({
  days,
  window: makeWindow(days, undefined, days === 1 ? "hour" : "day"),
});

export function UsageScreen() {
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<UsageRoutes>>();
  const isWrappedUnopened = useWrappedUnopened();
  const m = useMessages();
  const windowOptions = WINDOW_OPTIONS.map((option) => ({ ...option, label: m(option.label) }));
  const insets = useSafeArea("left", "right");
  const listBottomPadding = useListBottomPadding(18);
  const savedUsagePreferences = useAtomValue(
    preferencesAtom,
    (preferences) => preferences.usagePagePreferences,
  );
  const view: UsageView = savedUsagePreferences.metric;
  const savedWindowDays = savedUsagePreferences.windowDays;
  const showingLimits = view === "limits";
  const accessPending = useAtomValue(usageAccessPendingAtom);
  const loadsUsage = !showingLimits || accessPending;
  // Limits needs no window, so one is only made once usage loads.
  const [windowSelection, setWindowSelection] = useState(() =>
    loadsUsage ? makeUsageWindowSelection(savedWindowDays) : null,
  );
  if (loadsUsage && (windowSelection === null || windowSelection.days !== savedWindowDays)) {
    setWindowSelection(makeUsageWindowSelection(savedWindowDays));
  }
  const windowDays = windowSelection?.days ?? savedWindowDays;
  const window = windowSelection?.window ?? null;
  const isPast24Hours = windowDays === 1;
  const savedEnvironmentIds = savedUsagePreferences.selectedEnvironmentIds ?? null;
  const catalogReady = useAtomValue(
    environmentCatalog.catalogValueAtom,
    (catalog) => catalog.isReady,
  );
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const selectedEnvironmentIds = useMemo(
    () =>
      resolveUsageEnvironmentSelection(
        savedEnvironmentIds,
        [...presentations.keys()].map((environmentId) => ({ environmentId })),
        catalogReady,
      ),
    [savedEnvironmentIds, presentations, catalogReady],
  );
  const savedHiddenProviders = savedUsagePreferences.hiddenProviders;
  const hiddenProviders = useMemo<ReadonlySet<UsageProviderKind>>(
    () => new Set(savedHiddenProviders ?? []),
    [savedHiddenProviders],
  );
  const { merged, environments, selectedEnvironments, isPending, refresh } = useUsage(
    window,
    selectedEnvironmentIds,
    hiddenProviders,
    loadsUsage,
  );
  const accessPrompts: UsageAccessPrompt[] = selectedEnvironments.flatMap((environment) =>
    environment.accessRequests.map(({ instanceId, driver }) => ({
      environmentId: environment.environmentId,
      environmentLabel: environment.label,
      instanceId,
      driver,
    })),
  );
  const effectiveUsageAccessDefaults = useMemo(
    () =>
      resolveEffectiveUsageAccessDefaults(
        savedUsagePreferences.usageAccessDefaults,
        [...presentations.values()].map((presentation) => presentation.serverConfig),
      ),
    [savedUsagePreferences.usageAccessDefaults, presentations],
  );
  const inFlightAccessRef = useRef(new Set<string>());
  const [skippedAccessKeys, setSkippedAccessKeys] = useState<ReadonlySet<string>>(() => new Set());
  const { autoApply: autoApplyAccess, manual: manualAccessPrompts } = partitionUsageAccessPrompts(
    accessPrompts,
    effectiveUsageAccessDefaults,
    skippedAccessKeys,
  );
  const autoApplyAccessKey = autoApplyAccess
    .map((prompt) => `${usageAccessPromptKey(prompt)}:${prompt.access}`)
    .join("\n");
  const applyPendingUsageAccess = useEffectEvent(() => {
    for (const item of autoApplyAccess) {
      const key = usageAccessPromptKey(item);
      if (inFlightAccessRef.current.has(key)) continue;
      const config = appAtomRegistry.get(serverEnvironment.configValueAtom(item.environmentId));
      if (config === null) continue;
      inFlightAccessRef.current.add(key);
      void runAtomCommand(
        appAtomRegistry,
        serverEnvironment.mutateProviderInstance,
        {
          environmentId: item.environmentId,
          input: {
            patch: {},
            providerInstanceMutation: {
              operation: "upsert",
              instanceId: item.instanceId,
              instance: withProviderUsageAccess(
                config.settings.providerInstances[item.instanceId],
                item.driver,
                item.access,
              ),
            },
          },
        },
        { reportFailure: false },
      ).then((result) => {
        inFlightAccessRef.current.delete(key);
        const failed = result._tag === "Failure" && !isAtomCommandInterrupted(result);
        const dropped =
          result._tag === "Success" &&
          result.value.providerInstances[item.instanceId]?.usageAccess !== item.access;
        if (!failed && !dropped) return;
        setSkippedAccessKeys((current) => {
          if (current.has(key)) return current;
          const next = new Set(current);
          next.add(key);
          return next;
        });
      });
    }
  });
  useEffect(() => {
    if (autoApplyAccessKey.length > 0) applyPendingUsageAccess();
  }, [autoApplyAccessKey]);
  const isFocused = useIsFocused();
  const limits = useRefreshLimits(selectedEnvironmentIds, isFocused && showingLimits);
  const sourceMessages = showingLimits
    ? []
    : usageSourceMessages(
        selectedEnvironments.flatMap((environment) => environment.summary?.sources ?? []),
        m,
      );
  const canReadDiagnostics = selectedEnvironments.some(
    (environment) => environment.canReadDiagnostics,
  );
  const metric: UsageChartMetric = view === "tokens" ? "tokens" : "cost";

  const [refreshingUsage, setRefreshingUsage] = useState(false);
  const refreshingRef = useRef(false);
  const progress = showingLimits
    ? { label: null, dimmed: false }
    : usageProgress(
        selectedEnvironments,
        {
          refreshing: refreshingUsage,
          providerLabel,
        },
        m,
      );

  const selectView = useCallback(
    (metric: UsageView) => updateUsagePreferences((current) => ({ ...current, metric })),
    [],
  );
  const selectWindow = (days: UsagePageWindowDays) => {
    setWindowSelection({ days, window: makeWindow(days, undefined, days === 1 ? "hour" : "day") });
    updateUsagePreferences((current) => ({ ...current, windowDays: days }));
  };
  const refreshWindow = () => {
    if (refreshingRef.current) return;
    const nextWindow = makeWindow(windowDays, undefined, isPast24Hours ? "hour" : "day");
    if (
      window === null ||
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
    window === null
      ? []
      : isPast24Hours && window.sinceTime !== undefined && window.untilTime !== undefined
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
                resolveUsageEnvironmentSelection(
                  current.selectedEnvironmentIds,
                  environments,
                  catalogReady,
                ),
                environments,
                id,
              ),
            ),
    }));

  const symbolOf = useEnvironmentSymbol();
  const environmentFilter = {
    items: [
      {
        id: "all",
        title: m(msg("All environments")),
        group: m(msg("Environments")),
        on: selectedEnvironmentIds === null,
      },
      ...environments.map((environment) => ({
        id: `environment:${environment.environmentId}`,
        title: environment.label,
        systemImage: symbolOf(environment.environmentId),
        group: m(msg("Environments")),
        on: selectedEnvironmentIds?.has(environment.environmentId) ?? false,
      })),
    ],
    select: (id: string) => {
      const environment = environments.find((entry) => `environment:${entry.environmentId}` === id);
      if (id !== "all" && !environment) return false;
      selectEnvironment(environment?.environmentId ?? null);
      return true;
    },
  };
  const providerFilter = {
    items: [null, ...PROVIDER_ORDER].map((provider) => ({
      id: `provider:${provider ?? "all"}`,
      title: provider === null ? m(msg("All providers")) : PROVIDER_LABEL[provider],
      group: m(msg("Providers")),
      on: provider === null ? hiddenProviders.size === 0 : !hiddenProviders.has(provider),
    })),
    select: (id: string) => {
      const provider = PROVIDER_ORDER.find((entry) => `provider:${entry}` === id);
      if (id !== "provider:all" && !provider) return false;
      updateUsagePreferences((current) => ({
        ...current,
        hiddenProviders: [
          ...toggleUsageProvider(new Set(current.hiddenProviders ?? []), provider ?? null),
        ],
      }));
      return true;
    },
  };

  const filters = [
    ...(showEnvironmentFilter ? [environmentFilter] : []),
    ...(!showingLimits && environments.length > 0 ? [providerFilter] : []),
  ];

  const blocks: { key: string; node: ReactNode; signature?: string }[] = [];
  const add = (key: string, node: ReactNode, signature?: string) =>
    blocks.push(signature === undefined ? { key, node } : { key, node, signature });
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
    "wrapped",
    <View layout={{ paddingBottom: 12 }}>
      <Pressable
        onPress={() => navigation.navigate("Wrapped")}
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingLeft: 16,
          paddingRight: 16,
          paddingTop: 14,
          paddingBottom: 14,
          gap: 12,
        }}
        style={{
          background: theme.groupedCard,
          cornerRadius: 24,
          cornerCurve: "continuous",
        }}
      >
        <View layout={{ flex: 1, gap: 2 }}>
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text fontSize={12} fontWeight="semibold" color={theme.primaryText}>
              {m(msg("Wrapped 2026"))}
            </Text>
            {isWrappedUnopened ? (
              <View
                layout={{ width: 8, height: 8 }}
                style={{ background: theme.primary, cornerRadius: 4 }}
              />
            ) : null}
          </View>
          <Text fontSize={15} fontWeight="medium" color={theme.foreground}>
            {m(msg("See your year across connected machines"))}
          </Text>
        </View>
        <Text fontSize={14} fontWeight="medium" color={theme.tertiary}>
          ›
        </Text>
      </Pressable>
    </View>,
  );

  const viewBlock = useMemo(
    () => (
      <SegmentedControl
        options={VIEW_OPTIONS.map((option) => ({ ...option, label: m(option.label) }))}
        selected={view}
        onSelect={selectView}
      />
    ),
    [m, selectView, view],
  );
  const failedLabelsKey = limits.failedLabels.join("\0");
  const stableFailedLabels = useMemo(
    () => (failedLabelsKey === "" ? [] : failedLabelsKey.split("\0")),
    [failedLabelsKey],
  );
  const limitBlocks = useUsageLimitBlocks({
    enabled: showingLimits,
    now: limits.now,
    failedLabels: stableFailedLabels,
    selectedEnvironmentIds,
  });

  add("view", viewBlock);

  if (manualAccessPrompts.length > 0) {
    add(
      "access",
      <UsageAccessCard prompts={manualAccessPrompts} />,
      JSON.stringify(manualAccessPrompts),
    );
  } else if (showingLimits) {
    for (const block of limitBlocks) blocks.push(block);
  } else if (window !== null) {
    add(
      "window",
      <View layout={{ paddingTop: 10, paddingBottom: 12 }}>
        <SegmentedControl
          options={windowOptions}
          selected={windowDays}
          onSelect={selectWindow}
          compact
        />
      </View>,
    );
    if (!hiddenProviders.has("codex")) {
      add("chatgpt", <ChatGptUsageSummary selectedEnvironmentIds={selectedEnvironmentIds} />);
    }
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
    } else if (
      hiddenProviders.size > 0 &&
      merged.providers.length === 0 &&
      sourceMessages.length === 0 &&
      progress.label === null
    ) {
      muted("empty", m(msg("No activity matches these filters.")));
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
      add("totals", dim(<TotalsSection merged={merged} isPast24Hours={isPast24Hours} />));
      if (metric === "cost" ? merged.costUsd > 0 : merged.totalTokens > 0) {
        add("breakdown", dim(<BreakdownSection merged={merged} metric={metric} />));
      }
      if (merged.models.length > 0) {
        add(
          "models",
          dim(
            <SectionCard title={m(msg("By model"))}>
              <View layout={{ padding: 16 }}>
                <UsageRows entries={merged.models} metric={metric} />
              </View>
            </SectionCard>,
          ),
        );
      }
    }
  }

  const [rows] = useState(
    () =>
      new ListDataSource<Blocks>({
        isContentEqualByType: { block: (left, right) => sameBlock(left.data, right.data) },
      }),
  );
  // The native List owns its rows outside React; skip republishing when keys and block signatures are unchanged.
  useEffect(() => {
    const changed =
      rows.itemCount !== blocks.length ||
      blocks.some((block, index) => {
        const previous = rows.getItem(index);
        return previous.key !== block.key || !sameBlock(previous.data, block);
      });
    if (!changed) return;
    rows.replaceData(
      blocks.map((block) => ({
        type: "block",
        key: block.key,
        data:
          block.signature === undefined
            ? { node: block.node }
            : { node: block.node, signature: block.signature },
      })),
    );
  });

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: m(msg({ context: "screen title" })`Usage`) }}
        railCompose
        {...(filters.length > 0 ? { filters: filterMenu(filters) } : {})}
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
          bottom: listBottomPadding,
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

function ColorKey(props: { readonly color: string }) {
  return (
    <View layout={{ width: 8, height: 8 }} style={{ background: props.color, cornerRadius: 2 }} />
  );
}

function ChatGptUsageSummary(props: {
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
}) {
  const theme = useTheme();
  const m = useMessages();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const usage = collectExternalUsageLinks(
    selectPresentations(presentations, props.selectedEnvironmentIds),
    m,
  ).find((link) => link.url === CHATGPT_USAGE_URL);
  if (!usage) return null;
  return (
    <View layout={{ gap: 4 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <ProviderIcon driver="codex" size={16} />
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

function sessionLabel(count: number, locale: string, resolve: MessageResolver) {
  const formatted = formatCount(count, locale);
  return resolve(
    msg`${plural({ count }, { one: part`${{ formatted }} session`, other: part`${{ formatted }} sessions` })}`,
  );
}

function UsageSummary(props: { readonly merged: MergedUsage; readonly metric: UsageChartMetric }) {
  const { merged, metric } = props;
  const theme = useTheme();
  const m = useMessages();
  const locale = useFormattingLocale();
  const sessions = sessionLabel(merged.sessions, locale, m);
  return (
    <View layout={{ gap: 2 }}>
      <Text fontSize={36} fontWeight="bold" color={theme.foreground}>
        {metric === "cost"
          ? formatUsd(merged.costUsd, locale)
          : formatTokens(merged.totalTokens, locale)}
      </Text>
      <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
        {metric === "cost"
          ? `${sessions} · ${m(msg("API estimate"))}`
          : `${m(msg("Processed tokens"))} · ${sessions}`}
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
              <View layout={{ flexDirection: "row", alignItems: "baseline", gap: 8 }}>
                <Text fontSize={36} fontWeight="bold" color={theme.foreground}>
                  {props.metric === "cost"
                    ? formatUsd(scrubbed.total, locale)
                    : formatTokens(scrubbed.total, locale)}
                </Text>
                <Text fontSize={14} color={theme.secondary}>
                  {axisLabel(scrubIndex!, scrubbed.day)}
                </Text>
              </View>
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
      <View layout={{ flexDirection: "row", justifyContent: "space-between" }}>
        <Text fontSize={12} color={theme.tertiary}>
          {axisLabel(0, props.sinceDay)}
        </Text>
        <Text fontSize={12} color={theme.tertiary}>
          {axisLabel(props.days.length - 1, props.untilDay)}
        </Text>
      </View>
      {props.merged.providers.length > 0 ? (
        <UsageRows entries={props.merged.providers} metric={props.metric} />
      ) : null}
    </View>
  );
}

function UsageRows(props: {
  readonly entries: MergedUsage["providers"] | MergedUsage["models"];
  readonly metric: UsageChartMetric;
}) {
  const theme = useTheme();
  const m = useMessages();
  const colors = useProviderColors();
  const locale = useFormattingLocale();
  const cost = props.metric === "cost";
  const ordered = [...props.entries].sort((a, b) =>
    cost
      ? b.costUsd - a.costUsd || b.totalTokens - a.totalTokens
      : b.totalTokens - a.totalTokens || b.costUsd - a.costUsd,
  );
  return (
    <View layout={{ gap: 12 }}>
      {ordered.map((entry) => {
        const { provider } = entry;
        const model = "model" in entry;
        const unpriced = model && isModelCostUnknown(entry);
        const amount = unpriced
          ? m(msg({ context: "model with no known price" })`Unpriced`)
          : formatUsd(entry.costUsd, locale);
        const tokens = formatTokens(entry.totalTokens, locale);
        const share =
          cost && unpriced
            ? null
            : formatPercent(cost ? entry.costShare : entry.tokenShare, undefined, locale);
        return (
          <View
            key={model ? `${provider}:${entry.model}` : provider}
            layout={{ flexDirection: "row", alignItems: "center", gap: 10 }}
          >
            <ProviderIcon driver={provider === "claude" ? "claudeAgent" : provider} size={20} />
            <View layout={{ flex: 1, gap: 2 }}>
              <Text fontSize={15} color={theme.foreground} numberOfLines={2}>
                {model ? entry.model : PROVIDER_LABEL[provider]}
              </Text>
              <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                {model ? null : <ColorKey color={colors[provider]} />}
                <Text fontSize={12} color={theme.secondary} numberOfLines={2} layout={{ flex: 1 }}>
                  {[
                    share && (cost ? m(msg`${{ share }} of cost`) : m(msg`${{ share }} of tokens`)),
                    model ? PROVIDER_LABEL[provider] : sessionLabel(entry.sessions, locale, m),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </Text>
              </View>
            </View>
            <View layout={{ alignItems: "flex-end", gap: 2 }}>
              <Text fontSize={15} fontWeight="medium" color={theme.foreground}>
                {cost ? amount : tokens}
              </Text>
              <Text fontSize={12} color={theme.secondary}>
                {cost
                  ? m(
                      msg`${plural({ count: Math.round(entry.totalTokens) }, { one: part`${{ tokens }} token`, other: part`${{ tokens }} tokens` })}`,
                    )
                  : amount}
              </Text>
            </View>
          </View>
        );
      })}
    </View>
  );
}

function MetricCell(props: {
  readonly label: string;
  readonly value: string;
  readonly detail: string | null;
}) {
  const theme = useTheme();
  return (
    <View layout={{ flex: 1, gap: 2, paddingLeft: 8, paddingRight: 8 }}>
      <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
        {props.label}
      </Text>
      <Text fontSize={20} fontWeight="medium" color={theme.foreground}>
        {props.value}
      </Text>
      {props.detail ? (
        <Text fontSize={12} color={theme.tertiary} numberOfLines={0}>
          {props.detail}
        </Text>
      ) : null}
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
  const { thinking } = splitOutputTokens(merged);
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
      value: formatCacheSavings(merged.costQuality, m, locale),
      detail:
        merged.costQuality.cacheSavingsStatus === "complete" && merged.costUsd > 0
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
      detail:
        thinking > 0 ? m(msg`incl. ${{ tokens: formatTokens(thinking, locale) }} reasoning`) : null,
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
      <View
        layout={{ gap: 20, paddingTop: 16, paddingBottom: 16, paddingLeft: 8, paddingRight: 8 }}
      >
        {pairs.map((pair) => (
          <View key={pair[0]!.label} layout={{ flexDirection: "row" }}>
            {pair.map((cell) => (
              <MetricCell key={cell.label} {...cell} />
            ))}
          </View>
        ))}
      </View>
    </SectionCard>
  );
}

function UsageShareBar(props: {
  readonly format: (value: number, locale: string) => string;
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
            <ColorKey color={segment.color} />
            <Text fontSize={14} color={theme.secondary}>
              {segment.label}
            </Text>
            <Text fontSize={14} color={theme.foreground}>
              {props.format(segment.value, props.locale)}
            </Text>
          </View>
        ))}
      </View>
    </View>
  );
}

function BreakdownSection(props: {
  readonly merged: MergedUsage;
  readonly metric: UsageChartMetric;
}) {
  const { merged, metric } = props;
  const { categoryCost, speedCost } = merged;
  const { thinking, otherOutput } = splitOutputTokens(merged);
  const tokens = metric === "tokens";
  const colors = useUsageMixColors();
  const m = useMessages();
  const locale = useFormattingLocale();
  return (
    <SectionCard title={tokens ? m(TOKENS_LABEL) : m(msg({ context: "section heading" })`Cost`)}>
      <UsageShareBar
        format={tokens ? formatTokens : formatUsd}
        label={m(msg("By type"))}
        locale={locale}
        segments={[
          {
            label: m(msg({ context: "input tokens" })`Input`),
            value: tokens ? merged.uncachedInputTokens : categoryCost.input,
            color: colors.input,
          },
          {
            label: m(msg("Cache read")),
            value: tokens ? merged.cachedInputTokens : categoryCost.cacheRead,
            color: colors.cacheRead,
          },
          {
            label: m(msg("Cache write")),
            value: tokens ? merged.cacheCreationTokens : categoryCost.cacheWrite,
            color: colors.cacheWrite,
          },
          {
            label: m(msg("Thinking")),
            value: tokens ? thinking : 0,
            color: colors.other,
          },
          {
            label:
              tokens && thinking > 0
                ? m(msg("Other output"))
                : m(msg({ context: "output tokens" })`Output`),
            value: tokens ? otherOutput : categoryCost.output,
            color: colors.output,
          },
          // Reported cost with no rates to split it, or from older servers. Below a cent it is rounding.
          {
            label: m(msg({ context: "cost category" })`Other`),
            value: !tokens && categoryCost.unsplit >= 0.005 ? categoryCost.unsplit : 0,
            color: colors.other,
          },
        ]}
      />
      {!tokens && speedCost.fast + speedCost.ultrafast > 0 ? (
        <View>
          <Hairline />
          <UsageShareBar
            format={formatUsd}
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
