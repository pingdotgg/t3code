import { T, useGT, useLocale, Var, plural, part } from "gt-react";
import { formatPercent, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { isModelCostUnknown, type ModelTotals } from "@t3tools/shared/usageMerge";

import {
  mergeAnsweredUsage,
  type EnvironmentUsageStatus,
} from "@t3tools/client-runtime/state/usage-selection";
import { cn } from "../../lib/utils";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { UsageProviderChart, type UsageChartMetric } from "./UsageProviderChart";
import { UsageShareBar } from "./UsageShareBar";
import {
  cacheHitRate,
  costPerMillionTokens,
  costTypeSegments,
  speedCostSegments,
  tokenTypeSegments,
} from "./usageBreakdown";
import { PROVIDER_PRESENTATION } from "./usageProviders";

export interface UsageChartWindow {
  readonly days: readonly string[];
  readonly hours: readonly string[];
  readonly resolution: "day" | "hour";
  readonly timeZone: string;
  readonly referenceTime: string | undefined;
  readonly hour12: boolean;
}

export function UsageModelDialog({
  model,
  environments,
  metric,
  chartWindow,
  onSetPrice,
  onClose,
}: {
  readonly model: ModelTotals;
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly metric: UsageChartMetric;
  readonly chartWindow: UsageChartWindow;
  readonly onSetPrice: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const usage = mergeAnsweredUsage(
    environments,
    (bucket) => bucket.provider === model.provider && bucket.model === model.model,
  );
  const providers = [model.provider];
  const presentation = PROVIDER_PRESENTATION[model.provider];
  const costUnknown = isModelCostUnknown(model);
  const hitRate = cacheHitRate(model);
  const perMillion = costPerMillionTokens(model);
  const stats = [
    { label: gt`Cost`, value: costUnknown ? gt`Unpriced` : formatUsd(model.costUsd, locale) },
    { label: gt`Tokens`, value: formatTokens(model.totalTokens, locale) },
    perMillion === null ? null : { label: gt`Per 1M tokens`, value: formatUsd(perMillion, locale) },
    hitRate === null
      ? null
      : { label: gt`Cache hit`, value: formatPercent(hitRate, undefined, locale) },
  ].filter((stat) => stat !== null);
  const costSegments = costUnknown ? [] : costTypeSegments(usage.categoryCost);
  const tokenSegments = tokenTypeSegments(model.tokens);
  const speedSegments =
    usage.speedCost.fast + usage.speedCost.ultrafast > 0 ? speedCostSegments(usage.speedCost) : [];
  const hasCostSegments = costSegments.some((segment) => segment.value > 0);
  const hasTokenSegments = tokenSegments.some((segment) => segment.value > 0);
  const hasSpeedSegments = speedSegments.some((segment) => segment.value > 0);
  const visibleBreakdowns =
    Number(hasCostSegments) + Number(hasTokenSegments) + Number(hasSpeedSegments);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-3xl">
        <DialogHeader>
          <div className="flex items-center gap-3 pe-8">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-muted/60">
              <ProviderInstanceIcon
                driverKind={presentation.driverKind}
                displayName={presentation.label}
                iconClassName="size-5"
              />
            </span>
            <div className="flex min-w-0 flex-col gap-0.5">
              <DialogTitle>{model.model}</DialogTitle>
              <DialogDescription>
                <span className="tabular-nums">
                  {presentation.label}
                  {costUnknown
                    ? ""
                    : ` · ${gt`${{ share: formatPercent(model.costShare, undefined, locale) }} of cost`}`}
                </span>
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-5">
            <dl
              className={cn(
                "grid grid-cols-2 gap-3",
                stats.length >= 4 && "sm:grid-cols-4",
                stats.length === 3 && "sm:grid-cols-3",
              )}
            >
              {stats.map((stat) => (
                <div
                  key={stat.label}
                  className="flex min-w-0 flex-col gap-1 rounded-xl bg-muted/50 px-3.5 py-3 dark:border dark:border-border/50"
                >
                  <dt className="text-xs font-medium text-muted-foreground">{stat.label}</dt>
                  <dd className="text-xl font-semibold tracking-tight text-foreground tabular-nums sm:text-2xl">
                    {stat.value}
                  </dd>
                </div>
              ))}
            </dl>

            <div className="rounded-xl border border-border/50 bg-card/60 p-4">
              {/* Unpriced cost is unknown, not zero, so its trend shows tokens. */}
              <UsageProviderChart
                providers={providers}
                days={chartWindow.days}
                daily={usage.daily}
                hours={chartWindow.hours}
                hourly={usage.hourly}
                metric={costUnknown ? "tokens" : metric}
                referenceTime={chartWindow.referenceTime}
                resolution={chartWindow.resolution}
                timeZone={chartWindow.timeZone}
                hour12={chartWindow.hour12}
              />
            </div>

            {visibleBreakdowns > 0 ? (
              <div className={cn("grid gap-3", visibleBreakdowns > 1 && "sm:grid-cols-2")}>
                {hasCostSegments ? (
                  <div className="rounded-xl border border-border/50 bg-card/60 p-4">
                    <UsageShareBar
                      label={gt`Cost by type`}
                      segments={costSegments}
                      format={(value: number) => formatUsd(value, locale)}
                    />
                  </div>
                ) : null}
                {hasTokenSegments ? (
                  <div className="rounded-xl border border-border/50 bg-card/60 p-4">
                    <UsageShareBar
                      label={gt`Tokens by type`}
                      segments={tokenSegments}
                      format={(value) => formatTokens(value, locale)}
                    />
                  </div>
                ) : null}
                {hasSpeedSegments ? (
                  <div
                    className={cn(
                      "rounded-xl border border-border/50 bg-card/60 p-4",
                      visibleBreakdowns === 3 && "sm:col-span-2",
                    )}
                  >
                    <UsageShareBar
                      label={gt`Cost by speed`}
                      segments={speedSegments}
                      format={(value: number) => formatUsd(value, locale)}
                      aside={<SpeedPremium premiumUsd={usage.speedCost.premium} />}
                    />
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </DialogPanel>
        {model.unpricedTokens > 0 ? (
          <DialogFooter variant="bare" className="items-center sm:justify-between">
            <span className="text-xs text-muted-foreground tabular-nums sm:flex-1">
              {gt`${plural(
                { n: Math.round(model.unpricedTokens) },
                {
                  one: part`${{ tokens: formatTokens(model.unpricedTokens, locale) }} token has no known price`,
                  other: part`${{ tokens: formatTokens(model.unpricedTokens, locale) }} tokens have no known price`,
                },
              )}`}
            </span>
            <Button onClick={onSetPrice}>
              <T>Set price</T>
            </Button>
          </DialogFooter>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

export function SpeedPremium({ premiumUsd }: { readonly premiumUsd: number }) {
  const locale = useLocale();
  return (
    <span className="text-xs text-muted-foreground">
      <T>
        Premium{" "}
        <span className="font-semibold text-foreground tabular-nums">
          <Var>{formatUsd(premiumUsd, locale)}</Var>
        </span>
      </T>
    </span>
  );
}
