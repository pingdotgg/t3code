import { useAtom, useAtomValue } from "@effect/atom-react";
import type { BotTarget } from "@t3tools/client-runtime/state/bot";
import {
  BOT_TOKEN_USAGE_IDLE_POLL_MS,
  BOT_TOKEN_USAGE_POLL_MS,
  BOT_TOKEN_USAGE_SOURCES,
  BOT_TOKEN_USAGE_WINDOWS,
  botTokenUsageActivity,
  botTokenUsageBars,
  botTokenUsageFromPeerSnapshot,
  DEFAULT_BOT_TOKEN_USAGE_WINDOW,
  itemTokenTotal,
  mergeBotTokenUsages,
  otherRequestTokens,
  tokenTotal,
  type BotMachineTokenUsageGroup,
  type BotMachineTokenUsageInput,
  type BotMachineTokenUsageItem,
  type BotMachineTokenUsageRunningEntry,
  type BotMachineTokenUsageSourceGroup,
  type MergedBotTokenUsage,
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
import { AsyncResult, Atom } from "effect/reactivity";
import { msg, part, plural, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { environmentCatalog } from "../../connection/catalog";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import type { MessageResolver } from "../../i18n/messages";
import { useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  connectedEnvironmentIdsAtom,
  pairedBotPeersAtom,
  pairedBotPeerWorkSnapshotsAtom,
} from "../../state/bot";
import { orchestrationEnvironment } from "../../state/orchestration";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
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

interface PeerTokenUsageSnapshot {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
  readonly supported: boolean;
  readonly active: boolean;
  readonly queryAtom: Atom.Atom<AsyncResult.AsyncResult<BotTokenUsage, unknown>> | null;
  readonly result: AsyncResult.AsyncResult<BotTokenUsage, unknown> | null;
}

const pairedBotTokenUsageSnapshotsFamily = Atom.family((key: string) => {
  const [environmentId, threadId, usageWindow, pollSuffix] = key.split("\u0000") as [
    EnvironmentId,
    ThreadId,
    BotTokenUsageWindow,
    string,
  ];
  const target: BotTarget = { environmentId, threadId };
  return Atom.make((get): ReadonlyArray<PeerTokenUsageSnapshot> => {
    const peers = get(pairedBotPeersAtom(target));
    const connectedIds = get(connectedEnvironmentIdsAtom);
    const catalog = get(environmentCatalog.catalogValueAtom);
    return peers.map((peer) => {
      const entry = catalog.entries.get(peer.environmentId);
      const label = entry?.target.label ?? peer.peerLabel ?? peer.environmentId;
      const connected = connectedIds.has(peer.environmentId);
      const supported =
        get(serverEnvironment.configValueAtom(peer.environmentId))?.environment.capabilities
          .botTokenUsage === true;
      if (!supported) {
        return {
          environmentId: peer.environmentId,
          label,
          connected,
          supported: false,
          active: false,
          queryAtom: null,
          result: null,
        };
      }
      const ref = { environmentId: peer.environmentId, threadId: peer.threadId };
      const botShell = get(environmentThreadShells.quietThreadShellAtom(ref));
      const delegated = get(environmentThreadShells.descendantSubagentsAtom(ref));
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
      const revision =
        pollSuffix.length > 0 ? `${activity.revision}:${pollSuffix}` : activity.revision;
      const queryAtom = revisionedQuery(
        orchestrationEnvironment.botTokenUsage({
          environmentId: peer.environmentId,
          input: { threadId: peer.threadId, window: usageWindow },
        }),
        revision,
      );
      return {
        environmentId: peer.environmentId,
        label,
        connected,
        supported: true,
        active: connected && activity.active,
        queryAtom,
        result: get(queryAtom),
      };
    });
  }).pipe(Atom.withLabel(`mobile-paired-bot-token-usage:${environmentId}:${usageWindow}`));
});

const pairedBotTokenUsageActiveFamily = Atom.family((key: string) => {
  const [environmentId, threadId] = key.split("\u0000") as [EnvironmentId, ThreadId];
  const target: BotTarget = { environmentId, threadId };
  return Atom.make((get) => {
    const peers = get(pairedBotPeersAtom(target));
    const connectedIds = get(connectedEnvironmentIdsAtom);
    for (const peer of peers) {
      if (!connectedIds.has(peer.environmentId)) continue;
      const ref = { environmentId: peer.environmentId, threadId: peer.threadId };
      const botShell = get(environmentThreadShells.quietThreadShellAtom(ref));
      if (botShell !== null && resolveThreadWorkingStartedAt(botShell) !== null) return true;
      const delegated = get(environmentThreadShells.descendantSubagentsAtom(ref));
      if (delegated.some(isSubagentShellActive)) return true;
    }
    return false;
  }).pipe(Atom.withLabel(`mobile-paired-bot-token-usage-active:${environmentId}`));
});

interface MachineOption {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly offline: boolean;
  readonly snapshotAt: string | null;
}

interface MachineFailure {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly error: string;
}

/** Re-reads per machine when runs start or end, and merges cached snapshots for offline paired bots. */
function useBotTokenUsage(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  usageWindow: BotTokenUsageWindow,
  shown: boolean,
) {
  const resolve = useMessages();
  const target: BotTarget = { environmentId, threadId };
  const active = useAtomValue(pairedBotTokenUsageActiveFamily(`${environmentId}\u0000${threadId}`));
  const pollMs = active ? BOT_TOKEN_USAGE_POLL_MS : BOT_TOKEN_USAGE_IDLE_POLL_MS;
  const pollTick = useVisibleSecondClock(shown, (nowMs) => Math.floor(nowMs / pollMs));
  const nowMinuteMs = useNowMinuteMs(shown);
  const pollSuffix = shown ? String(pollTick) : "";
  const snapshotsAtom = pairedBotTokenUsageSnapshotsFamily(
    `${environmentId}\u0000${threadId}\u0000${usageWindow}\u0000${pollSuffix}`,
  );
  const snapshots = useAtomValue(snapshotsAtom);
  const peerWorkSnapshots = useAtomValue(pairedBotPeerWorkSnapshotsAtom(target));
  const cachedByEnv = new Map(
    peerWorkSnapshots.map((snapshot) => [snapshot.sourceEnvironmentId, snapshot]),
  );

  let latestLiveReadAt: string | null = null;
  for (const entry of snapshots) {
    if (!entry.connected || !entry.supported || entry.result === null) continue;
    const data = AsyncResult.getOrElse(entry.result, () => null);
    if (
      data !== null &&
      (latestLiveReadAt === null || Date.parse(data.readAt) > Date.parse(latestLiveReadAt))
    ) {
      latestLiveReadAt = data.readAt;
    }
  }
  const effectiveNowIso = latestLiveReadAt ?? DateTime.formatIso(DateTime.makeUnsafe(nowMinuteMs));

  const sources: BotMachineTokenUsageInput[] = [];
  const machines: MachineOption[] = [];
  const failures: MachineFailure[] = [];
  const coveredEnvs = new Set<EnvironmentId>();

  for (const entry of snapshots) {
    const cached = cachedByEnv.get(entry.environmentId);
    const data = entry.result === null ? null : AsyncResult.getOrElse(entry.result, () => null);
    if (entry.connected && entry.supported) {
      coveredEnvs.add(entry.environmentId);
      machines.push({
        environmentId: entry.environmentId,
        label: entry.label,
        offline: false,
        snapshotAt: null,
      });
      if (data !== null) {
        sources.push({
          environmentId: entry.environmentId,
          label: entry.label,
          usage: data,
          offline: false,
          snapshotAt: null,
        });
      } else if (cached !== undefined) {
        sources.push({
          environmentId: entry.environmentId,
          label: entry.label,
          usage: botTokenUsageFromPeerSnapshot(cached, usageWindow, effectiveNowIso),
          offline: true,
          snapshotAt: cached.capturedAt,
        });
      } else if (entry.result?._tag === "Failure") {
        failures.push({
          environmentId: entry.environmentId,
          label: entry.label,
          error: formatEnvironmentQueryError(entry.result.cause, resolve),
        });
      }
      continue;
    }

    if (cached !== undefined) {
      coveredEnvs.add(entry.environmentId);
      const label = entry.label || cached.sourceMachineLabel || entry.environmentId;
      machines.push({
        environmentId: entry.environmentId,
        label,
        offline: true,
        snapshotAt: cached.capturedAt,
      });
      sources.push({
        environmentId: entry.environmentId,
        label,
        usage: botTokenUsageFromPeerSnapshot(cached, usageWindow, effectiveNowIso),
        offline: true,
        snapshotAt: cached.capturedAt,
      });
    } else if (entry.supported && data !== null) {
      coveredEnvs.add(entry.environmentId);
      machines.push({
        environmentId: entry.environmentId,
        label: entry.label,
        offline: true,
        snapshotAt: data.readAt,
      });
      sources.push({
        environmentId: entry.environmentId,
        label: entry.label,
        usage: {
          ...data,
          items: data.items.map((item) => ({ ...item, running: [] })),
        },
        offline: true,
        snapshotAt: data.readAt,
      });
    }
  }

  for (const cached of peerWorkSnapshots) {
    if (coveredEnvs.has(cached.sourceEnvironmentId)) continue;
    const label = cached.sourceMachineLabel ?? cached.sourceEnvironmentId;
    machines.push({
      environmentId: cached.sourceEnvironmentId,
      label,
      offline: true,
      snapshotAt: cached.capturedAt,
    });
    sources.push({
      environmentId: cached.sourceEnvironmentId,
      label,
      usage: botTokenUsageFromPeerSnapshot(cached, usageWindow, effectiveNowIso),
      offline: true,
      snapshotAt: cached.capturedAt,
    });
  }

  const refresh = () => {
    for (const entry of appAtomRegistry.get(snapshotsAtom)) {
      if (entry.connected && entry.queryAtom !== null) appAtomRegistry.refresh(entry.queryAtom);
    }
  };

  return { sources, machines, failures, refresh };
}

/** The bot room's token usage across connected paired machines, filterable and split by machine. */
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
  const [selectedMachine, setSelectedMachine] = useState<EnvironmentId | "all">("all");
  const { sources, machines, failures, refresh } = useBotTokenUsage(
    props.environmentId,
    props.threadId,
    usageWindow,
    props.shown,
  );
  const activeMachineFilter =
    selectedMachine !== "all" && machines.some((entry) => entry.environmentId === selectedMachine)
      ? selectedMachine
      : "all";
  const merged = mergeBotTokenUsages(sources, activeMachineFilter);
  const visibleFailures =
    activeMachineFilter === "all"
      ? failures
      : failures.filter((failure) => failure.environmentId === activeMachineFilter);
  const offlineLabel = gt({ context: "machine status when disconnected" })`Offline`;
  const selectedMachineEntry =
    activeMachineFilter === "all"
      ? null
      : (machines.find((entry) => entry.environmentId === activeMachineFilter) ?? null);
  const selectedMachineLabel =
    selectedMachineEntry === null
      ? gt`All machines`
      : selectedMachineEntry.offline
        ? `${selectedMachineEntry.label} · ${offlineLabel}`
        : selectedMachineEntry.label;

  return (
    <View>
      <View className="gap-2 pt-2">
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
        {machines.length > 1 && machines.length <= 3 ? (
          <SegmentedControl
            size="compact"
            selected={activeMachineFilter}
            onSelect={setSelectedMachine}
            options={[
              {
                value: "all" as const,
                label: gt({ context: "short label for all paired machines" })`All`,
                accessibilityLabel: gt`All machines`,
              },
              ...machines.map((entry) => ({
                value: entry.environmentId,
                label: entry.label,
                ...(entry.offline ? { accessibilityLabel: `${entry.label}, ${offlineLabel}` } : {}),
              })),
            ]}
          />
        ) : machines.length > 3 ? (
          <Menu
            accessibilityLabel={gt`Filter token usage by machine`}
            actions={[
              {
                id: "all",
                title: gt`All machines`,
                state: activeMachineFilter === "all" ? ("on" as const) : ("off" as const),
              },
              ...machines.map((entry) => ({
                id: JSON.stringify(entry.environmentId),
                title: entry.label,
                ...(entry.offline ? { subtitle: offlineLabel } : {}),
                state:
                  entry.environmentId === activeMachineFilter ? ("on" as const) : ("off" as const),
              })),
            ]}
            onPressAction={({ nativeEvent }) => {
              if (nativeEvent.event === "all") {
                setSelectedMachine("all");
                return;
              }
              const found = machines.find(
                (entry) => JSON.stringify(entry.environmentId) === nativeEvent.event,
              );
              if (found) setSelectedMachine(found.environmentId);
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Filter token usage by machine`}
              accessibilityValue={{ text: selectedMachineLabel }}
              className="h-9 flex-row items-center gap-1.5 self-start rounded-full bg-grouped-card px-3 active:opacity-70"
            >
              <Text numberOfLines={1} className="shrink font-t3-medium text-xs text-foreground">
                {selectedMachineLabel}
              </Text>
              <SymbolView name="chevron.down" size={10} tintColorClassName="accent-icon-subtle" />
            </Pressable>
          </Menu>
        ) : null}
      </View>
      {visibleFailures.length === 0 ? null : (
        <View className="flex-row items-center gap-3">
          <View className="min-w-0 flex-1 gap-0.5 py-3">
            <Text textRole="footnote" className="text-danger-foreground">
              {merged === null
                ? gt`Could not read token usage.`
                : gt`Could not read token usage from ${{
                    machines: visibleFailures.map((failure) => failure.label).join(", "),
                  }}.`}
            </Text>
            {visibleFailures.length === 1 ? (
              <Text textRole="label" numberOfLines={2} className="text-foreground-muted">
                {visibleFailures[0]!.error}
              </Text>
            ) : null}
          </View>
          <Pressable
            accessibilityRole="button"
            onPress={refresh}
            className="min-h-14 justify-center active:opacity-70"
          >
            <Text textRole="footnote" className="font-t3-medium text-foreground">
              {gt`Retry`}
            </Text>
          </Pressable>
        </View>
      )}
      {merged === null ? (
        visibleFailures.length === 0 ? (
          <View className="items-start py-3">
            <AppActivityIndicator />
          </View>
        ) : null
      ) : (
        <UsageContent
          usage={merged}
          showMachine={merged.multiMachine && activeMachineFilter === "all"}
          launchedThreads={props.launchedThreads}
        />
      )}
    </View>
  );
}

function UsageContent(props: {
  readonly usage: MergedBotTokenUsage;
  readonly showMachine: boolean;
  readonly launchedThreads: boolean;
}) {
  const { usage, showMachine } = props;
  const gt = useGT();
  // The server always lists main, so an empty window is one with no tokens and nothing running.
  if (usage.tokens === 0 && usage.running.length === 0) {
    return (
      <>
        <Text textRole="footnote" className="py-3 text-foreground-muted">
          {gt`No token usage in this window.`}
        </Text>
        <Footnotes usage={usage} launchedThreads={props.launchedThreads} />
      </>
    );
  }
  return (
    <>
      {usage.running.length === 0 ? null : (
        <>
          <SectionTitle
            title={gt({ context: "agents that are working now" })`Running`}
            count={usage.running.length}
          />
          {usage.running.map((entry) => (
            <RunningRow
              key={`${entry.item.machineKey}:${entry.threadId}`}
              entry={entry}
              showMachine={showMachine}
            />
          ))}
        </>
      )}
      <CostSummary usage={usage} />
      <UsageOverTime usage={usage} />
      <SectionTitle title={gt`Token types`} />
      <TokenTypes
        totals={usage.totals}
        otherTokens={usage.otherTokens}
        cacheWriteReported={usage.cacheWriteReported}
      />
      <Breakdown usage={usage} showMachine={showMachine} />
      <Footnotes usage={usage} launchedThreads={props.launchedThreads} />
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

function CostSummary({ usage }: { readonly usage: MergedBotTokenUsage }) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const total = usage.tokens;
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
          {usage.costUsd === null
            ? gt({ context: "a cost that cannot be estimated" })`Unknown`
            : formatUsd(usage.costUsd, locale)}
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

function UsageOverTime({ usage }: { readonly usage: MergedBotTokenUsage }) {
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
          {usage.groups.map((group) => (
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

type BreakdownMode = "source" | "machine" | "item";

function Breakdown(props: { readonly usage: MergedBotTokenUsage; readonly showMachine: boolean }) {
  const gt = useGT();
  const [storedMode, setMode] = useState<BreakdownMode>("source");
  const mode: BreakdownMode =
    storedMode === "machine" && !props.showMachine ? "source" : storedMode;
  return (
    <>
      <SectionTitle title={gt`Breakdown`} />
      <SegmentedControl
        size="compact"
        selected={mode}
        onSelect={setMode}
        options={[
          { value: "source", label: gt({ context: "group token usage by source" })`By source` },
          ...(props.showMachine
            ? [
                {
                  value: "machine" as const,
                  label: gt({ context: "group token usage by machine" })`By machine`,
                },
              ]
            : []),
          { value: "item", label: gt({ context: "list token usage item by item" })`By item` },
        ]}
      />
      <View className="pt-2">
        {mode === "source"
          ? props.usage.groups.map((group) => (
              <SourceGroup key={group.source} group={group} showMachine={props.showMachine} />
            ))
          : mode === "machine"
            ? props.usage.machines.map((machine) => (
                <MachineGroup key={machine.environmentId} machine={machine} />
              ))
            : props.usage.items.map((item) => (
                <UsageItemRow key={item.machineKey} item={item} showMachine={props.showMachine} />
              ))}
      </View>
    </>
  );
}

function MachineGroup({ machine }: { readonly machine: BotMachineTokenUsageGroup }) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const offlineLabel = gt({ context: "machine status when disconnected" })`Offline`;
  const activeItems = machine.items.filter(
    (item) => itemTokenTotal(item) > 0 || item.running.length > 0 || item.unmeasuredTurns > 0,
  );
  return (
    <>
      <SectionTitle
        title={machine.offline ? `${machine.label} · ${offlineLabel}` : machine.label}
        trailing={[
          formatTokens(machine.tokens, locale),
          machine.costUsd === null ? null : formatUsd(machine.costUsd, locale),
        ]
          .filter((entry) => entry !== null)
          .join(" · ")}
      />
      {activeItems.length === 0 ? (
        <Text textRole="label" className="pb-2 text-foreground-muted">
          {gt`No token usage in this window.`}
        </Text>
      ) : (
        activeItems.map((item) => <UsageItemRow key={item.machineKey} item={item} />)
      )}
    </>
  );
}

/** Main is one item on a single machine, so its row stands for its section; multiple machines list each. */
function SourceGroup({
  group,
  showMachine,
}: {
  readonly group: BotMachineTokenUsageSourceGroup;
  readonly showMachine: boolean;
}) {
  const locale = useFormattingLocale();
  const sourceLabel = useSourceLabel();
  if (group.items.length === 0) return null;
  if (group.source === "main" && group.items.length === 1) {
    return group.items.map((item) => (
      <UsageItemRow key={item.machineKey} item={item} showMachine={showMachine} />
    ));
  }
  return (
    <>
      <SectionTitle
        title={sourceLabel(group.source)}
        trailing={[
          formatTokens(group.tokens, locale),
          group.costUsd === null ? null : formatUsd(group.costUsd, locale),
        ]
          .filter((entry) => entry !== null)
          .join(" · ")}
      />
      {group.items.map((item) => (
        <UsageItemRow key={item.machineKey} item={item} showMachine={showMachine} />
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

function UsageItemRow({
  item,
  showMachine = false,
}: {
  readonly item: BotMachineTokenUsageItem;
  readonly showMachine?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const itemTitle = useItemTitle();
  const [expanded, setExpanded] = useState(false);
  const count = item.runs;
  const meta = [
    showMachine ? item.machineLabel : null,
    item.offline ? gt({ context: "machine status when disconnected" })`Offline` : null,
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
            {meta.filter((entry) => entry !== null).join(" · ")}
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
function RunningRow({
  entry,
  showMachine,
}: {
  readonly entry: BotMachineTokenUsageRunningEntry;
  readonly showMachine: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const itemTitle = useItemTitle();
  const startedAtMs = entry.startedAt === null ? null : Date.parse(entry.startedAt);
  const nowMs = useVisibleElapsedClock(startedAtMs);
  const sofar = entry.totals === null ? null : tokenTotal(entry.totals);
  const meta = [
    showMachine ? entry.machineLabel : null,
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
              {formatLiveDuration(Math.max(0, nowMs - startedAtMs), m, locale)}
            </Text>
          )}
        </View>
      </View>
    </View>
  );
}

function Footnotes(props: {
  readonly usage: MergedBotTokenUsage;
  readonly launchedThreads: boolean;
}) {
  const { usage } = props;
  const gt = useGT();
  const locale = useFormattingLocale();
  const offlineMachines = usage.machines.filter((machine) => machine.offline);
  const unmeasured = usage.unmeasuredTurns;
  const unpriced = usage.unpricedTurns;
  const remote = usage.remoteDelegations.length;
  const notes = [
    usage.otherTokens === 0
      ? null
      : gt`${{ tokens: formatTokens(usage.otherTokens, locale) }} tokens came from other requests of the same agent, such as compaction and subagents. They have no cache split, so the cost leaves them out.`,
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
  if (offlineMachines.length === 0 && notes.length === 0) return null;
  return (
    <View className="gap-1.5 pt-5">
      {offlineMachines.map((machine) => (
        <Text key={`offline:${machine.environmentId}`} className="text-xs text-foreground-muted">
          {gt`${{ machine: machine.label }} is offline. Showing finished turns from the last sync.`}
          {machine.snapshotAt === null ? null : (
            <>
              {" · "}
              <RelativeTime timestamp={machine.snapshotAt} />
            </>
          )}
        </Text>
      ))}
      {notes.map((note) => (
        <Text key={note} className="text-xs text-foreground-muted">
          {note}
        </Text>
      ))}
    </View>
  );
}
