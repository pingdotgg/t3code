import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UsageQuotaEfficiencyScale } from "@t3tools/contracts/settings";
import type {
  QuotaModelWindowEfficiency,
  QuotaTokenEfficiency,
  QuotaTokenEfficiencyComparison,
  QuotaTokenEfficiencyUnavailableReason,
  UsageProviderKind,
  UsageQuotaCycle,
  UsageQuotaWindowEfficiency,
} from "@t3tools/contracts/usage";
import { formatTokens, usageProviderForDriver } from "@t3tools/shared/usageFormat";
import {
  QUOTA_TOKEN_EFFICIENCY_ESTIMATE_LABEL,
  QUOTA_TOKEN_EFFICIENCY_SO_FAR_LABEL,
  QUOTA_TOKEN_EFFICIENCY_UNAVAILABLE_LABEL,
  formatDuration,
  formatQuotaModelTokenEfficiencyDisplay,
  formatQuotaTokenEfficiencyComparisonDisplay,
  formatQuotaTokenEfficiencyDisplay,
} from "@t3tools/shared/usageLimitsCopy";
import {
  compareQuotaTokenEfficiency,
  selectModelTokenEfficiency,
  selectProviderWindowEfficiencies,
} from "@t3tools/shared/usageQuotaEfficiency";
import {
  AlertTriangleIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  CircleSlashIcon,
  CoinsIcon,
  InfoIcon,
  LoaderCircleIcon,
  MinusIcon,
  TrendingUpIcon,
} from "lucide-react";
import { useGT, useLocale, useMessages } from "gt-react";

import type { EnvironmentQuotaHistoryStatus } from "~/state/usage";
import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { Skeleton } from "~/components/ui/skeleton";
import { PROVIDER_PRESENTATION } from "~/components/usage/usageProviders";

export function formatCompactPercent(value: number): string {
  const clamped = Math.max(0, Math.min(100, value));
  if (Number.isInteger(clamped)) return String(clamped);
  return clamped.toFixed(1).replace(/\.0$/, "");
}

function isWarningUnavailableReason(reason: QuotaTokenEfficiencyUnavailableReason): boolean {
  return (
    reason === "usage_outside_t3" || reason === "account_mismatch" || reason === "tokens_missing"
  );
}

function isModelWarningReason(
  reason:
    | "mixed_usage"
    | "not_enough_history"
    | "no_quota_pool"
    | "account_mismatch"
    | "tokens_missing",
): boolean {
  return reason === "account_mismatch" || reason === "tokens_missing";
}

/** Client-backed display options; every quota efficiency readout shares them. */
function useQuotaEfficiencyDisplayOptions(): {
  readonly scale: UsageQuotaEfficiencyScale;
  readonly usdToIdrRate: number;
  readonly subscriptionPricesUsd: Readonly<Record<string, number>>;
} {
  const scale = useClientSettings((settings) => settings.usageQuotaEfficiencyScale);
  const usdToIdrRate = useClientSettings((settings) => settings.usageUsdToIdrRate);
  const subscriptionPricesUsd = useClientSettings(
    (settings) => settings.usageSubscriptionPricesUsd,
  );
  return { scale, usdToIdrRate, subscriptionPricesUsd };
}

/** Maps a provider driver to the usage provider key the subscription price table uses. */
function subscriptionProviderFor(driver: string | null | undefined): string | undefined {
  return driver === null || driver === undefined
    ? undefined
    : (usageProviderForDriver(driver) ?? undefined);
}

export function QuotaTokenEfficiencyReadout({
  efficiency,
  accountLabel,
  environmentLabel,
  isSoFar = false,
  provider,
  plan,
  windowKind,
  windowDurationMins,
}: {
  readonly efficiency: QuotaTokenEfficiency;
  readonly accountLabel?: string | undefined;
  readonly environmentLabel?: string | undefined;
  readonly isSoFar?: boolean | undefined;
  readonly provider?: string | undefined;
  readonly plan?: string | null | undefined;
  readonly windowKind?: string | null | undefined;
  readonly windowDurationMins?: number | null | undefined;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const displayOptions = useQuotaEfficiencyDisplayOptions();
  const display = formatQuotaTokenEfficiencyDisplay(efficiency, locale, m, {
    ...displayOptions,
    provider: subscriptionProviderFor(provider),
    plan,
    windowKind,
    windowDurationMins,
  });

  return (
    <div
      data-slot="quota-efficiency-readout"
      className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs"
    >
      {accountLabel ? (
        <span className="font-medium text-foreground">
          {accountLabel}
          {environmentLabel ? ` · ${environmentLabel}` : ""}
        </span>
      ) : null}
      {display.kind === "estimate" && efficiency.kind === "estimate" ? (
        <>
          <CoinsIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <Badge variant="secondary" size="sm">
            {display.label}
          </Badge>
          {isSoFar ? (
            <Badge variant="outline" size="sm">
              {m(QUOTA_TOKEN_EFFICIENCY_SO_FAR_LABEL)}
            </Badge>
          ) : null}
          <span className="font-medium text-foreground tabular-nums">{display.valueText}</span>
          {display.subscriptionCostText !== null ? (
            <span className="text-muted-foreground tabular-nums">
              {`· ${display.subscriptionCostText}`}
            </span>
          ) : null}
        </>
      ) : (
        <>
          {efficiency.kind === "unavailable" && isWarningUnavailableReason(efficiency.reason) ? (
            <AlertTriangleIcon className="size-3.5 shrink-0 text-warning-foreground" aria-hidden />
          ) : (
            <CircleSlashIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          )}
          <Badge
            variant={
              efficiency.kind === "unavailable" && isWarningUnavailableReason(efficiency.reason)
                ? "warning"
                : "outline"
            }
            size="sm"
          >
            {display.label}
          </Badge>
          {display.kind === "unavailable" ? (
            <span className="text-muted-foreground">{display.reasonText}</span>
          ) : null}
        </>
      )}
      <Popover>
        <PopoverTrigger
          openOnHover
          render={<Button size="icon-micro" variant="ghost-muted" />}
          aria-label={gt`How this estimate is calculated`}
        >
          <InfoIcon aria-hidden />
        </PopoverTrigger>
        <PopoverPopup side="top" padding="compact" tooltipStyle>
          <div className="max-w-xs space-y-1 text-xs">
            <p className="text-foreground">{display.tooltip}</p>
            {efficiency.kind === "estimate" ? (
              <p className="text-muted-foreground tabular-nums">
                {gt`Recorded in window: ${{ tokens: formatTokens(efficiency.tokens, locale) }} across ${{ percent: formatCompactPercent(efficiency.percentUsed) }}% used`}
              </p>
            ) : display.kind === "unavailable" ? (
              <p className="text-muted-foreground">{display.reasonText}</p>
            ) : null}
            {display.kind === "estimate" ? (
              <>
                {display.subscriptionSpentText !== null ? (
                  <>
                    <p className="text-muted-foreground tabular-nums">
                      {gt`Subscription spent: ${{ spent: display.subscriptionSpentText }}`}
                    </p>
                    {display.subscriptionBasisText !== null ? (
                      <p className="text-muted-foreground tabular-nums">
                        {display.subscriptionBasisText}
                      </p>
                    ) : null}
                  </>
                ) : display.subscriptionIs5hBurst ? (
                  <p className="text-muted-foreground">
                    {gt`5h window is a burst cap within your subscription.`}
                  </p>
                ) : (
                  <p className="text-muted-foreground">
                    {gt`Set a monthly subscription price in Settings to see subscription cost.`}
                  </p>
                )}
                {display.apiSpentText !== null ? (
                  <p className="text-muted-foreground tabular-nums">
                    {gt`API value in window: ${{ apiSpent: display.apiSpentText }} · ${{ rate: display.rateText }}`}
                  </p>
                ) : null}
                {display.costPartial ? (
                  <p className="text-muted-foreground">
                    {gt`Some usage in this window is unpriced, so the cost shown is a lower bound.`}
                  </p>
                ) : null}
              </>
            ) : null}
          </div>
        </PopoverPopup>
      </Popover>
    </div>
  );
}

export function WindowTokenEfficiencyLoading({
  accountLabel,
  environmentLabel,
}: {
  readonly accountLabel?: string | undefined;
  readonly environmentLabel?: string | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <div
      data-slot="quota-efficiency-loading"
      role="status"
      className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
    >
      {accountLabel ? (
        <span className="font-medium text-foreground">
          {accountLabel}
          {environmentLabel ? ` · ${environmentLabel}` : ""}
        </span>
      ) : null}
      <LoaderCircleIcon className="size-3.5 shrink-0 motion-safe:animate-spin" aria-hidden />
      <Badge variant="outline" size="sm">
        {m(QUOTA_TOKEN_EFFICIENCY_ESTIMATE_LABEL)}
      </Badge>
      <Skeleton className="h-3.5 w-24" />
      <span>{gt`Calculating token rate…`}</span>
    </div>
  );
}

export function QuotaTokenEfficiencyComparisonReadout({
  comparison,
  interactiveZIndex = false,
}: {
  readonly comparison: QuotaTokenEfficiencyComparison;
  readonly interactiveZIndex?: boolean | undefined;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const displayOptions = useQuotaEfficiencyDisplayOptions();
  const display = formatQuotaTokenEfficiencyComparisonDisplay(
    comparison,
    locale,
    m,
    displayOptions,
  );

  const infoTrigger = (
    <Popover>
      <PopoverTrigger
        openOnHover
        render={
          <Button
            size="icon-micro"
            variant="ghost-muted"
            className={interactiveZIndex ? "relative z-10" : undefined}
          />
        }
        aria-label={gt`About this efficiency comparison`}
      >
        <InfoIcon aria-hidden />
      </PopoverTrigger>
      <PopoverPopup side="top" padding="compact" tooltipStyle>
        <div className="max-w-xs space-y-1 text-xs">
          <p className="text-foreground">{display.tooltip}</p>
          {display.kind === "comparison" ? (
            <p className="text-muted-foreground tabular-nums">
              {gt`${{ current: display.currentText }} vs ${{ previous: display.previousText }}`}
            </p>
          ) : (
            <p className="text-muted-foreground">{display.reasonText}</p>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );

  if (display.kind === "not_comparable") {
    return (
      <div
        data-slot="quota-efficiency-comparison"
        className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground"
      >
        <CircleSlashIcon className="size-3.5 shrink-0" aria-hidden />
        <span>
          {comparison.kind === "not_comparable" && comparison.reason === "no_previous_cycle"
            ? display.reasonText
            : gt`Not comparable: ${{ reason: display.reasonText }}`}
        </span>
        {infoTrigger}
      </div>
    );
  }

  const DirectionIcon =
    display.direction === "up"
      ? ArrowUpIcon
      : display.direction === "down"
        ? ArrowDownIcon
        : MinusIcon;
  const ariaLabel = display.percentText
    ? gt`Token efficiency delta: ${{ delta: display.deltaText }} (${{ percent: display.percentText }}), ${{ current: display.currentText }} vs ${{ previous: display.previousText }}`
    : gt`Token efficiency delta: ${{ delta: display.deltaText }}, ${{ current: display.currentText }} vs ${{ previous: display.previousText }}`;

  return (
    <div
      data-slot="quota-efficiency-comparison"
      className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs"
    >
      <Badge variant="outline" size="sm" aria-label={ariaLabel}>
        <DirectionIcon aria-hidden />
        <span className="tabular-nums">{display.deltaText}</span>
        {display.percentText !== null ? (
          <span className="text-muted-foreground tabular-nums">({display.percentText})</span>
        ) : null}
      </Badge>
      <span className="text-muted-foreground tabular-nums">
        {gt`${{ current: display.currentText }} vs ${{ previous: display.previousText }}`}
      </span>
      {display.scopeLabel ? (
        <Badge variant="secondary" size="sm">
          {display.scopeLabel}
        </Badge>
      ) : null}
      {infoTrigger}
    </div>
  );
}

export function CycleEfficiencySparkline({
  cycles,
}: {
  readonly cycles: ReadonlyArray<UsageQuotaCycle>;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const displayOptions = useQuotaEfficiencyDisplayOptions();
  const points = [...cycles]
    .reverse()
    .flatMap((cycle) =>
      cycle.closedAt !== null &&
      cycle.completeness === "complete" &&
      cycle.tokenEfficiency?.kind === "estimate"
        ? [cycle.tokenEfficiency.tokensPerPercent]
        : [],
    )
    .slice(-18);

  if (points.length < 2) return null;

  const min = Math.min(...points);
  const max = Math.max(...points);
  const span = max - min;
  const width = 108;
  const height = 22;
  const padX = 4;
  const padY = 4;
  const plotW = width - padX * 2;
  const plotH = height - padY * 2;

  const coords = points.map((value, index) => {
    const x = padX + (index / Math.max(1, points.length - 1)) * plotW;
    const norm = span === 0 ? 0.5 : (value - min) / span;
    const y = padY + (1 - norm) * plotH;
    return { x, y };
  });
  const polylinePoints = coords
    .map((point) => `${point.x.toFixed(1)},${point.y.toFixed(1)}`)
    .join(" ");
  const lastPoint = coords.at(-1)!;
  const firstFormatted = formatQuotaTokenEfficiencyDisplay(
    {
      kind: "estimate",
      tokensPerPercent: points[0]!,
      tokens: points[0]!,
      percentUsed: 1,
      windowStart: "2026-01-01T00:00:00.000Z",
      windowEnd: "2026-01-01T01:00:00.000Z",
    },
    locale,
    m,
    displayOptions,
  );
  const lastFormatted = formatQuotaTokenEfficiencyDisplay(
    {
      kind: "estimate",
      tokensPerPercent: points.at(-1)!,
      tokens: points.at(-1)!,
      percentUsed: 1,
      windowStart: "2026-01-01T00:00:00.000Z",
      windowEnd: "2026-01-01T01:00:00.000Z",
    },
    locale,
    m,
    displayOptions,
  );

  return (
    <div
      data-slot="cycle-efficiency-sparkline"
      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/40 bg-muted/20 px-2.5 py-1.5 text-xs text-muted-foreground"
    >
      <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
        <TrendingUpIcon className="size-3.5 text-muted-foreground" aria-hidden />
        {gt`Completed cycle trend`}
      </span>
      <div className="flex items-center gap-2">
        <svg
          width={width}
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-label={gt`Completed cycle token rate trend across ${{ count: points.length }} cycles`}
          className="text-primary"
        >
          <polyline
            fill="none"
            stroke="currentColor"
            strokeWidth={1.5}
            strokeLinecap="round"
            strokeLinejoin="round"
            points={polylinePoints}
          />
          <circle cx={lastPoint.x} cy={lastPoint.y} r={2.25} fill="currentColor" />
        </svg>
        <span className="tabular-nums">
          {firstFormatted.kind === "estimate" && lastFormatted.kind === "estimate"
            ? `${firstFormatted.valueText} → ${lastFormatted.valueText}`
            : null}
        </span>
      </div>
    </div>
  );
}

interface ProviderPoolBucket {
  readonly key: string;
  readonly label: string | null;
}

export function resolveWindowPoolBucket(
  entry: Pick<UsageQuotaWindowEfficiency, "windowId" | "windowLabel" | "driver">,
  gt: ReturnType<typeof useGT>,
): ProviderPoolBucket {
  if (entry.driver === "antigravity") {
    if (
      entry.windowId.startsWith("gemini-") ||
      entry.windowLabel.toLowerCase().startsWith("gemini")
    ) {
      return { key: "gemini", label: gt`Gemini` };
    }
    if (entry.windowId.startsWith("3p-") || /claude|gpt/i.test(entry.windowLabel)) {
      return { key: "3p", label: gt`Claude / GPT` };
    }
  }
  if (entry.driver === "cursor") {
    if (entry.windowId === "autoPercentUsed") {
      return { key: "auto", label: gt`Cursor Models` };
    }
    if (entry.windowId === "apiPercentUsed") {
      return { key: "api", label: gt`Other Models` };
    }
  }
  if (entry.driver === "opencode" && entry.windowId.startsWith("go_")) {
    return { key: "go", label: gt`OpenCode Go` };
  }
  if (entry.driver === "claudeAgent" && entry.windowId.startsWith("seven_day_")) {
    const suffix = entry.windowId.slice("seven_day_".length);
    return { key: entry.windowId, label: suffix ? suffix.toUpperCase() : entry.windowLabel };
  }
  return { key: "default", label: null };
}

function compactWindowPrefix(
  entry: UsageQuotaWindowEfficiency,
  poolLabel: string | null,
  gt: ReturnType<typeof useGT>,
  m: ReturnType<typeof useMessages>,
): string {
  if (
    entry.windowKind === "session" &&
    (entry.windowDurationMins === 300 || entry.windowDurationMins === null)
  ) {
    return gt`5h`;
  }
  if (
    entry.windowKind === "weekly" &&
    (entry.windowDurationMins === 10_080 || entry.windowDurationMins === null)
  ) {
    return gt`Weekly`;
  }
  if (entry.windowDurationMins !== null && entry.windowDurationMins > 0) {
    return formatDuration(entry.windowDurationMins * 60_000, m);
  }
  if (poolLabel && entry.windowLabel.toLowerCase().startsWith(poolLabel.toLowerCase())) {
    const rest = entry.windowLabel.slice(poolLabel.length).replace(/^[\s·:-]+/, "");
    if (rest.length > 0) return rest;
  }
  return entry.windowLabel;
}

const KIND_RANK: Record<UsageQuotaWindowEfficiency["windowKind"], number> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

export function ProviderWindowEfficiencyLines({
  provider,
  quotaHistoryByEnvironment,
}: {
  readonly provider: UsageProviderKind;
  readonly quotaHistoryByEnvironment: ReadonlyMap<EnvironmentId, EnvironmentQuotaHistoryStatus>;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const displayOptions = useQuotaEfficiencyDisplayOptions();
  const entries = selectProviderWindowEfficiencies(provider, quotaHistoryByEnvironment);
  if (entries.length === 0) return null;

  const envLabelById = new Map(
    [...quotaHistoryByEnvironment.entries()].map(([id, status]) => [id, status.label] as const),
  );
  const distinctTargets = new Set(
    entries.map((item) => `${item.environmentId}\0${item.entry.scopeTargetKey}`),
  );
  const showTargetEnv = distinctTargets.size > 1;

  interface GroupedLine {
    readonly key: string;
    readonly poolLabel: string | null;
    readonly scopeLabel: string | null;
    readonly items: UsageQuotaWindowEfficiency[];
  }

  const groups = new Map<string, GroupedLine>();
  for (const item of entries) {
    const pool = resolveWindowPoolBucket(item.entry, gt);
    const groupKey = `${item.environmentId}\0${item.entry.scopeTargetKey}\0${pool.key}`;
    let group = groups.get(groupKey);
    if (!group) {
      const envName = envLabelById.get(item.environmentId);
      group = {
        key: groupKey,
        poolLabel: pool.label,
        scopeLabel: showTargetEnv && envName ? envName : null,
        items: [],
      };
      groups.set(groupKey, group);
    }
    group.items.push(item.entry);
  }

  return (
    <div data-slot="provider-efficiency-lines" className="flex flex-col gap-1 pt-0.5">
      {[...groups.values()].map((group) => {
        const sorted = [...group.items].sort(
          (a, b) =>
            KIND_RANK[a.windowKind] - KIND_RANK[b.windowKind] ||
            (a.windowDurationMins ?? Number.POSITIVE_INFINITY) -
              (b.windowDurationMins ?? Number.POSITIVE_INFINITY),
        );
        const displays = sorted.map((entry) => ({
          entry,
          label: compactWindowPrefix(entry, group.poolLabel, gt, m),
          display: formatQuotaTokenEfficiencyDisplay(entry.tokenEfficiency, locale, m, {
            ...displayOptions,
            provider: subscriptionProviderFor(entry.driver),
            plan: entry.plan,
            windowKind: entry.windowKind,
            windowDurationMins: entry.windowDurationMins,
          }),
        }));
        const hasAnyEstimate = displays.some((item) => item.display.kind === "estimate");
        const firstTooltip = displays[0]!.display.tooltip;
        const prefixLabel =
          group.poolLabel && group.scopeLabel
            ? `${group.poolLabel} (${group.scopeLabel})`
            : (group.poolLabel ?? group.scopeLabel);

        return (
          <div
            key={group.key}
            className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground"
          >
            {hasAnyEstimate ? (
              <CoinsIcon className="size-3 shrink-0" aria-hidden />
            ) : (
              <CircleSlashIcon className="size-3 shrink-0" aria-hidden />
            )}
            <Badge variant={hasAnyEstimate ? "secondary" : "outline"} size="sm">
              {m(
                hasAnyEstimate
                  ? QUOTA_TOKEN_EFFICIENCY_ESTIMATE_LABEL
                  : QUOTA_TOKEN_EFFICIENCY_UNAVAILABLE_LABEL,
              )}
            </Badge>
            {prefixLabel ? (
              <span className="font-medium text-foreground">{prefixLabel}:</span>
            ) : null}
            <span className="inline-flex flex-wrap items-center gap-x-1.5 text-foreground tabular-nums">
              {displays.map((item, idx) => (
                <span key={item.entry.windowId} className="inline-flex items-baseline gap-1">
                  {idx > 0 ? (
                    <span className="text-muted-foreground" aria-hidden>
                      ·
                    </span>
                  ) : null}
                  <span className="text-muted-foreground">{item.label}</span>
                  <span>
                    {item.display.kind === "estimate"
                      ? item.display.valueText
                      : `${item.display.label} (${item.display.reasonText})`}
                  </span>
                  {item.display.kind === "estimate" &&
                  item.display.subscriptionCostText !== null ? (
                    <span className="text-muted-foreground">
                      {item.display.subscriptionCostText}
                    </span>
                  ) : null}
                </span>
              ))}
            </span>
            <Popover>
              <PopoverTrigger
                openOnHover
                render={<Button size="icon-micro" variant="ghost-muted" />}
                aria-label={gt`How provider window estimates are calculated`}
              >
                <InfoIcon aria-hidden />
              </PopoverTrigger>
              <PopoverPopup side="top" padding="compact" tooltipStyle>
                <div className="max-w-xs space-y-1 text-xs">
                  <p className="text-foreground">{firstTooltip}</p>
                  {displays.map((item) => (
                    <div key={item.entry.windowId} className="space-y-0.5">
                      <p className="text-muted-foreground tabular-nums">
                        {item.entry.tokenEfficiency.kind === "estimate"
                          ? gt`${{ window: item.entry.windowLabel }}: ${{ tokens: formatTokens(item.entry.tokenEfficiency.tokens, locale) }} across ${{ percent: formatCompactPercent(item.entry.tokenEfficiency.percentUsed) }}% used`
                          : item.display.kind === "unavailable"
                            ? `${item.entry.windowLabel}: ${item.display.reasonText}`
                            : null}
                      </p>
                      {item.display.kind === "estimate" ? (
                        <div className="space-y-0.5">
                          {item.display.subscriptionSpentText !== null ? (
                            <>
                              <p className="text-muted-foreground tabular-nums">
                                {gt`Subscription spent: ${{ spent: item.display.subscriptionSpentText }}`}
                              </p>
                              {item.display.subscriptionBasisText !== null ? (
                                <p className="text-muted-foreground tabular-nums">
                                  {item.display.subscriptionBasisText}
                                </p>
                              ) : null}
                            </>
                          ) : item.display.subscriptionIs5hBurst ? (
                            <p className="text-muted-foreground">
                              {gt`5h window is a burst cap within your subscription.`}
                            </p>
                          ) : (
                            <p className="text-muted-foreground">
                              {gt`Set a monthly subscription price in Settings to see subscription cost.`}
                            </p>
                          )}
                          {item.display.apiSpentText !== null ? (
                            <p className="text-muted-foreground tabular-nums">
                              {gt`API value in window: ${{ apiSpent: item.display.apiSpentText }} · ${{ rate: item.display.rateText }}`}
                            </p>
                          ) : null}
                          {item.display.costPartial ? (
                            <p className="text-muted-foreground">
                              {gt`Some usage in this window is unpriced, so the cost shown is a lower bound.`}
                            </p>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              </PopoverPopup>
            </Popover>
          </div>
        );
      })}
    </div>
  );
}

function ModelWindowPopover({
  provider,
  primary,
  otherWindows,
  tooltip,
}: {
  readonly provider: UsageProviderKind;
  readonly primary: QuotaModelWindowEfficiency;
  readonly otherWindows: ReadonlyArray<QuotaModelWindowEfficiency>;
  readonly tooltip: string;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const displayOptions = useQuotaEfficiencyDisplayOptions();
  const providerLabel = PROVIDER_PRESENTATION[provider].label;
  const withWindow = (entry: QuotaModelWindowEfficiency) => ({
    ...displayOptions,
    provider: subscriptionProviderFor(entry.driver),
    plan: entry.plan,
    windowKind: entry.windowKind,
    windowDurationMins: entry.windowDurationMins,
  });
  const primaryDisplay = formatQuotaModelTokenEfficiencyDisplay(
    primary.tokenEfficiency,
    locale,
    m,
    withWindow(primary),
  );

  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        render={<Button size="icon-micro" variant="ghost-muted" className="relative z-10" />}
        aria-label={gt`Model token efficiency details`}
      >
        <InfoIcon aria-hidden />
      </PopoverTrigger>
      <PopoverPopup side="top" padding="compact" tooltipStyle>
        <div className="max-w-xs space-y-1 text-xs">
          <p className="font-medium text-foreground">
            {`${providerLabel} · ${primary.windowLabel}`}
          </p>
          <p className="text-foreground">{tooltip}</p>
          {primary.tokenEfficiency.kind === "estimate" ? (
            <p className="text-muted-foreground tabular-nums">
              {gt`Pure intervals: ${{ pure: primary.tokenEfficiency.pureIntervals }} / ${{ total: primary.tokenEfficiency.totalIntervals }} (${{ tokens: formatTokens(primary.tokenEfficiency.tokens, locale) }} across ${{ percent: formatCompactPercent(primary.tokenEfficiency.percentUsed) }}%)`}
            </p>
          ) : null}
          {primaryDisplay.kind === "estimate" ? (
            <div className="space-y-0.5">
              {primaryDisplay.subscriptionSpentText !== null ? (
                <>
                  <p className="text-muted-foreground tabular-nums">
                    {gt`Subscription spent: ${{ spent: primaryDisplay.subscriptionSpentText }}`}
                  </p>
                  {primaryDisplay.subscriptionBasisText !== null ? (
                    <p className="text-muted-foreground tabular-nums">
                      {primaryDisplay.subscriptionBasisText}
                    </p>
                  ) : null}
                </>
              ) : primaryDisplay.subscriptionIs5hBurst ? (
                <p className="text-muted-foreground">
                  {gt`5h window is a burst cap within your subscription.`}
                </p>
              ) : (
                <p className="text-muted-foreground">
                  {gt`Set a monthly subscription price in Settings to see subscription cost.`}
                </p>
              )}
              {primaryDisplay.apiSpentText !== null ? (
                <p className="text-muted-foreground tabular-nums">
                  {gt`API value in window: ${{ apiSpent: primaryDisplay.apiSpentText }} · ${{ rate: primaryDisplay.rateText }}`}
                </p>
              ) : null}
              {primaryDisplay.costPartial ? (
                <p className="text-muted-foreground">
                  {gt`Some usage in this window is unpriced, so the cost shown is a lower bound.`}
                </p>
              ) : null}
            </div>
          ) : null}
          {otherWindows.map((other) => {
            const otherDisplay = formatQuotaModelTokenEfficiencyDisplay(
              other.tokenEfficiency,
              locale,
              m,
              withWindow(other),
            );
            return (
              <p
                key={`${other.scopeTargetKey}:${other.windowId}`}
                className="text-muted-foreground tabular-nums"
              >
                {otherDisplay.kind === "estimate"
                  ? `${other.windowLabel}: ${otherDisplay.text}`
                  : `${other.windowLabel}: ${otherDisplay.label} (${otherDisplay.reasonText})`}
              </p>
            );
          })}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

export function ModelEfficiencyCell({
  provider,
  model,
  quotaHistoryByEnvironment,
  isPending,
}: {
  readonly provider: UsageProviderKind;
  readonly model: string;
  readonly quotaHistoryByEnvironment: ReadonlyMap<EnvironmentId, EnvironmentQuotaHistoryStatus>;
  readonly isPending: boolean;
}) {
  const locale = useLocale();
  const m = useMessages();
  const displayOptions = useQuotaEfficiencyDisplayOptions();
  const matches = selectModelTokenEfficiency(provider, model, quotaHistoryByEnvironment);
  const providerWindows = selectProviderWindowEfficiencies(provider, quotaHistoryByEnvironment);

  if (matches.length === 0 && isPending) {
    return <Skeleton className="ms-auto h-3.5 w-24" />;
  }

  if (matches.length === 0) {
    const fallbackReason = providerWindows.length === 0 ? "no_quota_pool" : "not_enough_history";
    const fallbackDisplay = formatQuotaModelTokenEfficiencyDisplay(
      { kind: "unavailable", reason: fallbackReason },
      locale,
      m,
      displayOptions,
    );
    return (
      <div className="inline-flex items-center justify-end gap-1.5 text-xs">
        <CircleSlashIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <Badge variant="outline" size="sm">
          {fallbackDisplay.label}
        </Badge>
        <span className="text-muted-foreground">
          {fallbackDisplay.kind === "unavailable" ? fallbackDisplay.reasonText : null}
        </span>
      </div>
    );
  }

  const multipleEnvs = matches.length > 1;
  return (
    <div className="flex flex-col items-end gap-1">
      {matches.map((match) => {
        const primary = match.entry.primary;
        const display = formatQuotaModelTokenEfficiencyDisplay(primary.tokenEfficiency, locale, m, {
          ...displayOptions,
          provider: subscriptionProviderFor(primary.driver),
          plan: primary.plan,
          windowKind: primary.windowKind,
          windowDurationMins: primary.windowDurationMins,
        });
        const envLabel = multipleEnvs
          ? quotaHistoryByEnvironment.get(match.environmentId)?.label
          : undefined;
        return (
          <div
            key={`${match.environmentId}:${primary.scopeTargetKey}:${primary.windowId}`}
            className="inline-flex flex-wrap items-center justify-end gap-1.5 text-xs"
          >
            {envLabel ? <span className="text-muted-foreground">{envLabel}:</span> : null}
            {display.kind === "estimate" ? (
              <>
                <CoinsIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <Badge variant="secondary" size="sm">
                  {display.label}
                </Badge>
                <span className="font-medium text-foreground tabular-nums">
                  {display.valueText}
                </span>
              </>
            ) : (
              <>
                {primary.tokenEfficiency.kind === "unavailable" &&
                isModelWarningReason(primary.tokenEfficiency.reason) ? (
                  <AlertTriangleIcon
                    className="size-3.5 shrink-0 text-warning-foreground"
                    aria-hidden
                  />
                ) : (
                  <CircleSlashIcon
                    className="size-3.5 shrink-0 text-muted-foreground"
                    aria-hidden
                  />
                )}
                <Badge
                  variant={
                    primary.tokenEfficiency.kind === "unavailable" &&
                    isModelWarningReason(primary.tokenEfficiency.reason)
                      ? "warning"
                      : "outline"
                  }
                  size="sm"
                >
                  {display.label}
                </Badge>
                {display.kind === "unavailable" ? (
                  <span className="text-muted-foreground">{display.reasonText}</span>
                ) : null}
              </>
            )}
            <ModelWindowPopover
              provider={provider}
              primary={primary}
              otherWindows={match.entry.otherWindows}
              tooltip={display.tooltip}
            />
          </div>
        );
      })}
    </div>
  );
}

export function ModelEfficiencyComparisonCell({
  provider,
  model,
  quotaHistoryA,
  quotaHistoryB,
  pendingA,
  pendingB,
  baselineReady,
  baselineUnavailable,
}: {
  readonly provider: UsageProviderKind;
  readonly model: string;
  readonly quotaHistoryA: ReadonlyMap<EnvironmentId, EnvironmentQuotaHistoryStatus>;
  readonly quotaHistoryB: ReadonlyMap<EnvironmentId, EnvironmentQuotaHistoryStatus>;
  readonly pendingA: boolean;
  readonly pendingB: boolean;
  readonly baselineReady: boolean;
  readonly baselineUnavailable: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const displayOptions = useQuotaEfficiencyDisplayOptions();
  const matchesA = selectModelTokenEfficiency(provider, model, quotaHistoryA);
  const matchesB =
    baselineReady && !baselineUnavailable
      ? selectModelTokenEfficiency(provider, model, quotaHistoryB)
      : [];

  if (matchesA.length === 0 && pendingA) {
    return <Skeleton className="ms-auto h-3.5 w-24" />;
  }

  const primaryMatchA = matchesA[0];
  const primaryA = primaryMatchA?.entry.primary;
  const matchedB = primaryMatchA
    ? matchesB.find(
        (candidate) =>
          candidate.environmentId === primaryMatchA.environmentId &&
          candidate.entry.primary.scopeTargetKey === primaryMatchA.entry.primary.scopeTargetKey,
      )
    : matchesB[0];
  const primaryB = matchedB?.entry.primary;
  const displayA = primaryA
    ? formatQuotaModelTokenEfficiencyDisplay(primaryA.tokenEfficiency, locale, m, {
        ...displayOptions,
        provider: subscriptionProviderFor(primaryA.driver),
        plan: primaryA.plan,
        windowKind: primaryA.windowKind,
        windowDurationMins: primaryA.windowDurationMins,
      })
    : formatQuotaModelTokenEfficiencyDisplay(
        {
          kind: "unavailable",
          reason:
            selectProviderWindowEfficiencies(provider, quotaHistoryA).length === 0
              ? "no_quota_pool"
              : "not_enough_history",
        },
        locale,
        m,
        displayOptions,
      );

  if (!baselineReady || (matchesB.length === 0 && pendingB)) {
    return (
      <div className="flex flex-col items-end gap-1 text-xs">
        <span className={cn("tabular-nums", displayA.kind === "estimate" && "text-foreground")}>
          {displayA.kind === "estimate"
            ? displayA.valueText
            : displayA.kind === "unavailable"
              ? `${displayA.label} (${displayA.reasonText})`
              : null}
        </span>
        <Skeleton className="ms-auto h-3.5 w-20" />
      </div>
    );
  }

  if (baselineUnavailable) {
    return (
      <div className="flex flex-col items-end gap-1 text-xs">
        <span className={cn("tabular-nums", displayA.kind === "estimate" && "text-foreground")}>
          {displayA.kind === "estimate"
            ? displayA.valueText
            : displayA.kind === "unavailable"
              ? `${displayA.label} (${displayA.reasonText})`
              : null}
        </span>
        <span className="text-muted-foreground">{gt`Not comparable: Baseline unavailable`}</span>
      </div>
    );
  }

  const comparison = compareQuotaTokenEfficiency(
    primaryA?.tokenEfficiency,
    primaryB?.tokenEfficiency,
    {
      previousClosed: true,
      previousCompleteness: "complete",
      currentContext: primaryA
        ? {
            scopeTargetKey: primaryA.scopeTargetKey,
            windowId: primaryA.windowId,
            driver: primaryA.driver,
            accountScopeKey: primaryA.accountScopeKey,
          }
        : undefined,
      previousContext: primaryB
        ? {
            scopeTargetKey: primaryB.scopeTargetKey,
            windowId: primaryB.windowId,
            driver: primaryB.driver,
            accountScopeKey: primaryB.accountScopeKey,
          }
        : undefined,
    },
  );

  if (comparison.kind === "not_comparable" && primaryA === undefined && primaryB === undefined) {
    return (
      <div className="inline-flex items-center justify-end gap-1.5 text-xs text-muted-foreground">
        <CircleSlashIcon className="size-3.5 shrink-0" aria-hidden />
        <span>
          {displayA.kind === "unavailable"
            ? `${displayA.label} (${displayA.reasonText})`
            : gt`Not comparable`}
        </span>
      </div>
    );
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="inline-flex items-center justify-end gap-1.5 text-xs">
        <span
          className={cn(
            "tabular-nums",
            displayA.kind === "estimate" ? "font-medium text-foreground" : "text-muted-foreground",
          )}
        >
          {displayA.kind === "estimate"
            ? displayA.valueText
            : displayA.kind === "unavailable"
              ? `${displayA.label} (${displayA.reasonText})`
              : null}
        </span>
        {primaryA ? (
          <ModelWindowPopover
            provider={provider}
            primary={primaryA}
            otherWindows={matchesA[0]!.entry.otherWindows}
            tooltip={displayA.tooltip}
          />
        ) : null}
      </div>
      <QuotaTokenEfficiencyComparisonReadout comparison={comparison} interactiveZIndex />
    </div>
  );
}
