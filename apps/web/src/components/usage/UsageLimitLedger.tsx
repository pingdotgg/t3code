import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import { type LimitPool, sharedUsage, usageLimitDisplayPercent } from "@t3tools/shared/usageLimits";
import type { LedgerCell, LedgerRow } from "@t3tools/shared/usageLimitLedger";
import {
  formatResetsIn,
  ledgerBalance,
  ledgerCellTimes,
  ledgerCountdown,
  ledgerSourceLabel,
  ledgerStatus,
  ledgerTable,
  usageShareSummary,
} from "@t3tools/shared/usageLimitsCopy";
import { useGT, useMessages } from "gt-react";
import { AlertTriangleIcon, LockKeyholeIcon, TrendingUpIcon } from "lucide-react";
import type { CSSProperties } from "react";
import type { ServerProviderUsageWindow } from "@t3tools/contracts";

import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ResetCredits, barColor } from "./UsageLimits";

function LimitValue({
  cell,
  label,
  used,
  now,
  color,
  zeroCap,
  windows,
}: {
  readonly cell: LedgerCell | null;
  readonly label: string;
  readonly used: boolean;
  readonly now: number;
  readonly color: string;
  readonly zeroCap: boolean;
  readonly windows: ReadonlyArray<ServerProviderUsageWindow>;
}) {
  const gt = useGT();
  const m = useMessages();
  const heading = (
    <span className="text-muted-foreground [overflow-wrap:anywhere] @2xl/ledger:hidden">
      {label}
    </span>
  );
  if (!cell) {
    return (
      <div
        role="cell"
        className="flex min-h-5 flex-wrap items-center gap-x-2 text-xs text-muted-foreground"
      >
        {heading}
        {zeroCap ? gt`$0 cap` : gt`Not reported`}
      </div>
    );
  }
  const { window, remaining, low, overPace, stale, locked, timeLeft } = cell;
  const value = usageLimitDisplayPercent(remaining, used);
  const tick = overPace && timeLeft != null ? usageLimitDisplayPercent(timeLeft, used) : null;
  const muted = stale || locked;
  const warning = muted ? null : low ? gt`Low` : overPace ? gt`Over pace` : null;
  const fill = muted ? "var(--muted-foreground)" : warning ? "var(--warning-foreground)" : color;
  const shared = muted ? null : sharedUsage(window, windows);
  // The shared part is the end of what is used, or sits right after what is left.
  const solid = used ? value - (shared?.percent ?? 0) : value;
  const sharedNote = shared
    ? gt`${{ labels: shared.labels.join(", ") }} used ${{ percent: shared.percent }}% of this, shown lighter.`
    : null;
  const shareSummary = usageShareSummary(window.share, windows, m);
  const [timing, refill] = muted
    ? ledgerCellTimes(cell, (at) => ledgerCountdown(at, now, m), m)
    : [
        formatResetsIn(window, now, m) ??
          (window.usedPercent === 0 || window.id === "monthly_spend"
            ? null
            : gt`Reset time unknown`),
      ];
  return (
    <div role="cell" className="@container/value grid min-w-0 gap-1.5 text-xs tabular-nums">
      <div className="flex flex-wrap items-baseline gap-x-1 gap-y-0.5 @min-[14rem]/value:gap-x-2">
        {heading}
        <span
          className={cn(
            "inline-flex items-center gap-1 text-sm font-medium",
            remaining === 0 && "text-destructive",
            low && "text-warning-foreground",
            muted && "text-muted-foreground",
          )}
        >
          {locked && <LockKeyholeIcon className="size-3" />}
          {ledgerBalance(cell, used, m)}
        </span>
        {warning && (
          <SharedTooltipTrigger
            render={<span className="inline-flex items-center gap-1 text-warning-foreground" />}
            label={warning}
          >
            {low ? <AlertTriangleIcon className="size-3" /> : <TrendingUpIcon className="size-3" />}
            <span className="sr-only @min-[16rem]/value:not-sr-only">{warning}</span>
          </SharedTooltipTrigger>
        )}
        {!locked && timing && (
          <span className="ms-auto text-end text-muted-foreground">{timing}</span>
        )}
      </div>
      <SharedTooltipTrigger
        render={
          <div
            className="relative h-1 rounded-sm bg-foreground/15"
            {...(sharedNote
              ? { role: "img", "aria-label": sharedNote, tabIndex: 0 }
              : { "aria-hidden": true })}
          />
        }
        label={sharedNote}
        disabled={!sharedNote}
      >
        <div
          className={cn(
            "absolute inset-y-0 start-0",
            shared ? "rounded-s-sm" : "rounded-sm",
            // A window drawing from a shared limit takes the tint of its part of that limit.
            window.share && !muted && "opacity-40",
          )}
          style={{ width: `${locked && !used ? 0 : solid}%`, backgroundColor: fill }}
        />
        {shared && (
          <div
            className={cn(
              "absolute inset-y-0 opacity-40",
              solid > 0 ? "rounded-e-sm" : "rounded-sm",
            )}
            style={{
              insetInlineStart: `${solid}%`,
              width: `${shared.percent}%`,
              backgroundColor: fill,
            }}
          />
        )}
        {locked && (
          <div
            className="absolute inset-y-0"
            style={{
              insetInlineStart: `${used ? value : 0}%`,
              width: `${remaining}%`,
              backgroundImage: `repeating-linear-gradient(135deg, transparent 0 3px, ${fill} 3px 4px)`,
            }}
          />
        )}
        {tick !== null && (
          <span
            className="absolute -inset-y-0.5 w-px bg-foreground ring-1 ring-background"
            style={{ insetInlineStart: `clamp(1px,${tick}%,calc(100% - 1px))` }}
          />
        )}
      </SharedTooltipTrigger>
      {shareSummary && <span className="text-muted-foreground">{shareSummary}</span>}
      {locked && (
        <div className="flex flex-wrap gap-x-3 text-muted-foreground">
          <span>{timing}</span>
          {refill && <span>{refill}</span>}
        </div>
      )}
      {cell.late && <span className="text-muted-foreground">{gt`Reset later than usual`}</span>}
    </div>
  );
}

function AccountName({
  row,
  name,
  showPlan,
  showMachine,
}: {
  readonly row: LedgerRow;
  readonly name: string;
  readonly showPlan: boolean;
  readonly showMachine: boolean;
}) {
  const m = useMessages();
  const gt = useGT();
  const { account, status } = row;
  const readings = account.readings;
  return (
    <div
      role="rowheader"
      className="grid min-w-0 gap-1 text-xs text-muted-foreground [overflow-wrap:anywhere]"
    >
      <span className="text-sm font-medium text-foreground">{name}</span>
      {status !== "ready" && (
        <span
          className={cn(
            status === "blocked" && "text-destructive",
            status === "stale" && "text-info-foreground",
          )}
        >
          {ledgerStatus(row, m)}
        </span>
      )}
      {showPlan && account.plan && <span>{account.plan}</span>}
      {readings ? (
        <span>
          {gt`${{ count: readings.length }} machines`} ·{" "}
          {gt`Latest from ${{ machine: ledgerSourceLabel(readings[0]!.label) }}`}
        </span>
      ) : showMachine ? (
        <span>
          {ledgerSourceLabel(account.environments[0]?.label ?? account.sourceLabel ?? "")}
        </span>
      ) : null}
    </div>
  );
}

export function UsageLimitLedger({
  pool,
  now,
  showMachine,
}: {
  readonly pool: LimitPool;
  readonly now: number;
  readonly showMachine: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const used = useClientSettings((s) => s.usageLimitsShowUsed);
  const { rows, fields, names } = ledgerTable(pool, now, m);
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
  const showPlan = rows.some(({ account }) => account.plan !== rows[0]?.account.plan);
  const credits = rows.some(({ account }) => account.limits.resetCredits?.availableCount);
  const count = fields.length + Number(credits);
  return (
    <section className={cn("min-w-0", count <= 4 && "@container/ledger")}>
      <div
        role="table"
        aria-label={label}
        className="grid grid-cols-1 gap-x-4 @2xl/ledger:grid-cols-(--ledger-columns) @4xl/ledger:gap-x-8"
        style={
          {
            "--ledger-columns": `minmax(8rem, 19%) repeat(${count}, minmax(0, 1fr))`,
          } as CSSProperties
        }
      >
        <div
          role="row"
          className="sticky top-0 z-10 col-span-full -mt-2.5 grid grid-cols-subgrid items-center border-b border-border/70 bg-background py-2.5 text-xs font-medium text-muted-foreground"
        >
          <div role="columnheader">
            <h2 className="flex items-center gap-2 text-base font-semibold text-foreground">
              <ProviderInstanceIcon
                driverKind={pool.driver}
                displayName={label}
                indicatorBackground="var(--background)"
                className="size-5 shrink-0"
                iconClassName="size-5"
              />
              {label}
            </h2>
          </div>
          {fields.map(({ window, label }) => (
            <div
              key={`${window.kind}:${window.id}`}
              role="columnheader"
              className="hidden [overflow-wrap:anywhere] @2xl/ledger:block"
            >
              {label}
            </div>
          ))}
          {credits && (
            <div role="columnheader" className="hidden @2xl/ledger:block">{gt`Reset credits`}</div>
          )}
        </div>
        {rows.map((row) => {
          const { account } = row;
          const name = names.get(account.key)!;
          const banked = account.limits.resetCredits;
          return (
            <div
              key={account.key}
              role="row"
              className="col-span-full grid grid-cols-subgrid items-start gap-y-3 border-b border-border/70 py-3 last:border-b-0"
            >
              <AccountName row={row} name={name} showPlan={showPlan} showMachine={showMachine} />
              {fields.map(({ window, label, index }) => (
                <LimitValue
                  key={`${window.kind}:${window.id}`}
                  cell={row.cells[index] ?? null}
                  label={label}
                  used={used}
                  now={now}
                  color={normalizeProviderAccentColor(account.accentColor) ?? color}
                  zeroCap={window.kind === "monthly" && Boolean(account.limits.zeroSpendCap)}
                  windows={account.limits.windows}
                />
              ))}
              {credits && (
                <div role="cell" className="min-w-0 text-xs text-muted-foreground empty:hidden">
                  {banked?.availableCount && account.redeem ? (
                    <>
                      <span className="@2xl/ledger:hidden">{gt`Reset credits`}</span>
                      <ResetCredits
                        key={JSON.stringify(account.redeem)}
                        ledgerLabel={`${name} · ${ledgerSourceLabel(account.redeem.label)}`}
                        environmentId={account.redeem.environmentId}
                        input={account.redeem.input}
                        credits={banked}
                        now={now}
                      />
                    </>
                  ) : banked?.availableCount ? (
                    <span>
                      {gt`Reset credits`} · {banked.availableCount}
                    </span>
                  ) : null}
                </div>
              )}
            </div>
          );
        })}
      </div>
      {fields.map(({ description, window }) =>
        description ? (
          <p key={`${window.kind}:${window.id}`} className="pb-2 text-xs text-muted-foreground">
            {description}
          </p>
        ) : null,
      )}
    </section>
  );
}
