import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import type { LimitAccount, LimitPool } from "@t3tools/shared/usageLimits";
import { remainingPercent, usageLimitDisplayPercent } from "@t3tools/shared/usageLimits";
import {
  filterLedgerRows,
  type LedgerCell,
  type LedgerColumn,
  type LedgerRow,
} from "@t3tools/shared/usageLimitLedger";
import {
  formatDuration,
  ledgerBalance,
  ledgerCellTiming,
  ledgerCountdown,
  ledgerDisplay,
  ledgerMachineValues,
  ledgerStatus,
  ledgerTotal,
  ledgerWindowLabel,
  resetCreditChoices,
} from "@t3tools/shared/usageLimitsCopy";
import { useGT, useMessages } from "gt-react";
import {
  AlertTriangleIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  Clock3Icon,
  EyeIcon,
  EyeOffIcon,
  LockKeyholeIcon,
  SlidersHorizontalIcon,
  TicketIcon,
  TrendingUpIcon,
} from "lucide-react";
import { useState, type CSSProperties, type ReactNode } from "react";

import {
  updateClientSettings,
  useClientSettings,
  usePrimarySettings,
} from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { formatFullTimestamp, formatUpcomingTimestamp } from "../../timestampFormat";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { ResetCredits, barColor } from "./UsageLimits";

export interface LimitDisplay {
  readonly emails: boolean;
  readonly clock: boolean;
}

export function LimitDisplayControls({
  display,
  onChange,
  compact = false,
}: {
  readonly compact?: boolean;
  readonly display: LimitDisplay;
  readonly onChange: (next: LimitDisplay) => void;
}) {
  const gt = useGT();
  const used = useClientSettings((s) => s.usageLimitsShowUsed);
  const toggleEmails = (
    <Button
      size="xs"
      variant="ghost-muted"
      aria-pressed={display.emails}
      onClick={() => onChange({ ...display, emails: !display.emails })}
    >
      {display.emails ? <EyeOffIcon /> : <EyeIcon />}
      {display.emails ? gt`Hide emails` : gt`Show emails`}
    </Button>
  );
  return (
    <>
      {!compact && toggleEmails}
      <Popover>
        <PopoverTrigger
          render={<Button size="xs" variant="ghost-muted" aria-label={gt`Quota display`} />}
        >
          <span className="hidden @4xl/usage-header:inline">
            {used ? gt`Quota used` : gt`Quota left`}
          </span>
          <SlidersHorizontalIcon />
        </PopoverTrigger>
        <PopoverPopup align="end" padding="compact" aria-label={gt`Quota display`}>
          <div className="flex flex-col items-start gap-2">
            <ToggleGroup
              aria-label={gt`Quota display`}
              value={[used ? "used" : "left"]}
              onValueChange={([v]) => {
                if (v) void updateClientSettings({ usageLimitsShowUsed: v === "used" });
              }}
            >
              <Toggle value="left">{gt`Quota left`}</Toggle>
              <Toggle value="used">{gt`Quota used`}</Toggle>
            </ToggleGroup>
            <ToggleGroup
              aria-label={gt`Reset time`}
              value={[display.clock ? "clock" : "relative"]}
              onValueChange={([v]) => {
                if (v) onChange({ ...display, clock: v === "clock" });
              }}
            >
              <Toggle value="relative">{gt`Countdown`}</Toggle>
              <Toggle value="clock">{gt`Reset time`}</Toggle>
            </ToggleGroup>
            {compact && toggleEmails}
          </div>
        </PopoverPopup>
      </Popover>
    </>
  );
}

function useLedgerTimes(now: number, absolute: boolean) {
  const format = usePrimarySettings((settings) => settings.timestampFormat);
  const m = useMessages();
  const clock = (at: number) =>
    formatUpcomingTimestamp(new Date(at).toISOString(), format, now, undefined, m);
  const reset = (at: number | null) =>
    absolute && at !== null && Number.isFinite(at) && at > now
      ? clock(at)
      : ledgerCountdown(at, now, m);
  const checked = (iso: string) => formatFullTimestamp(iso, format);
  return { clock, reset, checked, absolute, now };
}
type Times = ReturnType<typeof useLedgerTimes>;

function LimitBar({
  amount,
  color,
  tick,
  locked,
}: {
  readonly amount: number;
  readonly color: string;
  readonly tick?: number | null;
  readonly locked?: number;
}) {
  return (
    <span className="relative block h-1 w-full min-w-0 rounded-sm bg-foreground/15" aria-hidden>
      <span
        className="absolute inset-y-0 start-0 rounded-sm"
        style={{ width: `${amount}%`, backgroundColor: color }}
      />
      {locked ? (
        <span
          className="absolute inset-y-0 text-muted-foreground"
          style={{
            insetInlineStart: `${amount}%`,
            width: `${locked}%`,
            backgroundImage: `repeating-linear-gradient(135deg, transparent 0 1px, ${color} 1px 2px, transparent 2px 50%)`,
            backgroundSize: "6px 6px",
          }}
        />
      ) : null}
      {tick != null ? (
        <span
          className="absolute -inset-y-0.5 w-px bg-foreground ring-1 ring-background"
          style={{ insetInlineStart: `clamp(1px,${tick}%,calc(100% - 1px))` }}
        />
      ) : null}
    </span>
  );
}

function LimitValue({
  cell,
  label,
  used,
  times,
  color,
  expanded,
  zeroCap,
}: {
  readonly cell: LedgerCell | null;
  readonly label: string;
  readonly used: boolean;
  readonly times: Times;
  readonly color: string;
  readonly expanded: boolean;
  readonly zeroCap: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const heading = expanded ? (
    <span className="font-medium text-foreground">{label}</span>
  ) : (
    <span className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere] @2xl/ledger:hidden">
      {label}
    </span>
  );
  if (!cell) {
    return (
      <span className="flex flex-wrap items-center gap-2">
        {heading}
        <span className="text-xs text-muted-foreground">
          {zeroCap ? gt`$0 cap` : gt`Not reported`}
        </span>
      </span>
    );
  }
  const { remaining, stale, low, locked, overPace, at, timeLeft } = cell;
  const value = usageLimitDisplayPercent(remaining, used);
  const time = timeLeft == null ? null : usageLimitDisplayPercent(timeLeft, used);
  const barColor =
    locked || stale
      ? "var(--muted-foreground)"
      : low || overPace
        ? "var(--warning-foreground)"
        : color;
  const stamp = ledgerCellTiming(cell, times.reset, m);
  const balance = ledgerBalance(cell, used, m);
  const detail = expanded || locked;
  return (
    <span className="@container/value flex min-w-0 flex-col gap-1 text-xs tabular-nums">
      <span className="flex min-w-0 flex-wrap items-baseline gap-x-1 gap-y-1 @min-[12rem]/value:gap-x-2">
        {heading}
        <span
          className={cn(
            "inline-flex flex-wrap items-center gap-1 font-medium text-foreground",
            remaining === 0 && "text-destructive",
            low && "text-warning-foreground",
            (locked || stale) && "text-muted-foreground",
          )}
        >
          {locked && <LockKeyholeIcon className="size-3" />}
          {detail ? (
            balance
          ) : (
            <>
              <span className="sr-only">
                {label} · {balance}
              </span>
              <span className="text-sm font-semibold" aria-hidden>
                {value}%
              </span>
            </>
          )}
          {low && !locked && !stale ? (
            <>
              <AlertTriangleIcon className="size-3" />
              {gt`Low`}
            </>
          ) : null}
        </span>
        {overPace && !low && (
          <span className="inline-flex items-center gap-1 text-warning-foreground">
            <TrendingUpIcon className="size-3" />
            {gt`Over pace`}
          </span>
        )}
        {!detail && (
          <span className="ms-auto text-end text-muted-foreground">
            {stamp}
            {!times.absolute && at && !stale ? (
              <span
                className={
                  overPace || low
                    ? "hidden @min-[18rem]/value:inline"
                    : "hidden @min-[14rem]/value:inline"
                }
              >
                {" "}
                · {times.clock(at)}
              </span>
            ) : null}
          </span>
        )}
      </span>
      <LimitBar
        amount={locked && !used ? 0 : value}
        color={barColor}
        locked={locked ? remaining : 0}
        tick={!expanded && overPace ? time : null}
      />
      {expanded && time !== null && (
        <>
          <span className="flex items-center justify-between text-muted-foreground">
            {used ? gt`Time elapsed` : gt`Time left`} <span>{time}%</span>
          </span>
          <LimitBar amount={time} color="var(--muted-foreground)" />
        </>
      )}
      {detail && (
        <span className="flex items-center gap-1.5 text-balance text-muted-foreground">
          {expanded && <Clock3Icon className="size-3 shrink-0" />}
          {stamp}
          {!locked && !times.absolute && at && !stale ? ` · ${times.clock(at)}` : null}
        </span>
      )}
      {cell.late && <span className="text-muted-foreground">{gt`Reset later than usual`}</span>}
    </span>
  );
}

function MachineReadings({
  account,
  times,
  used,
}: {
  readonly account: LimitAccount;
  readonly times: Times;
  readonly used: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  if (!account.readings) return null;
  return (
    <details open className="group/readings mt-3 border-t border-border/60 text-xs">
      <summary className="flex min-h-9 cursor-pointer list-none items-center gap-1.5 rounded-sm focus-visible:outline-2 focus-visible:outline-ring">
        <ChevronRightIcon className="size-3.5 group-open/readings:rotate-90" />
        <span className="font-medium">{gt`${{ count: account.readings.length }} machines`}</span>
        <span className="ms-auto text-end text-muted-foreground">{gt`Latest from ${{ machine: account.readings[0]!.label }}`}</span>
      </summary>
      {account.readings.map((reading, i) => (
        <div
          key={reading.environmentId}
          className={cn(
            "grid min-w-0 grid-cols-[1fr_auto_auto] items-center gap-x-3 gap-y-1 border-t border-border/60 py-2 tabular-nums @2xl/ledger:grid-cols-[1fr_1fr_2fr_1fr]",
            i > 0 && "text-muted-foreground",
          )}
        >
          <span className="truncate font-medium">{reading.label}</span>
          <time dateTime={reading.checkedAt}>{times.checked(reading.checkedAt)}</time>
          <span className="col-span-full row-start-2 @2xl/ledger:col-span-1 @2xl/ledger:row-start-auto">
            {ledgerMachineValues(reading, used, m)}
          </span>
          <span className="inline-flex items-center justify-end gap-1 font-medium">
            {i === 0 ? (
              <span className="inline-flex items-center gap-1 text-success-foreground">
                <CheckIcon className="size-3.5" />
                {gt`Counted`}
              </span>
            ) : (
              gt`Other reading`
            )}
          </span>
        </div>
      ))}
    </details>
  );
}

type NameMap = ReadonlyMap<string, string>;
type Column = LedgerColumn & { readonly label: string };

function ResetTrend({ column, color }: { readonly column: Column; readonly color: string }) {
  const steps = column.steps;
  if (!column.complete || steps.length < 2 || column.remaining === null) return null;
  const start = 100 - column.remaining;
  const line = steps
    .map((step, index) => `H${(100 * (index + 1)) / steps.length}V${100 - step.after!}`)
    .join("");
  return (
    <svg
      className="h-6 w-16 shrink-0 overflow-visible"
      viewBox="0 -3 100 106"
      preserveAspectRatio="none"
      aria-hidden
    >
      <path
        d={`M0 ${start}${line}`}
        stroke={color}
        strokeWidth={1.5}
        fill="none"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

function ResetSchedule({
  columns,
  selected,
  onSelect,
  names,
  times,
  used,
}: {
  readonly columns: readonly Column[];
  readonly selected: Column;
  readonly onSelect: (id: string) => void;
  readonly names: NameMap;
  readonly times: Times;
  readonly used: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <div className="border-t py-3 text-xs">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        {columns.length > 1 ? (
          <div className="max-w-full overflow-x-auto">
            <ToggleGroup
              aria-label={gt`Schedule`}
              variant="default"
              size="compact"
              value={[selected.window.id]}
              onValueChange={([id]) => {
                if (id) onSelect(id);
              }}
            >
              {columns.map(({ window, label }) => (
                <Toggle key={window.id} value={window.id}>
                  {label}
                </Toggle>
              ))}
            </ToggleGroup>
          </div>
        ) : (
          <strong>{selected.label}</strong>
        )}
        <span className="text-muted-foreground">{gt`Assumes no further use`}</span>
      </div>
      <div className="mt-3 max-h-64 overflow-y-auto tabular-nums">
        <div className="hidden grid-cols-[1.15fr_1fr_1.6fr_1fr_auto] gap-3 pb-1 text-muted-foreground @2xl/ledger:grid">
          <span>{gt`Reset time`}</span>
          <span>{gt({ context: "fallback account name" })`Account`}</span>
          <span>{selected.label}</span>
          <span>{gt`Pool average`}</span>
          <span>{gt`Ready`}</span>
        </div>
        {selected.steps.map((step) => (
          <div
            key={step.at}
            className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 gap-y-1 border-t border-border/60 py-2 @2xl/ledger:grid-cols-[1.15fr_1fr_1.6fr_1fr_auto]"
          >
            <span className="flex flex-wrap items-center gap-x-2">
              <span>{times.reset(step.at)}</span>
              <span className="text-muted-foreground">
                {times.absolute ? formatDuration(step.at - times.now, m) : times.clock(step.at)}
              </span>
            </span>
            <div className="col-span-full row-start-2 grid min-w-0 gap-1 @2xl/ledger:col-span-2 @2xl/ledger:row-start-auto">
              {step.changes.map((change) => (
                <div key={change.account.key} className="grid min-w-0 grid-cols-[1fr_1.6fr] gap-3">
                  <span className="truncate font-medium">{names.get(change.account.key)}</span>
                  <span className="flex flex-wrap items-baseline gap-x-2">
                    {change.unlocked && <span>{gt`Unlocks`}</span>}
                    {change.refilled > 0 && (
                      <span>{usageLimitDisplayPercent(change.before, used)}% →</span>
                    )}
                    <span>{usageLimitDisplayPercent(change.after, used && !change.unlocked)}%</span>
                    {change.locked && <span className="text-warning-foreground">{gt`Locked`}</span>}
                    {selected.window.kind === "session" &&
                      change.account.limits.windows.map((w) =>
                        w.kind === "weekly" &&
                        !w.id.startsWith("seven_day_") &&
                        w.usedPercent >= 90 &&
                        w.usedPercent < 100 &&
                        (!w.resetsAt || Date.parse(w.resetsAt) > step.at) ? (
                          <span key={w.id} className="text-warning-foreground">
                            {ledgerWindowLabel(w, m)} ·{" "}
                            {gt`${{ remaining: remainingPercent(w) }}% left`}
                          </span>
                        ) : null,
                      )}
                  </span>
                </div>
              ))}
            </div>
            <span className="col-start-1 flex flex-wrap gap-1.5 text-muted-foreground @2xl/ledger:col-start-auto">
              <span className="@2xl/ledger:hidden">{gt`Pool average`}</span>
              {step.after == null ? (
                gt`Incomplete reading`
              ) : (
                <span className="text-foreground">
                  {used ? (
                    gt`${{ used: step.used! }}% used`
                  ) : (
                    <>
                      {step.before}% → {step.after}%
                    </>
                  )}
                </span>
              )}
            </span>
            <span className="col-start-2 row-start-1 text-end font-medium @2xl/ledger:col-start-auto @2xl/ledger:row-start-auto">
              <span className="@2xl/ledger:hidden">{gt`Ready`} </span>
              {step.ready}/{selected.total}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function AccountRow({
  row,
  name,
  columns,
  used,
  times,
  color,
  single,
  creditColumn,
}: {
  readonly row: LedgerRow;
  readonly name: string;
  readonly columns: readonly Column[];
  readonly creditColumn: boolean;
  readonly used: boolean;
  readonly times: Times;
  readonly color: string;
  readonly single: boolean;
}) {
  const { account, status, ready } = row;
  const [open, setOpen] = useState(single);
  const gt = useGT();
  const m = useMessages();
  const accent = normalizeProviderAccentColor(account.accentColor) ?? color;
  const credits = account.limits.resetCredits;
  const where = account.environments.map((env) => env.label).join(", ") || account.sourceLabel;
  const banked =
    credits?.availableCount && account.redeem
      ? resetCreditChoices(credits, account.redeem.input, times.now, true, m)
      : [];
  const cells = (expanded: boolean) =>
    columns.map(({ index, label, window }) => (
      <LimitValue
        key={window.id}
        cell={row.cells[index] ?? null}
        label={label}
        expanded={expanded}
        zeroCap={window.kind === "monthly" && Boolean(account.limits.zeroSpendCap)}
        times={times}
        color={accent}
        used={used}
      />
    ));
  return (
    <div className="flex flex-col border-t border-border/70">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className={cn(
          "relative -mx-2 grid min-w-0 cursor-pointer items-start gap-x-3 gap-y-2 rounded-md py-2.5 ps-2 pe-7 text-start hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring @3xl/ledger:gap-x-5",
          !open && "@2xl/ledger:grid-cols-(--ledger-columns)",
        )}
      >
        <span
          className={cn(
            "flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5",
            !open && "@2xl/ledger:flex-col @2xl/ledger:items-start",
          )}
        >
          <span
            className={cn(
              "max-w-full truncate text-sm font-medium",
              !ready && "text-muted-foreground",
            )}
          >
            {name}
          </span>
          <span
            className={cn(
              "inline-flex items-center gap-1.5 text-xs text-muted-foreground",
              status === "blocked" && "text-destructive",
              status === "stale" && "text-info-foreground",
            )}
          >
            {ready ? (
              <span className="size-1.5 shrink-0 rounded-full bg-success-foreground" />
            ) : status === "blocked" ? (
              <LockKeyholeIcon className="size-3" />
            ) : (
              <Clock3Icon className="size-3" />
            )}
            {ledgerStatus(row, m)}
          </span>
          {account.readings && !open && (
            <span className="text-xs text-muted-foreground">{gt`${{ count: account.readings.length }} machines`}</span>
          )}
          {!open && Boolean(credits?.availableCount) && (
            <span
              className={cn(
                "inline-flex items-center gap-1 text-xs text-muted-foreground",
                creditColumn && "@2xl/ledger:hidden",
              )}
            >
              <TicketIcon className="size-3.5" />
              {gt`Reset credits`} · {credits?.availableCount}
            </span>
          )}
        </span>
        {!open && cells(false)}
        {!open && creditColumn && (
          <span className="hidden gap-1 text-xs text-muted-foreground @2xl/ledger:grid">
            {banked.length ? (
              banked.map((choice) => (
                <span key={choice.key} className="flex items-start gap-1.5 text-pretty">
                  <TicketIcon className="mt-0.5 size-3.5 shrink-0" />
                  {choice.summary}
                </span>
              ))
            ) : (
              <span aria-hidden>–</span>
            )}
          </span>
        )}
        <ChevronDownIcon
          className={cn(
            "absolute end-2 top-3.5 size-3.5 text-muted-foreground",
            open && "rotate-180",
          )}
        />
      </button>
      {open && (
        <div className="pb-3 text-xs">
          <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
            {account.plan && <span>{account.plan}</span>}
            {where && !account.readings && <span className="max-w-full truncate">{where}</span>}
            {!account.readings && (
              <span>{gt`Checked ${{ time: times.clock(Date.parse(account.limits.checkedAt)) }}`}</span>
            )}
            {account.displayName &&
              account.displayName !== name &&
              !account.displayName.includes("@") && (
                <span className="max-w-full select-text truncate">{account.displayName}</span>
              )}
          </div>
          <div className="grid gap-x-5 gap-y-4 @2xl/ledger:grid-cols-[repeat(auto-fit,minmax(12rem,1fr))]">
            {cells(true)}
          </div>
          <MachineReadings account={account} times={times} used={used} />
          {account.redeem && credits ? (
            <div className="mt-3 empty:hidden">
              <ResetCredits
                key={account.redeem.environmentId}
                environmentId={account.redeem.environmentId}
                input={account.redeem.input}
                credits={credits}
                now={times.now}
              />
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

const PAGE_SIZE = 12;

function firstReset(row: LedgerRow) {
  return Math.min(
    ...row.cells.flatMap((cell) => (cell && !cell.stale && cell.at !== null ? [cell.at] : [])),
  );
}

export function UsageLimitLedger({
  pool,
  now,
  display,
  links,
}: {
  readonly pool: LimitPool;
  readonly now: number;
  readonly display: LimitDisplay;
  readonly links: ReactNode;
}) {
  const [schedule, setSchedule] = useState(false);
  const [totalsOpen, setTotalsOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState("ready");
  const [lowOnly, setLowOnly] = useState(false);
  const [all, setAll] = useState(false);
  const gt = useGT();
  const m = useMessages();
  const times = useLedgerTimes(now, display.clock);
  const used = useClientSettings((s) => s.usageLimitsShowUsed);
  const { rows, fields, next, scheduled, names, summary } = ledgerDisplay(
    pool,
    now,
    display.emails,
    m,
  );
  const label =
    pool.driver === "claudeAgent"
      ? "Claude Code"
      : (providerClients.get(pool.driver)?.label ?? String(pool.driver));
  const color =
    pool.driver === "codex"
      ? "light-dark(#3976bf,#8bbafa)"
      : pool.driver === "claudeAgent"
        ? "light-dark(#c45a37,#fa9079)"
        : barColor(pool.driver);
  const single = rows.length === 1;
  const creditColumn =
    fields.length <= 3 && rows.some((row) => row.account.limits.resetCredits?.availableCount);
  const selected =
    (schedule ? scheduled.find((column) => column.window.id === selectedId) : undefined) ?? next;
  const coming = selected?.steps[0];
  const first = coming?.changes[0];
  const large = rows.length > 8;
  const filtered = filterLedgerRows(rows, large ? query : "", large && lowOnly);
  const shown = filtered.sort((a, b) => {
    if (large && sort === "reset") return firstReset(a) - firstReset(b);
    if (large && sort === "name")
      return names.get(a.account.key)!.localeCompare(names.get(b.account.key)!);
    if (large && sort === "low") return a.headroom - b.headroom;
    if (large && sort === "pace")
      return (
        Number(b.cells.some((cell) => cell?.overPace)) -
        Number(a.cells.some((cell) => cell?.overPace))
      );
    return 0;
  });
  const sortOptions = new Map([
    ["ready", gt`Ready first`],
    ["low", gt`Lowest left`],
    ["reset", gt`Next reset`],
    ["pace", gt`Over pace`],
    ["name", gt`Name`],
  ]);
  return (
    <section
      className={cn("min-w-0", fields.length <= 4 && "@container/ledger")}
      style={
        {
          "--ledger-columns": `minmax(8rem,0.8fr) repeat(${fields.length + Number(creditColumn)},minmax(0,1fr))`,
        } as CSSProperties
      }
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 pb-2 @2xl/ledger:gap-x-3">
        <h2 className="flex min-w-0 items-center gap-2 text-base font-semibold">
          <ProviderInstanceIcon
            driverKind={pool.driver}
            displayName={label}
            indicatorBackground="var(--background)"
            className="size-5"
            iconClassName="size-5"
          />
          {label}
        </h2>
        {links}
        {!single && <span className="text-xs text-muted-foreground">{summary}</span>}
        {selected && coming && first && (
          <>
            <div className="order-last flex min-w-0 basis-full items-center gap-2 text-xs tabular-nums @2xl/ledger:order-none @2xl/ledger:ms-auto @2xl/ledger:basis-auto">
              {!schedule && !used && !single && <ResetTrend column={selected} color={color} />}
              <div className="min-w-0">
                <div className="line-clamp-2 [overflow-wrap:anywhere]">
                  {gt`Next`} ·{" "}
                  {!single && (
                    <>
                      {names.get(first.account.key)}
                      {coming.changes.length > 1 ? ` +${coming.changes.length - 1}` : ""} ·{" "}
                    </>
                  )}
                  {selected.label} ·{" "}
                  {first.unlocked
                    ? gt`Unlocks ${{ time: times.reset(coming.at) }}`
                    : times.reset(coming.at)}
                </div>
                {!schedule &&
                  !single &&
                  !used &&
                  coming.after !== null &&
                  selected.current === rows.length && (
                    <span className="text-muted-foreground">{gt`${{ before: coming.before! }}% → ${{ after: coming.after }}% if idle`}</span>
                  )}
              </div>
            </div>
            <div className="ms-auto @2xl/ledger:ms-0">
              <Button
                variant="ghost-muted"
                size="xs"
                aria-label={gt`${{ provider: label }} · Schedule`}
                aria-expanded={schedule}
                onClick={() => setSchedule(!schedule)}
              >
                <Clock3Icon />
                <span className="hidden @min-[22rem]/ledger:inline">{gt`Schedule`}</span>
                <ChevronDownIcon className={cn(schedule && "rotate-180")} />
              </Button>
            </div>
          </>
        )}
      </div>
      {selected && schedule && (
        <ResetSchedule
          selected={selected}
          onSelect={setSelectedId}
          columns={scheduled}
          names={names}
          times={times}
          used={used}
        />
      )}
      {large && (
        <div className="flex flex-wrap items-center gap-2 py-2">
          <div className="min-w-32 max-w-xs flex-1">
            <Input
              type="search"
              size="compact"
              aria-label={gt`Find account`}
              placeholder={gt`Find account`}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          <Select
            value={sort}
            onValueChange={(next) => {
              if (next) setSort(next);
            }}
          >
            <SelectTrigger
              size="compact"
              variant="ghost"
              aria-label={gt`Sort accounts`}
              className="w-auto"
            >
              <SelectValue>{sortOptions.get(sort)}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {[...sortOptions].map(([id, label]) => (
                <SelectItem key={id} value={id}>
                  {label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Button
            variant={lowOnly ? "secondary" : "ghost-muted"}
            size="xs"
            aria-pressed={lowOnly}
            onClick={() => setLowOnly(!lowOnly)}
          >
            <AlertTriangleIcon />
            {gt`Low`} ≤10%
          </Button>
          <span className="ms-auto text-xs text-muted-foreground">
            {Math.min(all ? shown.length : PAGE_SIZE, shown.length)} / {shown.length}
          </span>
        </div>
      )}
      {!single && (
        <button
          type="button"
          aria-expanded={totalsOpen}
          onClick={() => setTotalsOpen(!totalsOpen)}
          className="flex w-full cursor-pointer flex-wrap items-center gap-x-1.5 gap-y-1 border-t border-border/60 py-2.5 text-xs text-muted-foreground @2xl/ledger:hidden"
        >
          <ChevronRightIcon className={cn("size-3.5", totalsOpen && "rotate-90")} />
          {gt`Pool average`}
          {!totalsOpen && (
            <span className="ms-auto flex max-w-full flex-wrap gap-x-2 gap-y-1 text-2xs tabular-nums text-foreground">
              {fields.map((column) => (
                <span key={column.window.id}>
                  {column.label} {ledgerTotal(column, rows.length, used, m).compact}
                </span>
              ))}
            </span>
          )}
        </button>
      )}
      {!single && (
        <div
          className={cn(
            "grid-cols-2 items-baseline gap-x-3 gap-y-2 pb-3 text-xs text-muted-foreground @2xl/ledger:grid @2xl/ledger:grid-cols-(--ledger-columns) @2xl/ledger:pt-2 @2xl/ledger:pe-5 @3xl/ledger:gap-x-5",
            totalsOpen ? "grid" : "hidden",
          )}
        >
          <span className="hidden font-medium @2xl/ledger:block">
            {gt`Pool average`}
            {rows[0]?.account.plan &&
              rows.every((row) => row.account.plan === rows[0]?.account.plan) && (
                <span className="mt-0.5 block font-normal">{rows[0].account.plan}</span>
              )}
          </span>
          {fields.map((column) => {
            const total = ledgerTotal(column, rows.length, used, m);
            return (
              <span
                key={column.window.id}
                className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 tabular-nums"
              >
                <span className="font-medium">{column.label}</span>
                <strong className="text-sm font-medium text-foreground">{total.label}</strong>
                {total.detail && <span className="basis-full text-pretty">{total.detail}</span>}
              </span>
            );
          })}
          {creditColumn && (
            <span className="hidden font-medium @2xl/ledger:block">{gt`Reset credits`}</span>
          )}
        </div>
      )}
      {shown.slice(0, all ? undefined : PAGE_SIZE).map((row) => (
        <AccountRow
          key={`${row.account.key}:${single}`}
          row={row}
          name={names.get(row.account.key)!}
          columns={fields}
          times={times}
          creditColumn={creditColumn}
          used={used}
          color={color}
          single={single}
        />
      ))}
      {!shown.length && (
        <div className="py-4 text-sm text-muted-foreground">{gt`No matching accounts`}</div>
      )}
      {shown.length > PAGE_SIZE && (
        <div className="border-t border-border/60 py-2 text-center">
          <Button variant="ghost" size="sm" onClick={() => setAll(!all)}>
            {all ? gt`Show less` : gt`Show all ${{ count: shown.length }} accounts`}
          </Button>
        </div>
      )}
      {fields.map(({ description, window }) =>
        description ? (
          <p key={window.id} className="pb-2 text-xs text-muted-foreground">
            {description}
          </p>
        ) : null,
      )}
    </section>
  );
}
