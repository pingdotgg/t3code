import { AuthDiagnosticsReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import type { ThreadSpend } from "@t3tools/contracts/usage";
import {
  computeSubscriptionWindowCost,
  resolveSubscriptionMonthlyPriceUsd,
} from "@t3tools/shared/usageQuotaEfficiency";
import { useGT, useMessages } from "gt-react";
import { CoinsIcon, InfoIcon, RefreshCwIcon } from "lucide-react";
import { useId, useState } from "react";
import { useClientSettings } from "../../hooks/useSettings";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { Button } from "../ui/button";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { useRefreshCodexCli } from "./ThreadDetailsUsage";

const periods = ["total", "today", "threeDays", "sevenDays"] as const;
const rupiah = new Intl.NumberFormat("id-ID", {
  style: "currency",
  currency: "IDR",
  maximumFractionDigits: 0,
});

function spendDisplay(
  { shares, partial }: ThreadSpend["total"],
  overrides: Readonly<Record<string, number>>,
  usdToIdrRate: number,
) {
  let amount = 0;
  let monthlyBudget = 0;
  let priced = 0;
  for (const share of shares) {
    const monthlyUsd =
      resolveSubscriptionMonthlyPriceUsd({ provider: share.provider, overrides })?.monthlyUsd ??
      share.monthlyUsd;
    if (monthlyUsd === null) continue;
    const budget = computeSubscriptionWindowCost({
      monthlyUsd,
      windowKind: share.window,
      percentUsed: 100,
      scale: "per_100_percent",
      usdToIdrRate,
    });
    if (!budget) continue;
    amount += (budget.costIdrAtScale * share.percent) / 100;
    monthlyBudget += monthlyUsd * usdToIdrRate;
    priced++;
  }
  // Different accounts don't share a quota. Compare their combined cost to one month of their plans.
  const single = shares.length === 1 ? shares[0] : undefined;
  return {
    amount: priced ? amount : null,
    percent: single?.percent ?? (monthlyBudget ? (amount / monthlyBudget) * 100 : null),
    window: single?.window ?? "monthly",
    partial: partial || priced < shares.length,
  };
}

export function ThreadSpendSection({
  environmentId,
  threadId,
  refreshCli,
  cliSource,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  refreshCli: boolean;
  cliSource: UsageLimitSourceSnapshot | undefined;
}) {
  const allowed = useEnvironmentScope(environmentId, AuthDiagnosticsReadScope);
  useRefreshCodexCli(environmentId, cliSource, allowed && refreshCli);
  const gt = useGT();
  const locale = useFormattingLocale();
  const headingId = useId();
  const [period, setPeriod] = useState<keyof ThreadSpend>("total");
  const rate = useClientSettings((s) => s.usageUsdToIdrRate);
  const overrides = useClientSettings((s) => s.usageSubscriptionPricesUsd);
  const query = useEnvironmentQuery(
    allowed
      ? serverEnvironment.threadSpend({
          environmentId,
          input: { threadId, timeZone: new Intl.DateTimeFormat().resolvedOptions().timeZone },
        })
      : null,
    useMessages(),
  );
  if (!allowed) return null;
  const labels = {
    total: gt`Total`,
    today: gt`Today`,
    threeDays: gt`3 days`,
    sevenDays: gt`7 days`,
  };
  const data = query.data?.[period];
  const spend = data?.shares.length ? spendDisplay(data, overrides, rate) : null;
  const percent =
    spend?.percent != null
      ? (spend.percent < 0.01 ? "< " : "") +
        new Intl.NumberFormat(locale, {
          style: "percent",
          maximumFractionDigits: 2,
        }).format(Math.max(0.01, spend.percent) / 100)
      : null;
  const help = gt`Estimated share of your subscription, including linked delegates. Based on recorded quota changes, not an extra charge. Partial means some usage or prices are missing.`;
  return (
    <ThreadDetailsSection
      headingId={headingId}
      title={gt`Thread spend`}
      actions={
        <Tooltip>
          <TooltipTrigger aria-label={help} render={<Button variant="ghost" size="icon-xs" />}>
            <InfoIcon aria-hidden />
          </TooltipTrigger>
          <TooltipPopup side="left">{help}</TooltipPopup>
        </Tooltip>
      }
    >
      <div className="space-y-2 px-2.5 text-xs">
        <ToggleGroup
          size="compact"
          aria-label={gt`Spend period`}
          value={[period]}
          onValueChange={(values) => {
            const next = periods.find((p) => p === values[0]);
            if (next) setPeriod(next);
          }}
          className="w-full flex-wrap"
        >
          {periods.map((p) => (
            <ToggleGroupItem key={p} value={p} className="grow">
              {labels[p]}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <div
          aria-live="polite"
          className="flex flex-wrap items-center justify-between gap-1 text-muted-foreground tabular-nums"
        >
          {query.error ? (
            <Button variant="ghost" size="xs" onClick={query.refresh}>
              <RefreshCwIcon aria-hidden />
              {gt`Retry`}
            </Button>
          ) : !query.data ? (
            gt`Loading…`
          ) : !spend ? (
            gt`No recorded quota changes`
          ) : (
            <>
              <span className="flex items-center gap-1.5 font-medium text-foreground">
                <CoinsIcon className="size-3.5 text-muted-foreground" aria-hidden />
                {spend.amount === null
                  ? gt`Price unavailable`
                  : spend.amount < 1
                    ? "< " + rupiah.format(1)
                    : "≈ " + rupiah.format(spend.amount)}
              </span>
              {percent && (
                <span>
                  {percent} {spend.window === "weekly" ? gt`weekly` : gt`monthly`}
                </span>
              )}
              {spend.partial && <span className="text-2xs">{gt`Partial`}</span>}
            </>
          )}
        </div>
      </div>
    </ThreadDetailsSection>
  );
}
