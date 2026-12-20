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
  type BotMachineTokenUsageSourceGroup,
  type BotTokenUsageBar,
  type MergedBotTokenUsage,
} from "@t3tools/client-runtime/state/bot-token-usage";
import type {
  BotTokenUsageSource,
  BotTokenUsageWindow,
  EnvironmentId,
  UsageTokenTotals,
} from "@t3tools/contracts";
import { formatModelSlugName } from "@t3tools/shared/model";
import {
  formatCount,
  formatDayShort,
  formatRelativeHourShort,
  formatTokens,
  formatUsd,
} from "@t3tools/shared/usageFormat";
import { plural, part as gtPart, T, useGT, useMessages } from "gt-react";
import {
  CalendarClockIcon,
  ChevronDownIcon,
  InfoIcon,
  MessageSquareIcon,
  SplitIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { cn } from "../../lib/utils";
import { useEnvironmentMachines } from "../../state/environments";
import { resolveHour12 } from "../../timestampFormat";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { RelativeTimeLabel, TopStatusIcon, WorkingDuration } from "../sidebar/SidebarThreadRow";
import { Button } from "../ui/button";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuTrigger,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { UsageShareBar } from "../usage/UsageShareBar";
import { TYPE_COLORS, tokenTypeSegments } from "../usage/usageBreakdown";
import {
  OTHER_REQUESTS_COLOR,
  OTHER_REQUESTS_LABEL,
  SOURCE_COLORS,
  SOURCE_LABELS,
  WINDOW_LABELS,
  botTokenUsageItemTitle,
  delegationState,
} from "./botTokenUsagePresentation";
import { useBotTokenUsage, type BotTokenUsageMachineFailure } from "./useBotTokenUsage";

const SOURCE_ICONS = {
  main: MessageSquareIcon,
  routine: CalendarClockIcon,
  delegation: SplitIcon,
} as const;

type BreakdownGrouping = "source" | "machine" | "item";

/** The bot room's token usage across connected paired machines: one window, filterable and split by machine. */
export function BotTokenUsageTab({ target }: { readonly target: BotTarget }) {
  const gt = useGT();
  const m = useMessages();
  const machineKinds = useEnvironmentMachines();
  const [usageWindow, setUsageWindow] = useState<BotTokenUsageWindow>(
    DEFAULT_BOT_TOKEN_USAGE_WINDOW,
  );
  const [selectedMachine, setSelectedMachine] = useState<EnvironmentId | "all">("all");
  const { isPending, sources, machines, failures, refresh } = useBotTokenUsage(
    target,
    usageWindow,
    { poll: false },
  );
  const activeMachineFilter =
    selectedMachine !== "all" && machines.some((entry) => entry.environmentId === selectedMachine)
      ? selectedMachine
      : "all";
  const merged = mergeBotTokenUsages(sources, activeMachineFilter);
  const selectedMachineEntry =
    activeMachineFilter === "all"
      ? null
      : (machines.find((entry) => entry.environmentId === activeMachineFilter) ?? null);
  const selectedMachineLabel =
    selectedMachineEntry === null ? gt`All machines` : selectedMachineEntry.label;
  const offlineLabel = gt({ context: "machine status when disconnected" })`Offline`;
  const visibleFailures =
    activeMachineFilter === "all"
      ? failures
      : failures.filter((failure) => failure.environmentId === activeMachineFilter);

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-1.5 px-1 pt-0.5">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <Menu>
            <MenuTrigger render={<Button size="xs" variant="outline" />}>
              {m(WINDOW_LABELS[usageWindow])}
              <ChevronDownIcon className="size-3 text-muted-foreground" />
            </MenuTrigger>
            <MenuPopup align="start" side="bottom">
              <MenuRadioGroup
                value={usageWindow}
                onValueChange={(next) => setUsageWindow(next as BotTokenUsageWindow)}
              >
                {BOT_TOKEN_USAGE_WINDOWS.map((option) => (
                  <MenuRadioItem key={option} value={option}>
                    <span className="flex items-center gap-2">
                      <span className="flex-1">{m(WINDOW_LABELS[option])}</span>
                      <MenuRadioItemIndicator />
                    </span>
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuPopup>
          </Menu>
          {machines.length > 1 ? (
            <Menu>
              <MenuTrigger render={<Button size="xs" variant="outline" className="max-w-36" />}>
                {activeMachineFilter === "all" ? null : (
                  <EnvironmentMachineIcon
                    aria-hidden
                    kind={machineKinds.get(activeMachineFilter) ?? "server"}
                    className="size-3 shrink-0"
                  />
                )}
                <span className="min-w-0 truncate">{selectedMachineLabel}</span>
                {selectedMachineEntry?.offline ? (
                  <span className="shrink-0 text-2xs text-muted-foreground">{offlineLabel}</span>
                ) : null}
                <ChevronDownIcon className="size-3 shrink-0 text-muted-foreground" />
              </MenuTrigger>
              <MenuPopup align="start" side="bottom">
                <MenuRadioGroup
                  value={activeMachineFilter}
                  onValueChange={(next) => setSelectedMachine(next as EnvironmentId | "all")}
                >
                  <MenuRadioItem value="all">
                    <span className="flex items-center gap-2">
                      <span className="flex-1">{gt`All machines`}</span>
                      <MenuRadioItemIndicator />
                    </span>
                  </MenuRadioItem>
                  {machines.map((entry) => (
                    <MenuRadioItem key={entry.environmentId} value={entry.environmentId}>
                      <span className="flex items-center gap-2">
                        <EnvironmentMachineIcon
                          aria-hidden
                          kind={machineKinds.get(entry.environmentId) ?? "server"}
                          className="size-3 shrink-0"
                        />
                        <span className="flex-1 truncate">{entry.label}</span>
                        {entry.offline ? (
                          <span className="shrink-0 text-2xs text-muted-foreground">
                            {offlineLabel}
                          </span>
                        ) : null}
                        <MenuRadioItemIndicator />
                      </span>
                    </MenuRadioItem>
                  ))}
                </MenuRadioGroup>
              </MenuPopup>
            </Menu>
          ) : null}
        </div>
        {isPending ? (
          <Spinner size="xs" tone="muted" />
        ) : merged === null ? null : (
          <span className="text-2xs text-muted-foreground">
            <RelativeTimeLabel timestamp={merged.readAt} />
          </span>
        )}
      </div>
      {merged !== null ? (
        <>
          {visibleFailures.length > 0 ? (
            <PartialFailuresNotice failures={visibleFailures} onRetry={refresh} />
          ) : null}
          <UsageReport
            usage={merged}
            showMachine={merged.multiMachine && activeMachineFilter === "all"}
          />
        </>
      ) : visibleFailures.length > 0 ? (
        <p className="flex items-center gap-2 px-2 py-3 text-xs text-muted-foreground">
          <T>Could not read token usage.</T>
          <Button size="xs" variant="ghost" onClick={refresh}>
            {gt`Try again`}
          </Button>
        </p>
      ) : (
        <div className="flex justify-center py-6">
          <Spinner size="sm" tone="muted" />
        </div>
      )}
    </>
  );
}

function PartialFailuresNotice({
  failures,
  onRetry,
}: {
  readonly failures: ReadonlyArray<BotTokenUsageMachineFailure>;
  readonly onRetry: () => void;
}) {
  const gt = useGT();
  const names = failures.map((failure) => failure.label).join(", ");
  return (
    <div className="flex items-center justify-between gap-2 px-2 pt-1 text-2xs text-muted-foreground">
      <span className="min-w-0 truncate">
        {gt`Could not read token usage from ${{ machines: names }}.`}
      </span>
      <Button size="xs" variant="ghost" className="shrink-0" onClick={onRetry}>
        {gt`Try again`}
      </Button>
    </div>
  );
}

function UsageReport({
  usage,
  showMachine,
}: {
  readonly usage: MergedBotTokenUsage;
  readonly showMachine: boolean;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const total = usage.tokens;
  const [storedGrouping, setGrouping] = useState<BreakdownGrouping>("source");
  const grouping: BreakdownGrouping =
    storedGrouping === "machine" && !showMachine ? "source" : storedGrouping;

  if (total === 0 && usage.running.length === 0) {
    return (
      <div className="flex flex-col gap-1 px-1 pt-1 pb-2">
        <p className="m-0 px-1 py-2 text-xs text-muted-foreground">
          <T>No token usage in this window.</T>
        </p>
        <Footnotes usage={usage} />
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3 px-1 pt-1 pb-2">
      <div className="flex items-end justify-between gap-3 px-1">
        <div className="flex min-w-0 flex-col">
          <SharedTooltipTrigger
            label={gt`An estimate at API list prices. A subscription plan bills differently.`}
            render={
              <span className="flex w-fit items-center gap-1 text-2xs text-muted-foreground" />
            }
          >
            {gt`Estimated cost`}
            <InfoIcon aria-hidden className="size-3" />
          </SharedTooltipTrigger>
          <span className="text-base font-medium text-foreground tabular-nums">
            {usage.costUsd === null
              ? gt({ context: "a cost that cannot be estimated" })`Unknown`
              : formatUsd(usage.costUsd, locale)}
          </span>
        </div>
        <div className="flex flex-col items-end">
          <span className="text-2xs text-muted-foreground">{gt`Tokens`}</span>
          <SharedTooltipTrigger
            label={formatCount(total, locale)}
            render={<span className="text-sm font-medium text-foreground tabular-nums" />}
          >
            {formatTokens(total, locale)}
          </SharedTooltipTrigger>
        </div>
      </div>
      <UsageBars usage={usage} />
      <div className="px-1">
        <UsageShareBar
          label={gt`Token types`}
          segments={[
            ...tokenTypeSegments(usage.totals),
            {
              label: OTHER_REQUESTS_LABEL,
              value: usage.otherTokens,
              color: OTHER_REQUESTS_COLOR,
            },
          ]}
          format={(value) => formatTokens(value, locale)}
        />
      </div>
      <section className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center justify-between gap-2 px-1">
          <h3 className="text-sm font-medium text-foreground">{gt`Breakdown`}</h3>
          <ToggleGroup
            aria-label={gt`Group token usage`}
            value={[grouping]}
            onValueChange={(next) => {
              const value = next[0];
              if (value === "source" || value === "machine" || value === "item") {
                setGrouping(value);
              }
            }}
          >
            <ToggleGroupItem value="source">{gt`By source`}</ToggleGroupItem>
            {showMachine ? (
              <ToggleGroupItem value="machine">{gt`By machine`}</ToggleGroupItem>
            ) : null}
            <ToggleGroupItem value="item">{gt`By item`}</ToggleGroupItem>
          </ToggleGroup>
        </div>
        <ul className="m-0 flex list-none flex-col p-0">
          {grouping === "source"
            ? usage.groups.map((group) => (
                <GroupRow key={group.source} group={group} showMachine={showMachine} />
              ))
            : grouping === "machine"
              ? usage.machines.map((machine) => (
                  <MachineGroupRow key={machine.environmentId} machine={machine} />
                ))
              : usage.items.map((item) => (
                  <ItemRow key={item.machineKey} item={item} showSource showMachine={showMachine} />
                ))}
        </ul>
      </section>
      <Footnotes usage={usage} />
    </div>
  );
}

function UsageBars({ usage }: { readonly usage: MergedBotTokenUsage }) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const hour12 = usePrimarySettings((settings) => resolveHour12(settings.timestampFormat));
  const timeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const bars = botTokenUsageBars(usage, timeZone);
  const [hovered, setHovered] = useState<number | null>(null);
  const hourly = usage.window === "24h";
  const labelOf = (bar: BotTokenUsageBar) =>
    hourly
      ? formatRelativeHourShort(
          bar.key,
          usage.readAt,
          timeZone,
          hour12,
          (hour, daysAgo) =>
            daysAgo === 0
              ? gt({ context: "an hour of today, such as 3 PM today" })`${{ hour }} today`
              : gt({
                  context: "an hour of yesterday, such as 3 PM yesterday",
                })`${{ hour }} yesterday`,
          locale,
        )
      : formatDayShort(bar.key, locale);
  const barTotal = (bar: BotTokenUsageBar) => bar.main + bar.routine + bar.delegation;
  const peak = Math.max(1, ...bars.map(barTotal));
  const shown = hovered === null ? null : (bars[hovered] ?? null);
  const shownValues: Record<BotTokenUsageSource, number> =
    shown ??
    bars.reduce(
      (sum, bar) => ({
        main: sum.main + bar.main,
        routine: sum.routine + bar.routine,
        delegation: sum.delegation + bar.delegation,
      }),
      { main: 0, routine: 0, delegation: 0 },
    );
  return (
    <section className="flex flex-col gap-1.5 px-1">
      <h3 className="text-sm font-medium text-foreground">{hourly ? gt`By hour` : gt`By day`}</h3>
      <div
        aria-hidden
        className="flex h-16 items-end gap-px border-b border-border"
        onPointerLeave={() => setHovered(null)}
      >
        {bars.map((bar, index) => (
          <div
            key={bar.key}
            className={cn(
              "flex h-full min-w-0 flex-1 flex-col-reverse rounded-t-xs",
              hovered === index && "bg-accent/60",
            )}
            onPointerEnter={() => setHovered(index)}
          >
            {BOT_TOKEN_USAGE_SOURCES.map((source) =>
              bar[source] > 0 ? (
                <div
                  key={source}
                  className="w-full shrink-0 first:rounded-none last:rounded-t-xs"
                  style={{
                    height: `${(bar[source] / peak) * 100}%`,
                    backgroundColor: SOURCE_COLORS[source],
                  }}
                />
              ) : null,
            )}
          </div>
        ))}
      </div>
      <div aria-hidden className="flex justify-between text-3xs text-muted-foreground tabular-nums">
        <span>{bars[0] ? labelOf(bars[0]) : null}</span>
        <span>{bars.at(-1) ? labelOf(bars.at(-1)!) : null}</span>
      </div>
      <div className="flex flex-col gap-0.5">
        <span className="text-2xs text-muted-foreground tabular-nums">
          {shown === null ? gt`Whole window` : labelOf(shown)}
        </span>
        <ul className="m-0 flex list-none flex-wrap gap-x-3 gap-y-0.5 p-0 text-xs">
          {BOT_TOKEN_USAGE_SOURCES.map((source) => (
            <li key={source} className="flex items-center gap-1.5">
              <span
                aria-hidden
                className="size-2 rounded-xs"
                style={{ backgroundColor: SOURCE_COLORS[source] }}
              />
              <span className="text-muted-foreground">{m(SOURCE_LABELS[source])}</span>
              <span className="text-foreground tabular-nums">
                {formatTokens(shownValues[source], locale)}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

const ROW_CLASS = "flex w-full min-w-0 items-start gap-2 rounded-md px-2 py-1.5 text-left";
const EXPANDABLE_ROW_CLASS =
  "cursor-pointer transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70";

/** A row without children has nothing to unfold, so it is not a button. */
function UsageRow(props: {
  readonly icon: ReactNode;
  readonly title: string;
  readonly meta: ReadonlyArray<string | null>;
  readonly tokens: number;
  readonly costUsd: number | null;
  readonly defaultOpen?: boolean;
  readonly children?: ReactNode;
}) {
  const locale = useFormattingLocale();
  const [open, setOpen] = useState(props.defaultOpen ?? false);
  const meta = props.meta.filter((part) => part !== null).join(" · ");
  const expandable = props.children !== undefined;
  const content = (
    <>
      <span className="flex h-5 shrink-0 items-center">{props.icon}</span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-center gap-1">
          <span className="min-w-0 truncate text-sm font-medium text-foreground">
            {props.title}
          </span>
          {expandable ? (
            <ChevronDownIcon
              aria-hidden
              className={cn(
                "size-3 shrink-0 text-muted-foreground transition-transform",
                !open && "-rotate-90",
              )}
            />
          ) : null}
        </span>
        <span className="min-w-0 truncate text-2xs text-muted-foreground">{meta}</span>
      </span>
      <span className="flex shrink-0 flex-col items-end tabular-nums">
        <span className="text-xs leading-5 text-foreground">
          {formatTokens(props.tokens, locale)}
        </span>
        {props.costUsd === null ? null : (
          <span className="text-2xs text-muted-foreground">{formatUsd(props.costUsd, locale)}</span>
        )}
      </span>
    </>
  );
  return (
    <li className="list-none">
      {expandable ? (
        <button
          type="button"
          aria-expanded={open}
          className={cn(ROW_CLASS, EXPANDABLE_ROW_CLASS)}
          onClick={() => setOpen(!open)}
        >
          {content}
        </button>
      ) : (
        <div className={ROW_CLASS}>{content}</div>
      )}
      {expandable && open ? (
        <div className="flex flex-col gap-2 pt-0.5 pr-2 pb-2 pl-8">{props.children}</div>
      ) : null}
    </li>
  );
}

function MachineGroupRow({ machine }: { readonly machine: BotMachineTokenUsageGroup }) {
  const gt = useGT();
  const machineKinds = useEnvironmentMachines();
  const activeItems = machine.items.filter(
    (item) => itemTokenTotal(item) > 0 || item.running.length > 0 || item.unmeasuredTurns > 0,
  );
  return (
    <UsageRow
      icon={
        <EnvironmentMachineIcon
          aria-hidden
          kind={machineKinds.get(machine.environmentId) ?? "server"}
          className="size-3.5 text-muted-foreground"
        />
      }
      title={machine.label}
      meta={[
        machine.offline ? gt({ context: "machine status when disconnected" })`Offline` : null,
        activeItems.length > 0 ? itemCount(gt, activeItems.length) : gt`No usage`,
        machine.runs > 0 ? runCount(gt, machine.runs) : null,
        machine.runningCount > 0 ? gt`${{ count: machine.runningCount }} running` : null,
      ]}
      tokens={machine.tokens}
      costUsd={machine.costUsd}
      defaultOpen
    >
      {activeItems.length === 0 ? undefined : (
        <>
          <TokenTypes
            totals={machine.totals}
            otherTokens={machine.otherTokens}
            cacheWriteReported={machine.cacheWriteReported}
          />
          <ul className="-ml-6 m-0 flex list-none flex-col p-0">
            {activeItems.map((item) => (
              <ItemRow key={item.machineKey} item={item} showSource />
            ))}
          </ul>
        </>
      )}
    </UsageRow>
  );
}

function GroupRow({
  group,
  showMachine,
}: {
  readonly group: BotMachineTokenUsageSourceGroup;
  readonly showMachine: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const Icon = SOURCE_ICONS[group.source];
  const singleMain =
    group.source === "main" && group.items.length === 1 ? group.items[0] : undefined;
  const runningCount = group.items.reduce((sum, item) => sum + item.running.length, 0);
  return (
    <UsageRow
      icon={<Icon aria-hidden className="size-3.5 text-muted-foreground" />}
      title={m(SOURCE_LABELS[group.source])}
      meta={[
        group.source === "main" && group.items.length <= 1
          ? showMachine && singleMain !== undefined
            ? singleMain.machineLabel
            : null
          : itemCount(gt, group.items.length),
        singleMain?.offline ? gt({ context: "machine status when disconnected" })`Offline` : null,
        group.runs > 0 ? runCount(gt, group.runs) : null,
        singleMain?.model ? modelName(singleMain.model) : null,
        runningCount > 0 ? gt`${{ count: runningCount }} running` : null,
      ]}
      tokens={group.tokens}
      costUsd={group.costUsd}
      defaultOpen={group.source === "delegation"}
    >
      {group.items.length === 0 ? undefined : (
        <>
          <TokenTypes
            totals={group.totals}
            otherTokens={group.otherTokens}
            cacheWriteReported={group.cacheWriteReported}
          />
          {singleMain !== undefined ? (
            <ItemDetails item={singleMain} />
          ) : (
            <ul className="-ml-6 m-0 flex list-none flex-col p-0">
              {group.items.map((item) => (
                <ItemRow key={item.machineKey} item={item} showMachine={showMachine} />
              ))}
            </ul>
          )}
        </>
      )}
    </UsageRow>
  );
}

function ItemRow({
  item,
  showSource = false,
  showMachine = false,
}: {
  readonly item: BotMachineTokenUsageItem;
  readonly showSource?: boolean;
  readonly showMachine?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const state = item.source === "delegation" ? delegationState(item.status) : null;
  return (
    <UsageRow
      icon={<ItemIcon item={item} />}
      title={botTokenUsageItemTitle(item, m)}
      meta={[
        showSource ? m(SOURCE_LABELS[item.source]) : null,
        showMachine ? item.machineLabel : null,
        item.offline ? gt({ context: "machine status when disconnected" })`Offline` : null,
        item.source === "delegation" ? null : runCount(gt, item.runs),
        item.model ? modelName(item.model) : null,
        state === "running"
          ? gt({ context: "a delegated task that is working now" })`Running`
          : state === "waiting"
            ? gt`Waiting`
            : state === "failed"
              ? gt`Failed`
              : state === "stopped"
                ? gt`Stopped`
                : null,
      ]}
      tokens={itemTokenTotal(item)}
      costUsd={item.costUsd}
    >
      <TokenTypes
        totals={item.totals}
        otherTokens={otherRequestTokens(item)}
        cacheWriteReported={item.cacheWriteReported}
      />
      <ItemDetails item={item} />
    </UsageRow>
  );
}

function ItemIcon({ item }: { readonly item: BotMachineTokenUsageItem }) {
  if (item.source !== "delegation") {
    const Icon = SOURCE_ICONS[item.source];
    return <Icon aria-hidden className="size-3.5 text-muted-foreground" />;
  }
  const state = delegationState(item.status);
  return state === "running" ? (
    <TopStatusIcon icon="working" className="text-info-foreground" />
  ) : state === "waiting" ? (
    <TopStatusIcon icon="input" className="text-warning-foreground" />
  ) : state === "failed" ? (
    <TopStatusIcon icon="failed" className="text-error-foreground" />
  ) : (
    <TopStatusIcon icon="done" className="text-muted-foreground/60" />
  );
}

/** The turns of a row still running, below its token types. */
function ItemDetails({ item }: { readonly item: BotMachineTokenUsageItem }) {
  const gt = useGT();
  const locale = useFormattingLocale();
  return (
    <>
      {item.running.map((turn) => (
        <p
          key={`${turn.threadId}:${turn.startedAt}`}
          className="m-0 flex flex-wrap items-center gap-x-1.5 text-2xs text-muted-foreground tabular-nums"
        >
          <span className="text-info-foreground">{gt`Running`}</span>
          <WorkingDuration environmentId={item.environmentId} startedAt={turn.startedAt} />
          {turn.contextTokens === null ? null : (
            <span>{gt`context ${{ tokens: formatTokens(turn.contextTokens, locale) }}`}</span>
          )}
          <span>
            {turn.totals === null
              ? gt`counted when the turn ends`
              : gt`${{ tokens: formatTokens(tokenTotal(turn.totals), locale) }} so far`}
          </span>
        </p>
      ))}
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
  const m = useMessages();
  const locale = useFormattingLocale();
  const values = [
    {
      label: gt({ context: "input tokens" })`Input`,
      value: totals.uncachedInputTokens,
      color: TYPE_COLORS.input,
    },
    { label: gt`Cache read`, value: totals.cachedInputTokens, color: TYPE_COLORS.cacheRead },
    {
      label: gt`Cache write`,
      value: cacheWriteReported ? totals.cacheCreationTokens : null,
      color: TYPE_COLORS.cacheWrite,
    },
    { label: gt`Output`, value: totals.outputTokens, color: TYPE_COLORS.output },
    ...(otherTokens > 0
      ? [{ label: m(OTHER_REQUESTS_LABEL), value: otherTokens, color: OTHER_REQUESTS_COLOR }]
      : []),
  ];
  const sum = tokenTotal(totals) + otherTokens;
  return (
    <div className="flex flex-col gap-1.5">
      {sum > 0 ? (
        <div aria-hidden className="flex h-1.5 gap-0.5">
          {values.map((entry) =>
            entry.value ? (
              <div
                key={entry.label}
                className="h-full min-w-1 rounded-xs first:rounded-l-full last:rounded-r-full"
                style={{
                  flex: `${(entry.value / sum) * 100} 1 0`,
                  backgroundColor: entry.color,
                }}
              />
            ) : null,
          )}
        </div>
      ) : null}
      <ul className="m-0 grid list-none grid-cols-2 gap-x-3 gap-y-0.5 p-0 text-xs">
        {values.map((entry) => (
          <li key={entry.label} className="flex min-w-0 items-center gap-1.5">
            <span
              aria-hidden
              className="size-2 shrink-0 rounded-xs"
              style={{ backgroundColor: entry.color }}
            />
            <span className="min-w-0 truncate text-muted-foreground">{entry.label}</span>
            {entry.value === null ? (
              <SharedTooltipTrigger
                label={gt`This provider does not report cache writes.`}
                render={<span className="ml-auto text-muted-foreground" />}
              >
                {gt({ context: "a token count the provider does not report" })`n/a`}
              </SharedTooltipTrigger>
            ) : (
              <SharedTooltipTrigger
                label={formatCount(entry.value, locale)}
                render={<span className="ml-auto text-foreground tabular-nums" />}
              >
                {formatTokens(entry.value, locale)}
              </SharedTooltipTrigger>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function Footnotes({ usage }: { readonly usage: MergedBotTokenUsage }) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const offlineMachines = usage.machines.filter((machine) => machine.offline);
  const notes = [
    usage.unmeasuredTurns > 0
      ? gt`${plural(
          { count: usage.unmeasuredTurns },
          {
            one: gtPart`${{ count: usage.unmeasuredTurns }} turn reported no token counts.`,
            other: gtPart`${{ count: usage.unmeasuredTurns }} turns reported no token counts.`,
          },
        )}`
      : null,
    usage.unpricedTurns > 0
      ? gt`${plural(
          { count: usage.unpricedTurns },
          {
            one: gtPart`${{ count: usage.unpricedTurns }} turn has no price for its model and is left out of the cost.`,
            other: gtPart`${{ count: usage.unpricedTurns }} turns have no price for their model and are left out of the cost.`,
          },
        )}`
      : null,
    usage.remoteDelegations.length > 0
      ? gt`${plural(
          { count: usage.remoteDelegations.length },
          {
            one: gtPart`${{ count: usage.remoteDelegations.length }} delegated task ran on another machine. Its usage stays there.`,
            other: gtPart`${{ count: usage.remoteDelegations.length }} delegated tasks ran on other machines. Their usage stays there.`,
          },
        )}`
      : null,
    usage.otherTokens === 0
      ? null
      : gt`${{ tokens: formatTokens(usage.otherTokens, locale) }} tokens came from other requests of the same agent, such as compaction and subagents. They have no cache split, so the cost leaves them out.`,
    gt`Threads the bot launched are not counted.`,
  ];
  return (
    <ul className="m-0 flex list-none flex-col gap-1 px-1 pt-1 text-2xs text-muted-foreground">
      {offlineMachines.map((machine) => (
        <li key={`offline:${machine.environmentId}`}>
          {gt`${{ machine: machine.label }} is offline. Showing finished turns from the last sync.`}
          {machine.snapshotAt === null ? null : (
            <>
              {" · "}
              <RelativeTimeLabel timestamp={machine.snapshotAt} />
            </>
          )}
        </li>
      ))}
      {notes.map((note) => (note === null ? null : <li key={note}>{note}</li>))}
    </ul>
  );
}

const modelName = (slug: string) => formatModelSlugName(slug.slice(slug.lastIndexOf("/") + 1));

const runCount = (gt: ReturnType<typeof useGT>, count: number) =>
  gt`${plural(
    { count },
    {
      one: gtPart`${{ count }} run`,
      other: gtPart`${{ count }} runs`,
    },
  )}`;

const itemCount = (gt: ReturnType<typeof useGT>, count: number) =>
  gt`${plural(
    { count },
    {
      one: gtPart`${{ count }} item`,
      other: gtPart`${{ count }} items`,
    },
  )}`;
