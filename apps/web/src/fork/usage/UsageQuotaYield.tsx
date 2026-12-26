import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UsageQuotaPeriod, UsageQuotaWindowEfficiency } from "@t3tools/contracts/usage";
import { formatDeltaPercent, formatTokens } from "@t3tools/shared/usageFormat";
import { formatQuotaTokenEfficiencyUnavailableReason } from "@t3tools/shared/usageLimitsCopy";
import { compareQuotaTokenEfficiency } from "@t3tools/shared/usageQuotaEfficiency";
import { useGT, useLocale, useMessages } from "gt-react";
import {
  CalendarDaysIcon,
  CalendarIcon,
  Clock5Icon,
  Clock12Icon,
  InfoIcon,
  MinusIcon,
  TrendingDownIcon,
  TrendingUpIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import type { EnvironmentQuotaHistoryStatus } from "~/state/usage";
import { Button } from "~/components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { resolveWindowPoolBucket } from "./UsageQuotaEfficiencyDisplay";

export interface QuotaScopeTarget extends Pick<
  UsageQuotaWindowEfficiency,
  "driver" | "windowId" | "windowKind" | "windowLabel" | "scopeTargetKey"
> {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly accountKey: string;
  readonly accountLabel: string;
}

interface YieldSeries {
  readonly target: QuotaScopeTarget;
  readonly poolLabel: string | null;
  readonly rows: readonly UsageQuotaPeriod[];
  readonly observedAt: string;
}

export function QuotaYieldPanels({
  targets,
  quotaHistoryByEnvironment,
}: {
  readonly targets: readonly QuotaScopeTarget[];
  readonly quotaHistoryByEnvironment: ReadonlyMap<EnvironmentId, EnvironmentQuotaHistoryStatus>;
}) {
  const gt = useGT();
  const groups = new Map<string, YieldSeries>();
  for (const target of targets) {
    const status = quotaHistoryByEnvironment.get(target.environmentId);
    const history = status?.history;
    if (!status?.canReadDiagnostics || !history?.comparisonUsage) continue;
    const scope = history.scopes.find(
      (item) => item.scopeTargetKey === target.scopeTargetKey && item.driver === target.driver,
    );
    if (!scope) continue;
    const pool = resolveWindowPoolBucket(target, gt);
    const key = `${target.accountKey}\0${pool.key}`;
    const existing = groups.get(key);
    const observedAt = scope.lastObservedAt ?? history.generatedAt;
    // Pick one whole stream, never fill a weekly gap from a burst meter or a second login.
    if (existing) {
      const weekly = target.windowKind === "weekly";
      const hadWeekly = existing.target.windowKind === "weekly";
      if (hadWeekly !== weekly ? hadWeekly : existing.observedAt >= observedAt) continue;
    }
    const rows = history.comparisonUsage.filter(
      (row) =>
        row.scopeTargetKey === target.scopeTargetKey &&
        row.driver === target.driver &&
        row.windowId === target.windowId &&
        row.accountScopeKey === scope.epochId,
    );
    if (rows.length > 0) groups.set(key, { target, rows, observedAt, poolLabel: pool.label });
  }

  const showAccount = targets.some((target) => target.accountKey !== targets[0]?.accountKey);
  return [...groups].map(([key, series]) => (
    <QuotaYield key={key} series={series} showAccount={showAccount} />
  ));
}

function estimate(row: UsageQuotaPeriod | undefined) {
  return row?.tokenEfficiency?.kind === "estimate" ? row.tokenEfficiency : undefined;
}

function QuotaYield({
  series,
  showAccount,
}: {
  readonly series: YieldSeries;
  readonly showAccount: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const [period, setPeriod] = useState<UsageQuotaPeriod["period"]>("daily");
  const { target, observedAt } = series;
  const rows = series.rows.filter((row) => row.period === period);
  const current = rows.at(-1);
  const previous = rows.at(-2)?.endedAt === current?.startedAt ? rows.at(-2) : undefined;
  const comparison = compareQuotaTokenEfficiency(estimate(current), estimate(previous));
  const change = comparison.kind === "comparison" ? comparison.percentChange : null;
  const Trend =
    change === null || change === 0 ? MinusIcon : change > 0 ? TrendingUpIcon : TrendingDownIcon;
  const max = Math.max(...rows.map((row) => estimate(row)?.tokensPerPercent ?? 0));
  const date = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  const percentFormat = new Intl.NumberFormat(locale, { maximumSignificantDigits: 4 });
  const options = [
    ["5h", gt`5h`, Clock5Icon],
    ["12h", gt`12h`, Clock12Icon],
    ["daily", gt`Daily`, CalendarIcon],
    ["weekly", gt`Weekly`, CalendarDaysIcon],
  ] as const;

  return (
    <div
      data-slot="quota-yield"
      data-period={period}
      className="@container/yield min-w-0 space-y-2 rounded-lg border border-border/60 bg-muted/25 px-4 py-3 text-xs tabular-nums"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
          <span className="text-sm font-medium">{gt`Token efficiency`}</span>
          <Popover>
            <PopoverTrigger
              openOnHover
              render={<Button size="icon-micro" variant="ghost-muted" />}
              aria-label={gt`About token efficiency`}
            >
              <InfoIcon aria-hidden />
            </PopoverTrigger>
            <PopoverPopup side="top" padding="compact" tooltipStyle>
              <p className="max-w-xs text-xs">
                {gt`T3 tokens per 1% of the selected meter. Changes can reflect the mix of models or activity outside T3.`}
              </p>
              <dl className="mt-2 grid max-w-xs grid-cols-[1fr_auto] gap-x-3 gap-y-1 text-xs tabular-nums">
                {rows.map((row) => {
                  const value = estimate(row);
                  return (
                    <div key={row.startedAt} className="contents">
                      <dt className="text-muted-foreground">
                        {date.formatRange(new Date(row.startedAt), new Date(row.endedAt))}
                        {row.partial ? ` · ${gt`Partial`}` : null}
                      </dt>
                      <dd className="text-end font-medium">
                        {value ? formatTokens(value.tokensPerPercent, locale) : gt`No data`}
                      </dd>
                    </div>
                  );
                })}
              </dl>
            </PopoverPopup>
          </Popover>
          <span className="break-words text-muted-foreground">
            {[
              showAccount ? target.accountLabel : null,
              showAccount ? target.environmentLabel : null,
              series.poolLabel,
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </div>
        <div
          role="group"
          aria-label={gt`Comparison interval`}
          className="flex flex-wrap gap-0.5 rounded-lg bg-muted p-0.5"
        >
          {options.map(([id, label, Icon]) => (
            <Button
              key={id}
              size="compact"
              variant={period === id ? "outline" : "ghost-muted"}
              aria-pressed={period === id}
              onClick={() => setPeriod(id)}
            >
              <Icon aria-hidden />
              {label}
            </Button>
          ))}
        </div>
      </div>

      <div
        aria-live="polite"
        className="grid grid-cols-2 items-center gap-x-4 gap-y-2 @xl/yield:grid-cols-[auto_1fr_1fr_auto]"
      >
        <div className="min-w-0">
          <div className="text-muted-foreground">{gt`Tokens per 1%`}</div>
          {change === null ? (
            <span className="text-muted-foreground">{gt`No comparison`}</span>
          ) : (
            <span
              data-slot="quota-yield-delta"
              dir="ltr"
              className={cn(
                "inline-flex items-center gap-1 text-xl font-semibold",
                change < 0 && "text-destructive-foreground",
                change > 0 && "text-success-foreground",
              )}
            >
              <Trend className="size-4" aria-hidden />
              {formatDeltaPercent(change, {
                locale,
                maximumFractionDigits: Math.abs(change) < 0.1 ? 3 : 1,
              })}
            </span>
          )}
        </div>
        {(
          [
            ["current", gt`Current`, current],
            ["previous", gt`Previous`, previous],
          ] as const
        ).map(([id, label, row]) => {
          const value = estimate(row);
          const percent = row?.usedPercent == null ? null : percentFormat.format(row.usedPercent);
          const reason =
            row?.tokenEfficiency?.kind === "unavailable"
              ? formatQuotaTokenEfficiencyUnavailableReason(row.tokenEfficiency.reason, m)
              : gt`No data`;
          return (
            <div key={id} data-slot={`quota-yield-${id}`} className="min-w-0 break-words">
              <div className="flex flex-wrap gap-x-1 text-muted-foreground">
                {label}
                {row?.partial ? (
                  <span className="text-warning-foreground">· {gt`Partial`}</span>
                ) : null}
              </div>
              {value ? (
                <div
                  className={cn(
                    "text-lg font-semibold",
                    id === "previous" && "text-muted-foreground",
                  )}
                >
                  {formatTokens(value.tokensPerPercent, locale)}
                </div>
              ) : (
                <div className="my-1 font-medium">{reason}</div>
              )}
              <div className="text-muted-foreground">
                {value
                  ? gt`${{ tokens: formatTokens(value.tokens, locale) }} tokens · ${{ percent: percentFormat.format(value.percentUsed) }}% used`
                  : percent !== null
                    ? gt`${{ percent }}% used`
                    : null}
              </div>
            </div>
          );
        })}
        <div className="col-start-2 row-start-1 min-w-0 @xl/yield:col-start-auto @xl/yield:row-start-auto">
          <div
            data-slot="quota-yield-chart"
            aria-hidden
            className="flex h-9 items-end justify-end gap-1"
          >
            {rows.map((row, i) => {
              const value = estimate(row);
              return (
                <span
                  key={row.startedAt}
                  data-gap={!value || undefined}
                  className={cn(
                    "w-2.5 max-w-[12%] rounded-sm",
                    !value
                      ? "border-b border-dashed border-muted-foreground"
                      : i === rows.length - 1
                        ? "bg-primary"
                        : i === rows.length - 2
                          ? "bg-foreground/60"
                          : "bg-muted-foreground/45",
                  )}
                  style={{ height: value ? `${(value.tokensPerPercent / max) * 100}%` : undefined }}
                />
              );
            })}
          </div>
          <div className="mt-1 text-end text-muted-foreground">{gt`As of ${{ time: date.format(new Date(observedAt)) }}`}</div>
        </div>
      </div>
    </div>
  );
}
