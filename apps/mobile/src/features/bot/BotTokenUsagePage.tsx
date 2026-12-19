import { useAtom, useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  BOT_TOKEN_USAGE_IDLE_POLL_MS,
  BOT_TOKEN_USAGE_POLL_MS,
  BOT_TOKEN_USAGE_SOURCES,
  BOT_TOKEN_USAGE_WINDOWS,
  botTokenUsageActivity,
  botTokenUsageBars,
  botTokenUsageItemsByTokens,
  DEFAULT_BOT_TOKEN_USAGE_WINDOW,
  itemTokenTotal,
  otherRequestTokens,
  summarizeBotTokenUsage,
  tokenTotal,
  type BotTokenUsageGroup,
  type BotTokenUsageRunningEntry,
  type BotTokenUsageSummary,
} from "@t3tools/client-runtime/state/bot-token-usage";
import { resolveThreadWorkingStartedAt } from "@t3tools/client-runtime/state/models";
import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";
import { formatProviderSubagentStatus } from "@t3tools/client-runtime/state/thread-execution";
import {
  isSubagentShellActive,
  normalizeSubagentStatus,
} from "@t3tools/client-runtime/state/thread-subagents";
import type {
  BotTokenUsage,
  BotTokenUsageItem,
  BotTokenUsageSource,
  BotTokenUsageWindow,
  EnvironmentId,
  ThreadId,
  UsageTokenTotals,
} from "@t3tools/contracts";
import { formatModelSlugName } from "@t3tools/shared/model";
import { formatLiveDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { formatRelativeHourShort, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import { msg, part, plural, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import type { MessageResolver } from "../../i18n/messages";
import { cn } from "../../lib/cn";
import { useQuietThreadShell } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { environmentThreadShells } from "../../state/threads";
import { useVisibleElapsedClock, useVisibleSecondClock } from "../threads/use-visible-second-clock";
import { usageAxisDayLabel, usageAxisHourLabel } from "../usage/usageAxisLabels";
import { useUsageMixColors } from "../usage/usageProviders";

const CHART_HEIGHT = 88;
const NOT_REPORTED = "–";
const SECTION_HEADER_CLASS = "min-h-14 flex-row items-end gap-2 pb-2 pt-4";

// The web tab's shades of the primary color, so a source reads the same on every client.
const SOURCE_DOT_CLASS = {
  main: "bg-primary",
  routine: "bg-primary/55",
  delegation: "bg-primary/28",
} as const satisfies Record<BotTokenUsageSource, string>;

// The web tab's teal, apart from the gray token types; 3:1 or more on white and on black.
const OTHER_REQUESTS_COLOR = "#009689";

const WINDOW_LABELS = {
  "24h": {
    label: msg({ context: "short label for the past 24 hours" })`24h`,
    accessibilityLabel: msg("Past 24 hours"),
  },
  "7d": {
    label: msg({ context: "short label for the past 7 days" })`7d`,
    accessibilityLabel: msg("Past 7 days"),
  },
  "30d": {
    label: msg({ context: "short label for the past 30 days" })`30d`,
    accessibilityLabel: msg("Past 30 days"),
  },
} as const satisfies Record<BotTokenUsageWindow, unknown>;

// Kept for the app session: the drawer's content unmounts each time it closes.
const usageWindowAtom = Atom.make<BotTokenUsageWindow>(DEFAULT_BOT_TOKEN_USAGE_WINDOW).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:bot-token-usage:window"),
);

const modelName = (slug: string | null) =>
  slug ? formatModelSlugName(slug.slice(slug.lastIndexOf("/") + 1)) : null;

function tokenLabel(count: number, tokens: string, resolve: MessageResolver) {
  return resolve(
    msg`${plural({ count }, { one: part`${{ tokens }} token`, other: part`${{ tokens }} tokens` })}`,
  );
}

/** Re-reads when a run of the bot or of a task it delegated starts or ends, and polls while shown. */
function useBotTokenUsage(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  usageWindow: BotTokenUsageWindow,
  shown: boolean,
) {
  const botRef = scopeThreadRef(environmentId, threadId);
  const botShell = useQuietThreadShell(botRef);
  const delegated = useAtomValue(environmentThreadShells.descendantSubagentsAtom(botRef));
  const botEndedAtMs = Date.parse(botShell?.latestRun?.completedAt ?? "");
  const activity = botTokenUsageActivity([
    ...(botShell === null
      ? []
      : [
          {
            active: resolveThreadWorkingStartedAt(botShell) !== null,
            endedAtMs: Number.isNaN(botEndedAtMs) ? null : botEndedAtMs,
          },
        ]),
    ...delegated.map((shell) => ({
      active: isSubagentShellActive(shell),
      endedAtMs:
        shell.latestRunCompletedAt == null
          ? null
          : DateTime.toEpochMillis(shell.latestRunCompletedAt),
    })),
  ]);
  const pollMs = activity.active ? BOT_TOKEN_USAGE_POLL_MS : BOT_TOKEN_USAGE_IDLE_POLL_MS;
  const pollTick = useVisibleSecondClock(shown, (nowMs) => Math.floor(nowMs / pollMs));
  return useEnvironmentQuery(
    revisionedQuery(
      orchestrationEnvironment.botTokenUsage({
        environmentId,
        input: { threadId, window: usageWindow },
      }),
      shown ? `${activity.revision}:${pollTick}` : activity.revision,
    ),
  );
}

/** The bot room's token usage: what it cost, when, of which kind, and from which source. */
export function BotTokenUsagePage(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly shown: boolean;
  /** Whether the bot launched threads of its own, which this page does not count. */
  readonly launchedThreads: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const [usageWindow, setUsageWindow] = useAtom(usageWindowAtom);
  const usage = useBotTokenUsage(props.environmentId, props.threadId, usageWindow, props.shown);
  const data = usage.data;

  return (
    <View>
      <View className="pt-2">
        <SegmentedControl
          size="compact"
          selected={usageWindow}
          onSelect={setUsageWindow}
          options={BOT_TOKEN_USAGE_WINDOWS.map((value) => ({
            value,
            label: m(WINDOW_LABELS[value].label),
            accessibilityLabel: m(WINDOW_LABELS[value].accessibilityLabel),
          }))}
        />
      </View>
      {usage.error === null ? null : (
        <View className="flex-row items-center gap-3">
          <View className="min-w-0 flex-1 gap-0.5 py-3">
            <Text textRole="footnote" className="text-danger-foreground">
              {gt`Could not read token usage.`}
            </Text>
            <Text textRole="label" numberOfLines={2} className="text-foreground-muted">
              {usage.error}
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            onPress={usage.refresh}
            className="min-h-14 justify-center active:opacity-70"
          >
            <Text textRole="footnote" className="font-t3-medium text-foreground">
              {gt`Retry`}
            </Text>
          </Pressable>
        </View>
      )}
      {data === null ? (
        usage.error === null ? (
          <View className="items-start py-3">
            <AppActivityIndicator />
          </View>
        ) : null
      ) : (
        <UsageContent usage={data} launchedThreads={props.launchedThreads} />
      )}
    </View>
  );
}

function UsageContent(props: { readonly usage: BotTokenUsage; readonly launchedThreads: boolean }) {
  const { usage } = props;
  const gt = useGT();
  const summary = summarizeBotTokenUsage(usage);
  // The server always lists main, so an empty window is one with no tokens and nothing running.
  if (summary.tokens === 0 && summary.running.length === 0) {
    return (
      <>
        <Text textRole="footnote" className="py-3 text-foreground-muted">
          {gt`No token usage in this window.`}
        </Text>
        <Footnotes summary={summary} usage={usage} launchedThreads={props.launchedThreads} />
      </>
    );
  }
  return (
    <>
      {summary.running.length === 0 ? null : (
        <>
          <SectionTitle
            title={gt({ context: "agents that are working now" })`Running`}
            count={summary.running.length}
          />
          {summary.running.map((entry) => (
            <RunningRow key={`${entry.item.key}:${entry.threadId}`} entry={entry} />
          ))}
        </>
      )}
      <CostSummary summary={summary} />
      <UsageOverTime usage={usage} summary={summary} />
      <SectionTitle title={gt`Token types`} />
      <TokenTypes
        totals={summary.totals}
        otherTokens={summary.otherTokens}
        cacheWriteReported={summary.cacheWriteReported}
      />
      <Breakdown usage={usage} summary={summary} />
      <Footnotes summary={summary} usage={usage} launchedThreads={props.launchedThreads} />
    </>
  );
}

function SectionTitle(props: {
  readonly title: string;
  readonly count?: number;
  readonly trailing?: string;
}) {
  return (
    <View accessibilityRole="header" className={SECTION_HEADER_CLASS}>
      <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
        {props.title}
      </Text>
      {props.count === undefined ? null : (
        <Text textRole="footnote" className="tabular-nums text-foreground-muted">
          {props.count}
        </Text>
      )}
      {props.trailing === undefined ? null : (
        <>
          <View className="flex-1" />
          <Text textRole="footnote" className="tabular-nums text-foreground-muted">
            {props.trailing}
          </Text>
        </>
      )}
    </View>
  );
}

function CostSummary({ summary }: { readonly summary: BotTokenUsageSummary }) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const total = summary.tokens;
  return (
    <View className="gap-1 pt-4">
      <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
        {gt`Estimated cost`}
      </Text>
      <View className="flex-row items-baseline gap-2">
        <Text
          numberOfLines={1}
          adjustsFontSizeToFit
          className="shrink text-3xl font-t3-bold tabular-nums text-foreground"
        >
          {summary.costUsd === null
            ? gt({ context: "a cost that cannot be estimated" })`Unknown`
            : formatUsd(summary.costUsd, locale)}
        </Text>
        <Text numberOfLines={1} className="shrink-0 text-sm tabular-nums text-foreground-muted">
          {tokenLabel(total, formatTokens(total, locale), m)}
        </Text>
      </View>
      <Text className="text-xs text-foreground-muted">
        {gt`At API list prices. A subscription bill differs.`}
      </Text>
    </View>
  );
}

function useSourceLabel() {
  const gt = useGT();
  return (source: BotTokenUsageSource) => {
    switch (source) {
      case "main":
        return gt({ context: "token usage source, the bot's own conversation" })`Main`;
      case "routine":
        return gt({ context: "token usage source, scheduled tasks" })`Routines`;
      case "delegation":
        return gt({ context: "token usage source, delegated tasks" })`Delegations`;
    }
  };
}

// The tints sit on white, as on web: over the background they would sink into a dark theme.
function SourceFill(props: {
  readonly source: BotTokenUsageSource;
  readonly className?: string;
  readonly style?: { readonly height: number };
}) {
  return (
    <View style={props.style} className={cn("overflow-hidden bg-white", props.className)}>
      <View className={cn("flex-1", SOURCE_DOT_CLASS[props.source])} />
    </View>
  );
}

function SourceDot({ source }: { readonly source: BotTokenUsageSource }) {
  return <SourceFill source={source} className="size-2 rounded-full" />;
}

function UsageOverTime(props: {
  readonly usage: BotTokenUsage;
  readonly summary: BotTokenUsageSummary;
}) {
  const { usage } = props;
  const gt = useGT();
  const locale = useFormattingLocale();
  const sourceLabel = useSourceLabel();
  const timeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  const bars = botTokenUsageBars(usage, timeZone);
  const max = bars.reduce(
    (peak, bar) => Math.max(peak, bar.main + bar.routine + bar.delegation),
    0,
  );
  const heightOf = (tokens: number) => (max === 0 ? 0 : (tokens / max) * CHART_HEIGHT);
  // Both ends of the 24-hour window show the same clock hour, so they name their day.
  const hourLabel = (key: string) =>
    formatRelativeHourShort(
      key,
      usage.readAt,
      timeZone,
      true,
      (_englishHour, daysAgo) => {
        const hour = usageAxisHourLabel(key, locale, timeZone);
        return daysAgo === 0
          ? gt({ context: "an hour of today, such as 3 PM today" })`${{ hour }} today`
          : gt({ context: "an hour of yesterday, such as 3 PM yesterday" })`${{ hour }} yesterday`;
      },
      locale,
    );
  const axisLabel = (key: string | undefined) =>
    key === undefined
      ? ""
      : usage.window === "24h"
        ? hourLabel(key)
        : usageAxisDayLabel(key, locale);
  return (
    <>
      <SectionTitle title={gt`Usage over time`} />
      <View className="gap-2">
        <View style={{ height: CHART_HEIGHT }} className="flex-row items-end gap-px">
          {/* Column-reverse stacks the first source at the bottom; Hermes lacks toReversed. */}
          {bars.map((bar) => (
            <View
              key={bar.key}
              style={{ height: heightOf(bar.main + bar.routine + bar.delegation) }}
              className="flex-1 flex-col-reverse overflow-hidden rounded-t-sm"
            >
              {BOT_TOKEN_USAGE_SOURCES.map((source) => (
                <SourceFill
                  key={source}
                  source={source}
                  style={{ height: heightOf(bar[source]) }}
                />
              ))}
            </View>
          ))}
        </View>
        <View className="flex-row justify-between">
          <Text className="text-xs text-foreground-tertiary">{axisLabel(bars[0]?.key)}</Text>
          <Text className="text-xs text-foreground-tertiary">{axisLabel(bars.at(-1)?.key)}</Text>
        </View>
        <View className="flex-row flex-wrap gap-x-4 gap-y-1">
          {props.summary.groups.map((group) => (
            <View key={group.source} className="flex-row items-center gap-1.5">
              <SourceDot source={group.source} />
              <Text className="text-xs text-foreground-muted">{sourceLabel(group.source)}</Text>
              <Text className="text-xs tabular-nums text-foreground">
                {formatTokens(group.tokens, locale)}
              </Text>
            </View>
          ))}
        </View>
      </View>
    </>
  );
}

/** Uncached input, cache read, cache write, output and other requests as one share bar with their counts. */
function TokenTypes(props: {
  readonly totals: UsageTokenTotals;
  readonly otherTokens: number;
  readonly cacheWriteReported: boolean;
}) {
  const { totals } = props;
  const gt = useGT();
  const locale = useFormattingLocale();
  const colors = useUsageMixColors();
  const types = [
    {
      key: "input",
      label: gt`Uncached input`,
      value: totals.uncachedInputTokens,
      color: colors.input,
    },
    {
      key: "cacheRead",
      label: gt`Cache read`,
      value: totals.cachedInputTokens,
      color: colors.cacheRead,
    },
    {
      key: "cacheWrite",
      label: gt`Cache write`,
      value: props.cacheWriteReported ? totals.cacheCreationTokens : null,
      color: colors.cacheWrite,
    },
    {
      key: "output",
      label: gt({ context: "output tokens" })`Output`,
      value: totals.outputTokens,
      color: colors.output,
    },
    ...(props.otherTokens > 0
      ? [
          {
            key: "otherRequests",
            label: gt({
              context:
                "token type: other requests the same agent made, such as compaction and subagents",
            })`Other requests`,
            value: props.otherTokens,
            color: OTHER_REQUESTS_COLOR,
          },
        ]
      : []),
  ];
  const shares = types.filter((type) => (type.value ?? 0) > 0);
  const total = shares.reduce((sum, type) => sum + (type.value ?? 0), 0);
  return (
    <View className="gap-2">
      {total === 0 ? null : (
        <View className="h-2 flex-row gap-0.5">
          {shares.map((type) => (
            <View
              key={type.key}
              className="h-full rounded-sm"
              // Grow by percent share: flex-grow values summing under 1 leave part of the track empty.
              style={{ flex: ((type.value ?? 0) / total) * 100, backgroundColor: type.color }}
            />
          ))}
        </View>
      )}
      <View className="flex-row flex-wrap gap-x-4 gap-y-1">
        {types.map((type) => (
          <View key={type.key} className="flex-row items-center gap-1.5">
            <View className="size-2 rounded-sm" style={{ backgroundColor: type.color }} />
            <Text className="text-xs text-foreground-muted">{type.label}</Text>
            {type.value === null ? (
              <Text
                accessibilityLabel={gt`Not reported`}
                className="text-xs tabular-nums text-foreground"
              >
                {NOT_REPORTED}
              </Text>
            ) : (
              <Text className="text-xs tabular-nums text-foreground">
                {formatTokens(type.value, locale)}
              </Text>
            )}
          </View>
        ))}
      </View>
    </View>
  );
}

type BreakdownMode = "source" | "item";

function Breakdown(props: {
  readonly usage: BotTokenUsage;
  readonly summary: BotTokenUsageSummary;
}) {
  const gt = useGT();
  const [mode, setMode] = useState<BreakdownMode>("source");
  return (
    <>
      <SectionTitle title={gt`Breakdown`} />
      <SegmentedControl
        size="compact"
        selected={mode}
        onSelect={setMode}
        options={[
          { value: "source", label: gt({ context: "group token usage by source" })`By source` },
          { value: "item", label: gt({ context: "list token usage item by item" })`By item` },
        ]}
      />
      <View className="pt-2">
        {mode === "source"
          ? props.summary.groups.map((group) => <SourceGroup key={group.source} group={group} />)
          : botTokenUsageItemsByTokens(props.usage).map((item) => (
              <UsageItemRow key={item.key} item={item} />
            ))}
      </View>
    </>
  );
}

/** Main is one item, so its row stands for its section; the other sources list theirs. */
function SourceGroup({ group }: { readonly group: BotTokenUsageGroup }) {
  const locale = useFormattingLocale();
  const sourceLabel = useSourceLabel();
  if (group.items.length === 0) return null;
  if (group.source === "main") {
    return group.items.map((item) => <UsageItemRow key={item.key} item={item} />);
  }
  return (
    <>
      <SectionTitle
        title={sourceLabel(group.source)}
        trailing={[
          formatTokens(group.tokens, locale),
          group.costUsd === null ? null : formatUsd(group.costUsd, locale),
        ]
          .filter((part) => part !== null)
          .join(" · ")}
      />
      {group.items.map((item) => (
        <UsageItemRow key={item.key} item={item} />
      ))}
    </>
  );
}

function useItemTitle() {
  const gt = useGT();
  const sourceLabel = useSourceLabel();
  return (item: BotTokenUsageItem) => {
    if (item.source === "main") return sourceLabel("main");
    const title = item.title?.trim();
    if (title) return title;
    return item.source === "routine" ? gt`Deleted routine` : gt`Subagent`;
  };
}

function UsageItemRow({ item }: { readonly item: BotTokenUsageItem }) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const itemTitle = useItemTitle();
  const [expanded, setExpanded] = useState(false);
  const count = item.runs;
  const meta = [
    gt`${plural({ count }, { one: part`${{ count }} run`, other: part`${{ count }} runs` })}`,
    modelName(item.model),
    item.source === "delegation" && item.status !== null
      ? formatProviderSubagentStatus(
          { status: normalizeSubagentStatus(item.status), startedAt: null, completedAt: null },
          0,
          m,
        )
      : null,
  ];
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded }}
      onPress={() => setExpanded(!expanded)}
      className="flex-row gap-3 py-2.5 active:opacity-70"
    >
      <View className="h-5 justify-center">
        <SourceDot source={item.source} />
      </View>
      <View className="min-w-0 flex-1 gap-1">
        <View className="min-h-5 flex-row items-center gap-2">
          <Text numberOfLines={1} className="min-w-0 flex-1 font-t3-medium text-sm text-foreground">
            {itemTitle(item)}
          </Text>
          <Text className="shrink-0 text-sm tabular-nums text-foreground">
            {formatTokens(itemTokenTotal(item), locale)}
          </Text>
          <View style={{ transform: [{ rotate: expanded ? "90deg" : "0deg" }] }}>
            <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-subtle" />
          </View>
        </View>
        <View className="flex-row items-center gap-2">
          <Text numberOfLines={1} className="min-w-0 flex-1 text-xs text-foreground-muted">
            {meta.filter((part) => part !== null).join(" · ")}
          </Text>
          {item.costUsd === null ? null : (
            <Text className="shrink-0 text-xs tabular-nums text-foreground-muted">
              {formatUsd(item.costUsd, locale)}
            </Text>
          )}
        </View>
        {expanded ? (
          <View className="pt-1.5">
            <TokenTypes
              totals={item.totals}
              otherTokens={otherRequestTokens(item)}
              cacheWriteReported={item.cacheWriteReported}
            />
          </View>
        ) : null}
      </View>
    </Pressable>
  );
}

/** A turn still running: how long, how large its context is, and what it reported so far. */
function RunningRow({ entry }: { readonly entry: BotTokenUsageRunningEntry }) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const itemTitle = useItemTitle();
  const startedAtMs = entry.startedAt === null ? null : Date.parse(entry.startedAt);
  const nowMs = useVisibleElapsedClock(startedAtMs);
  const sofar = entry.totals === null ? null : tokenTotal(entry.totals);
  const meta = [
    entry.contextTokens === null
      ? null
      : gt`${{ tokens: formatTokens(entry.contextTokens, locale) }} context`,
    entry.totals === null || entry.costUsd === null ? null : formatUsd(entry.costUsd, locale),
  ];
  return (
    <View className="flex-row gap-3 py-2.5">
      <View className="h-5 justify-center">
        <SourceDot source={entry.item.source} />
      </View>
      <View className="min-w-0 flex-1 gap-1">
        <View className="min-h-5 flex-row items-center gap-2">
          <Text numberOfLines={1} className="min-w-0 flex-1 font-t3-medium text-sm text-foreground">
            {itemTitle(entry.item)}
          </Text>
          {sofar === null ? null : (
            <Text className="shrink-0 text-sm tabular-nums text-foreground">
              {tokenLabel(sofar, formatTokens(sofar, locale), m)}
            </Text>
          )}
        </View>
        <View className="flex-row items-center gap-2">
          <Text numberOfLines={1} className="min-w-0 flex-1 text-xs text-foreground-muted">
            {meta.filter((part) => part !== null).join(" · ")}
          </Text>
          {startedAtMs === null ? null : (
            <Text className="shrink-0 text-xs tabular-nums text-foreground-muted">
              {formatLiveDuration(Math.max(0, nowMs - startedAtMs), m)}
            </Text>
          )}
        </View>
      </View>
    </View>
  );
}

function Footnotes(props: {
  readonly summary: BotTokenUsageSummary;
  readonly usage: BotTokenUsage;
  readonly launchedThreads: boolean;
}) {
  const { summary } = props;
  const gt = useGT();
  const locale = useFormattingLocale();
  const unmeasured = summary.unmeasuredTurns;
  const unpriced = summary.unpricedTurns;
  const remote = props.usage.remoteDelegations.length;
  const notes = [
    summary.otherTokens === 0
      ? null
      : gt`${{ tokens: formatTokens(summary.otherTokens, locale) }} tokens came from other requests of the same agent, such as compaction and subagents. They have no cache split, so the cost leaves them out.`,
    unmeasured === 0
      ? null
      : gt`${plural(
          { count: unmeasured },
          {
            one: part`${{ count: unmeasured }} turn reported no token counts.`,
            other: part`${{ count: unmeasured }} turns reported no token counts.`,
          },
        )}`,
    unpriced === 0
      ? null
      : gt`${plural(
          { count: unpriced },
          {
            one: part`${{ count: unpriced }} turn has no known price and is left out of the cost.`,
            other: part`${{ count: unpriced }} turns have no known price and are left out of the cost.`,
          },
        )}`,
    remote === 0
      ? null
      : gt`${plural(
          { count: remote },
          {
            one: part`${{ count: remote }} delegated task ran on another machine, which keeps its usage.`,
            other: part`${{ count: remote }} delegated tasks ran on other machines, which keep their usage.`,
          },
        )}`,
    props.launchedThreads ? gt`Threads the bot launched are not counted.` : null,
  ].filter((note) => note !== null);
  if (notes.length === 0) return null;
  return (
    <View className="gap-1.5 pt-5">
      {notes.map((note) => (
        <Text key={note} className="text-xs text-foreground-muted">
          {note}
        </Text>
      ))}
    </View>
  );
}
