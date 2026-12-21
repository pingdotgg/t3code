import type { BotTarget } from "@t3tools/client-runtime/state/bot";
import {
  BOT_TOKEN_USAGE_SOURCES,
  BOT_TOKEN_USAGE_WINDOWS,
  DEFAULT_BOT_TOKEN_USAGE_WINDOW,
  botTokenUsageBars,
  itemTokenTotal,
  mergeBotTokenUsages,
  otherRequestTokens,
  tokenTotal,
  type BotMachineTokenUsageGroup,
  type BotMachineTokenUsageItem,
  type BotMachineTokenUsageRunningEntry,
  type BotMachineTokenUsageSourceGroup,
  type MergedBotTokenUsage,
} from "@t3tools/client-runtime/state/bot-token-usage";
import { formatProviderSubagentStatus } from "@t3tools/client-runtime/state/thread-execution";
import { normalizeSubagentStatus } from "@t3tools/client-runtime/state/thread-subagents";
import type {
  BotTokenUsageItem,
  BotTokenUsageSource,
  BotTokenUsageWindow,
  EnvironmentId,
  UsageTokenTotals,
} from "@t3tools/contracts";
import { formatDayShort, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { formatRelativeHourShort } from "@t3tools/shared/usageFormatCopy";
import { msg, part, plural, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import type { MessageResolver } from "../../i18n/messages";
import { cn } from "../../lib/utils";
import { OTHER_REQUESTS_COLOR, SOURCE_COLORS } from "../botWork/botTokenUsagePresentation";
import { useBotTokenUsage } from "../botWork/useBotTokenUsage";
import { RelativeTimeLabel } from "../sidebar/SidebarThreadRow";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuTrigger,
} from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { TYPE_COLORS } from "../usage/usageBreakdown";
import { is24HourFromTimestampFormat } from "./botMessageTimestamp";
import {
  FloatingBotElapsedDuration,
  FloatingBotSegmentedBar,
  FloatingBotWorkNote,
  FloatingBotWorkSectionHeader,
  formatFloatingBotModelName,
} from "./floatingBotWorkPrimitives";

const CHART_HEIGHT_PX = 80;
const NOT_REPORTED = "–";
const WINDOW_STORAGE_KEY = "t3code:floating-bot-token-window:v1";

function readLocalTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

const SHORT_WINDOW_LABELS = {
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

function readStoredWindow(): BotTokenUsageWindow {
  try {
    const saved = window.localStorage.getItem(WINDOW_STORAGE_KEY);
    if (saved === "24h" || saved === "7d" || saved === "30d") return saved;
  } catch {}
  return DEFAULT_BOT_TOKEN_USAGE_WINDOW;
}

function writeStoredWindow(value: BotTokenUsageWindow): void {
  try {
    window.localStorage.setItem(WINDOW_STORAGE_KEY, value);
  } catch {}
}

function tokenLabel(count: number, tokens: string, resolve: MessageResolver) {
  return resolve(
    msg`${plural({ count }, { one: part`${{ tokens }} token`, other: part`${{ tokens }} tokens` })}`,
  );
}

/**
 * Modeled on mobile's `BotTokenUsagePage`: 24h/7d/30d window, machine filter, Running turns,
 * Estimated cost, Usage over time stacked bars, Token types share bar, Breakdown (source/machine/
 * item), and Footnotes.
 */
export function FloatingBotWorkTokensTab({
  target,
  shown,
  launchedThreads,
}: {
  readonly target: BotTarget;
  readonly shown: boolean;
  readonly launchedThreads: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const [usageWindow, setUsageWindowState] = useState<BotTokenUsageWindow>(() =>
    readStoredWindow(),
  );
  const [selectedMachine, setSelectedMachine] = useState<EnvironmentId | "all">("all");
  const { sources, machines, failures, refresh } = useBotTokenUsage(target, usageWindow, {
    poll: shown,
  });

  const setUsageWindow = (next: BotTokenUsageWindow) => {
    setUsageWindowState(next);
    writeStoredWindow(next);
  };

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
    <div className="flex flex-col pb-3">
      <div className="flex flex-col gap-1.5 pt-2">
        <FloatingBotSegmentedBar
          size="compact"
          selected={usageWindow}
          onSelect={setUsageWindow}
          options={BOT_TOKEN_USAGE_WINDOWS.map((value) => ({
            value,
            label: m(SHORT_WINDOW_LABELS[value].label),
            accessibilityLabel: m(SHORT_WINDOW_LABELS[value].accessibilityLabel),
          }))}
        />

        {machines.length > 1 && machines.length <= 3 ? (
          <FloatingBotSegmentedBar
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
          <Menu>
            <MenuTrigger
              render={
                <button
                  type="button"
                  aria-label={gt`Filter token usage by machine`}
                  className="inline-flex h-7 max-w-full cursor-pointer items-center gap-1 self-start rounded-full bg-foreground/[0.06] px-2.5 text-2xs font-medium text-foreground transition-colors hover:bg-foreground/[0.1] dark:bg-white/[0.08] dark:hover:bg-white/[0.14]"
                />
              }
            >
              <span className="truncate">{selectedMachineLabel}</span>
              <ChevronDownIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
            </MenuTrigger>
            <MenuPopup align="start">
              <MenuRadioGroup
                value={activeMachineFilter}
                onValueChange={(value: string) =>
                  setSelectedMachine(value === "all" ? "all" : (value as EnvironmentId))
                }
              >
                <MenuRadioItem value="all" closeOnClick>
                  <span className="flex flex-1 items-center gap-2">
                    <span className="flex-1 truncate text-xs">{gt`All machines`}</span>
                    <MenuRadioItemIndicator />
                  </span>
                </MenuRadioItem>
                {machines.map((entry) => (
                  <MenuRadioItem key={entry.environmentId} value={entry.environmentId} closeOnClick>
                    <span className="flex flex-1 items-center gap-2">
                      <span className="flex-1 truncate text-xs">
                        {entry.offline ? `${entry.label} · ${offlineLabel}` : entry.label}
                      </span>
                      <MenuRadioItemIndicator />
                    </span>
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuPopup>
          </Menu>
        ) : null}
      </div>

      {visibleFailures.length > 0 ? (
        <div className="flex items-center gap-2 pt-2">
          <div className="min-w-0 flex-1">
            <p className="text-2xs text-destructive-foreground">
              {merged === null
                ? gt`Could not read token usage.`
                : gt`Could not read token usage from ${{
                    machines: visibleFailures.map((failure) => failure.label).join(", "),
                  }}.`}
            </p>
            {visibleFailures.length === 1 ? (
              <p className="line-clamp-2 text-3xs text-muted-foreground">
                {visibleFailures[0]!.error}
              </p>
            ) : null}
          </div>
          <button
            type="button"
            onClick={refresh}
            className="shrink-0 cursor-pointer rounded-full bg-foreground/[0.07] px-2.5 py-1 text-3xs font-medium text-foreground transition-opacity hover:opacity-80 dark:bg-white/[0.1]"
          >
            {gt`Retry`}
          </button>
        </div>
      ) : null}

      {merged === null ? (
        visibleFailures.length === 0 ? (
          <div className="py-3">
            <Spinner size="xs" tone="muted" />
          </div>
        ) : null
      ) : (
        <UsageContent
          usage={merged}
          showMachine={merged.multiMachine && activeMachineFilter === "all"}
          launchedThreads={launchedThreads}
        />
      )}
    </div>
  );
}

function UsageContent({
  usage,
  showMachine,
  launchedThreads,
}: {
  readonly usage: MergedBotTokenUsage;
  readonly showMachine: boolean;
  readonly launchedThreads: boolean;
}) {
  const gt = useGT();
  if (usage.tokens === 0 && usage.running.length === 0) {
    return (
      <>
        <FloatingBotWorkNote>{gt`No token usage in this window.`}</FloatingBotWorkNote>
        <Footnotes usage={usage} launchedThreads={launchedThreads} />
      </>
    );
  }
  return (
    <>
      {usage.running.length > 0 ? (
        <>
          <FloatingBotWorkSectionHeader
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
      ) : null}
      <CostSummary usage={usage} />
      <UsageOverTime usage={usage} />
      <FloatingBotWorkSectionHeader title={gt`Token types`} />
      <TokenTypes
        totals={usage.totals}
        otherTokens={usage.otherTokens}
        cacheWriteReported={usage.cacheWriteReported}
      />
      <Breakdown usage={usage} showMachine={showMachine} />
      <Footnotes usage={usage} launchedThreads={launchedThreads} />
    </>
  );
}

function CostSummary({ usage }: { readonly usage: MergedBotTokenUsage }) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const total = usage.tokens;
  return (
    <div className="flex flex-col gap-0.5 pt-3">
      <span className="text-2xs font-medium text-muted-foreground">{gt`Estimated cost`}</span>
      <div className="flex items-baseline gap-2">
        <span className="truncate text-2xl font-bold tracking-tight text-foreground tabular-nums">
          {usage.costUsd === null
            ? gt({ context: "a cost that cannot be estimated" })`Unknown`
            : formatUsd(usage.costUsd, locale)}
        </span>
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
          {tokenLabel(total, formatTokens(total, locale), m)}
        </span>
      </div>
      <span className="text-3xs text-muted-foreground">
        {gt`At API list prices. A subscription bill differs.`}
      </span>
    </div>
  );
}

function sourceLabelOf(gt: ReturnType<typeof useGT>, source: BotTokenUsageSource): string {
  switch (source) {
    case "main":
      return gt({ context: "token usage source, the bot's own conversation" })`Main`;
    case "routine":
      return gt({ context: "token usage source, scheduled tasks" })`Routines`;
    case "delegation":
      return gt({ context: "token usage source, delegated tasks" })`Delegations`;
  }
}

function itemTitleOf(gt: ReturnType<typeof useGT>, item: BotTokenUsageItem): string {
  if (item.source === "main") return sourceLabelOf(gt, "main");
  const title = item.title?.trim();
  if (title) return title;
  return item.source === "routine" ? gt`Deleted routine` : gt`Subagent`;
}

function SourceDot({ source }: { readonly source: BotTokenUsageSource }) {
  return (
    <span
      aria-hidden
      className="inline-block size-2 shrink-0 rounded-full"
      style={{ backgroundColor: SOURCE_COLORS[source] }}
    />
  );
}

function UsageOverTime({ usage }: { readonly usage: MergedBotTokenUsage }) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const hour12 = !is24HourFromTimestampFormat(timestampFormat);
  const timeZone = readLocalTimeZone();
  const bars = botTokenUsageBars(usage, timeZone);
  const max = bars.reduce(
    (peak, bar) => Math.max(peak, bar.main + bar.routine + bar.delegation),
    0,
  );
  const heightOf = (tokens: number) => (max === 0 ? 0 : (tokens / max) * CHART_HEIGHT_PX);
  const axisLabel = (key: string | undefined) =>
    key === undefined
      ? ""
      : usage.window === "24h"
        ? formatRelativeHourShort(key, usage.readAt, timeZone, hour12, m, locale)
        : formatDayShort(key, locale);

  return (
    <>
      <FloatingBotWorkSectionHeader title={gt`Usage over time`} />
      <div className="flex flex-col gap-1.5">
        <div style={{ height: CHART_HEIGHT_PX }} className="flex items-end gap-px">
          {bars.map((bar) => {
            const sum = bar.main + bar.routine + bar.delegation;
            return (
              <div
                key={bar.key}
                aria-label={`${axisLabel(bar.key)} · ${formatTokens(sum, locale)}`}
                style={{ height: heightOf(sum) }}
                className="flex flex-1 flex-col-reverse overflow-hidden rounded-t-xs"
              >
                {BOT_TOKEN_USAGE_SOURCES.map((source) =>
                  bar[source] > 0 ? (
                    <div
                      key={source}
                      style={{
                        height: heightOf(bar[source]),
                        backgroundColor: SOURCE_COLORS[source],
                      }}
                    />
                  ) : null,
                )}
              </div>
            );
          })}
        </div>
        <div className="flex justify-between text-3xs text-muted-foreground/80">
          <span>{axisLabel(bars[0]?.key)}</span>
          <span>{axisLabel(bars.at(-1)?.key)}</span>
        </div>
        <div className="flex flex-wrap gap-x-3 gap-y-1">
          {usage.groups.map((group) => (
            <span key={group.source} className="inline-flex items-center gap-1.5 text-3xs">
              <SourceDot source={group.source} />
              <span className="text-muted-foreground">{sourceLabelOf(gt, group.source)}</span>
              <span className="text-foreground tabular-nums">
                {formatTokens(group.tokens, locale)}
              </span>
            </span>
          ))}
        </div>
      </div>
    </>
  );
}

function TokenTypes({
  totals,
  otherTokens,
  cacheWriteReported,
}: {
  readonly totals: UsageTokenTotals;
  readonly otherTokens: number;
  readonly cacheWriteReported: boolean;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const types = [
    {
      key: "input",
      label: gt`Uncached input`,
      value: totals.uncachedInputTokens,
      color: TYPE_COLORS.input,
    },
    {
      key: "cacheRead",
      label: gt`Cache read`,
      value: totals.cachedInputTokens,
      color: TYPE_COLORS.cacheRead,
    },
    {
      key: "cacheWrite",
      label: gt`Cache write`,
      value: cacheWriteReported ? totals.cacheCreationTokens : null,
      color: TYPE_COLORS.cacheWrite,
    },
    {
      key: "output",
      label: gt({ context: "output tokens" })`Output`,
      value: totals.outputTokens,
      color: TYPE_COLORS.output,
    },
    ...(otherTokens > 0
      ? [
          {
            key: "otherRequests",
            label: gt({
              context:
                "token type: other requests the same agent made, such as compaction and subagents",
            })`Other requests`,
            value: otherTokens,
            color: OTHER_REQUESTS_COLOR,
          },
        ]
      : []),
  ];
  const shares = types.filter((type) => (type.value ?? 0) > 0);
  const total = shares.reduce((sum, type) => sum + (type.value ?? 0), 0);

  return (
    <div className="flex flex-col gap-1.5">
      {total > 0 ? (
        <div className="flex h-2 w-full gap-0.5">
          {shares.map((type) => (
            <div
              key={type.key}
              className="h-full rounded-xs"
              style={{
                flexGrow: ((type.value ?? 0) / total) * 100,
                backgroundColor: type.color,
              }}
            />
          ))}
        </div>
      ) : null}
      <div className="flex flex-wrap gap-x-3 gap-y-1">
        {types.map((type) => (
          <span key={type.key} className="inline-flex items-center gap-1 text-3xs">
            <span
              aria-hidden
              className="inline-block size-2 shrink-0 rounded-xs"
              style={{ backgroundColor: type.color }}
            />
            <span className="text-muted-foreground">{type.label}</span>
            <span
              aria-label={type.value === null ? gt`Not reported` : undefined}
              className="text-foreground tabular-nums"
            >
              {type.value === null ? NOT_REPORTED : formatTokens(type.value, locale)}
            </span>
          </span>
        ))}
      </div>
    </div>
  );
}

type BreakdownMode = "source" | "machine" | "item";

function Breakdown({
  usage,
  showMachine,
}: {
  readonly usage: MergedBotTokenUsage;
  readonly showMachine: boolean;
}) {
  const gt = useGT();
  const [storedMode, setMode] = useState<BreakdownMode>("source");
  const mode: BreakdownMode = storedMode === "machine" && !showMachine ? "source" : storedMode;
  return (
    <>
      <FloatingBotWorkSectionHeader title={gt`Breakdown`} />
      <FloatingBotSegmentedBar
        size="compact"
        selected={mode}
        onSelect={setMode}
        options={[
          { value: "source", label: gt({ context: "group token usage by source" })`By source` },
          ...(showMachine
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
      <div className="flex flex-col pt-1.5">
        {mode === "source"
          ? usage.groups.map((group) => (
              <SourceGroup key={group.source} group={group} showMachine={showMachine} />
            ))
          : mode === "machine"
            ? usage.machines.map((machine) => (
                <MachineGroup key={machine.environmentId} machine={machine} />
              ))
            : usage.items.map((item) => (
                <UsageItemRow key={item.machineKey} item={item} showMachine={showMachine} />
              ))}
      </div>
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
      <FloatingBotWorkSectionHeader
        title={machine.offline ? `${machine.label} · ${offlineLabel}` : machine.label}
        trailing={[
          formatTokens(machine.tokens, locale),
          machine.costUsd === null ? null : formatUsd(machine.costUsd, locale),
        ]
          .filter((entry) => entry !== null)
          .join(" · ")}
      />
      {activeItems.length === 0 ? (
        <p className="pb-1.5 text-3xs text-muted-foreground">{gt`No token usage in this window.`}</p>
      ) : (
        activeItems.map((item) => <UsageItemRow key={item.machineKey} item={item} />)
      )}
    </>
  );
}

function SourceGroup({
  group,
  showMachine,
}: {
  readonly group: BotMachineTokenUsageSourceGroup;
  readonly showMachine: boolean;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  if (group.items.length === 0) return null;
  if (group.source === "main" && group.items.length === 1) {
    return group.items.map((item) => (
      <UsageItemRow key={item.machineKey} item={item} showMachine={showMachine} />
    ));
  }
  return (
    <>
      <FloatingBotWorkSectionHeader
        title={sourceLabelOf(gt, group.source)}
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
  const [expanded, setExpanded] = useState(false);
  const count = item.runs;
  const meta = [
    showMachine ? item.machineLabel : null,
    item.offline ? gt({ context: "machine status when disconnected" })`Offline` : null,
    gt`${plural({ count }, { one: part`${{ count }} run`, other: part`${{ count }} runs` })}`,
    formatFloatingBotModelName(item.model),
    item.source === "delegation" && item.status !== null
      ? formatProviderSubagentStatus(
          { status: normalizeSubagentStatus(item.status), startedAt: null, completedAt: null },
          0,
          m,
        )
      : null,
  ]
    .filter((entry) => entry !== null)
    .join(" · ");

  return (
    <div className="flex flex-col">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
        className="flex w-full cursor-pointer items-start gap-2 rounded-lg px-1 py-1.5 text-left transition-colors hover:bg-foreground/[0.05] dark:hover:bg-white/[0.06]"
      >
        <span className="flex h-4 items-center">
          <SourceDot source={item.source} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex items-center gap-1.5">
            <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
              {itemTitleOf(gt, item)}
            </span>
            <span className="shrink-0 text-xs text-foreground tabular-nums">
              {formatTokens(itemTokenTotal(item), locale)}
            </span>
            <ChevronRightIcon
              aria-hidden
              className={cn(
                "size-3 shrink-0 text-muted-foreground/70 transition-transform duration-150 motion-reduce:transition-none",
                expanded && "rotate-90",
              )}
            />
          </span>
          <span className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-3xs text-muted-foreground">{meta}</span>
            {item.costUsd === null ? null : (
              <span className="shrink-0 text-3xs text-muted-foreground tabular-nums">
                {formatUsd(item.costUsd, locale)}
              </span>
            )}
          </span>
        </span>
      </button>
      {expanded ? (
        <div className="py-1.5 pl-5">
          <TokenTypes
            totals={item.totals}
            otherTokens={otherRequestTokens(item)}
            cacheWriteReported={item.cacheWriteReported}
          />
        </div>
      ) : null}
    </div>
  );
}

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
  const sofar = entry.totals === null ? null : tokenTotal(entry.totals);
  const meta = [
    showMachine ? entry.machineLabel : null,
    entry.contextTokens === null
      ? null
      : gt`${{ tokens: formatTokens(entry.contextTokens, locale) }} context`,
    entry.totals === null || entry.costUsd === null ? null : formatUsd(entry.costUsd, locale),
  ]
    .filter((entryPart) => entryPart !== null)
    .join(" · ");

  return (
    <div className="flex items-start gap-2 px-1 py-1.5">
      <span className="flex h-4 items-center">
        <SourceDot source={entry.item.source} />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex items-center gap-1.5">
          <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
            {itemTitleOf(gt, entry.item)}
          </span>
          {sofar === null ? null : (
            <span className="shrink-0 text-xs text-foreground tabular-nums">
              {tokenLabel(sofar, formatTokens(sofar, locale), m)}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-3xs text-muted-foreground">{meta}</span>
          <FloatingBotElapsedDuration startedAt={entry.startedAt} />
        </div>
      </div>
    </div>
  );
}

function Footnotes({
  usage,
  launchedThreads,
}: {
  readonly usage: MergedBotTokenUsage;
  readonly launchedThreads: boolean;
}) {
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
    launchedThreads ? gt`Threads the bot launched are not counted.` : null,
  ].filter((note): note is string => note !== null);

  if (offlineMachines.length === 0 && notes.length === 0) return null;
  return (
    <div className="flex flex-col gap-1 pt-4">
      {offlineMachines.map((machine) => (
        <p key={`offline:${machine.environmentId}`} className="text-3xs text-muted-foreground">
          {gt`${{ machine: machine.label }} is offline. Showing finished turns from the last sync.`}
          {machine.snapshotAt === null ? null : (
            <>
              {" · "}
              <RelativeTimeLabel timestamp={machine.snapshotAt} />
            </>
          )}
        </p>
      ))}
      {notes.map((note) => (
        <p key={note} className="text-3xs text-muted-foreground">
          {note}
        </p>
      ))}
    </div>
  );
}
