import type { UsageProviderKind, UsageSummaryInput } from "@t3tools/contracts/usage";
import { formatCount, formatPercent, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { formatCacheSavings } from "@t3tools/shared/usageFormatCopy";
import type { MergedUsage } from "@t3tools/shared/usageMerge";
import { CircleAlertIcon, InfoIcon, PinIcon } from "lucide-react";
import { T, useGT, useLocale, useMessages, Var, plural, part } from "gt-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { ChatGptUsageButton } from "../settings/ChatGptUsageButton";
import { InlineButton } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { figureClass, USAGE_CHART_PULL, USAGE_GRID } from "./usageLayout";
import { UsageProviderChart, type UsageChartMetric } from "./UsageProviderChart";
import type { UsageChartView } from "./usagePagePreferences";
import { UsageProviderMark } from "./UsageProviderMark";
import { LOGO_IS_CHART_KEY, PROVIDER_PRESENTATION, rankProvidersByMetric } from "./usageProviders";

/** The total and each provider beside the chart they key. */
export function UsageSummary({
  pinned,
  setPinned,
  chartView,
  sourceMessages,
  merged,
  metric,
  shownWindow,
  days,
  hours,
  hour12,
  activeProviders,
  providersWithData,
  loadingProviders,
  loading,
  showChatGptSharing,
}: {
  readonly pinned: UsageProviderKind | null;
  readonly setPinned: (value: UsageProviderKind | null) => void;
  readonly chartView: UsageChartView;
  readonly sourceMessages: readonly string[];
  readonly merged: MergedUsage;
  readonly metric: UsageChartMetric;
  readonly shownWindow: UsageSummaryInput;
  readonly days: readonly string[];
  readonly hours: readonly string[];
  readonly hour12: boolean;
  readonly activeProviders: readonly UsageProviderKind[];
  readonly providersWithData: ReadonlySet<UsageProviderKind>;
  readonly loadingProviders: ReadonlySet<UsageProviderKind>;
  readonly loading: boolean;
  readonly showChatGptSharing: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const [pointed, setPointed] = useState<UsageProviderKind | null>(null);

  const front = pinned && activeProviders.includes(pinned) ? pinned : pointed;
  // One provider has nothing to stand out from.
  const highlighted =
    front !== null && activeProviders.length > 1 && activeProviders.includes(front) ? front : null;
  const rankedProviders = rankProvidersByMetric(activeProviders, merged.providers, metric);
  const unpricedShare = formatPercent(merged.costQuality.unpricedShare, undefined, locale);
  const sessionsLabel = (count: number) => {
    const formatted = formatCount(count, locale);
    return gt`${plural(
      { count },
      { one: part`${{ formatted }} session`, other: part`${{ formatted }} sessions` },
    )}`;
  };

  return (
    <section className={cn(USAGE_GRID, "gap-y-8")}>
      <div className="flex min-w-0 flex-col gap-4">
        {/* Raised by its line's empty top, so the figures reach the plot's top line. */}
        <div className="-mt-1 flex flex-col gap-1">
          <p
            className={cn(
              "text-4xl leading-none font-semibold text-foreground tabular-nums",
              figureClass(loading),
            )}
          >
            {metric === "cost"
              ? formatUsd(merged.costUsd, locale)
              : formatTokens(merged.totalTokens, locale)}
          </p>
          <p className="inline-flex items-center gap-1 text-xs text-muted-foreground">
            <span>
              <span className={figureClass(loading)}>{sessionsLabel(merged.sessions)}</span>
              {metric === "cost" && `, ${gt`API estimate`}`}
            </span>
            {sourceMessages.length > 0 && (
              <Popover>
                <PopoverTrigger
                  openOnHover
                  render={<InlineButton tone="muted" />}
                  aria-label={sourceMessages.join(" ")}
                >
                  <CircleAlertIcon className="size-3.5 text-warning-foreground" aria-hidden />
                </PopoverTrigger>
                <PopoverPopup side="top" tooltipStyle>
                  {sourceMessages.map((message) => (
                    <p key={message}>{message}</p>
                  ))}
                </PopoverPopup>
              </Popover>
            )}
            {metric === "cost" && merged.costQuality.unpricedShare > 0 && (
              <Popover>
                <PopoverTrigger
                  openOnHover
                  render={<InlineButton tone="muted" />}
                  aria-label={gt`Unpriced usage details`}
                >
                  <InfoIcon className="size-3" aria-hidden />
                </PopoverTrigger>
                <PopoverPopup side="top" tooltipStyle>
                  <T>
                    API estimate excludes <Var>{unpricedShare}</Var> unpriced records.
                  </T>
                </PopoverPopup>
              </Popover>
            )}
          </p>
          <p className={cn("flex text-xs", figureClass(loading))}>
            <Popover>
              <PopoverTrigger
                openOnHover
                nativeButton={false}
                render={
                  <span className="-mx-1 cursor-default rounded-xs px-1 text-muted-foreground tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset" />
                }
              >
                {gt`Cache savings`} {formatCacheSavings(merged.costQuality, m, locale)}
              </PopoverTrigger>
              <PopoverPopup side="bottom" tooltipStyle>
                {gt`Saved by cached input, at API prices`}
              </PopoverPopup>
            </Popover>
          </p>
        </div>

        {showChatGptSharing ? (
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>
              <T>ChatGPT shared usage</T>
            </span>
            <ChatGptUsageButton size="xs" />
          </div>
        ) : null}

        {/* The last row ends on the plot's baseline. */}
        <ul
          className={cn(
            "-mx-2 flex flex-col @4xl/usage-page:mb-2",
            rankedProviders.length > 1 && "@4xl/usage-page:mt-auto",
          )}
        >
          {rankedProviders.map((provider) => {
            const totals = merged.providers.find((entry) => entry.provider === provider);
            const share = metric === "cost" ? (totals?.costShare ?? 0) : (totals?.tokenShare ?? 0);
            const providerLoading = loadingProviders.has(provider);
            const awaitingData = providerLoading && !providersWithData.has(provider);
            const detailClass = cn(
              "text-xs text-muted-foreground tabular-nums",
              figureClass(providerLoading),
              awaitingData && "invisible",
            );
            return (
              <li key={provider}>
                <button
                  type="button"
                  aria-pressed={pinned === provider}
                  disabled={activeProviders.length < 2}
                  onClick={() => {
                    setPointed(null);
                    setPinned(pinned === provider ? null : provider);
                  }}
                  onPointerEnter={(event) => {
                    if (pinned === null && event.pointerType === "mouse") setPointed(provider);
                  }}
                  onPointerLeave={() => setPointed(null)}
                  onFocus={(event) => {
                    if (pinned === null && event.currentTarget.matches(":focus-visible"))
                      setPointed(provider);
                  }}
                  onBlur={() => setPointed(null)}
                  className={cn(
                    "grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-0.5 rounded-md px-2 py-3 text-start enabled:cursor-pointer transition-[opacity,background-color] enabled:hover:bg-muted/50 aria-pressed:bg-accent aria-pressed:ring-1 aria-pressed:ring-inset aria-pressed:ring-border outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    highlighted !== null && highlighted !== provider && "opacity-50",
                  )}
                >
                  <UsageProviderMark provider={provider} className="size-4" />
                  <span className="flex min-w-0 items-center gap-2 pe-2 text-sm text-foreground">
                    <span className="truncate">{PROVIDER_PRESENTATION[provider].label}</span>
                    {pinned === provider ? (
                      <PinIcon aria-hidden className="size-3 shrink-0" />
                    ) : null}
                    {LOGO_IS_CHART_KEY.has(provider) ? null : (
                      <span
                        aria-hidden
                        className="size-2 shrink-0 rounded-xs"
                        style={{ backgroundColor: PROVIDER_PRESENTATION[provider].color }}
                      />
                    )}
                  </span>
                  <span
                    className={cn(
                      "text-end text-sm font-medium text-foreground tabular-nums",
                      figureClass(providerLoading),
                    )}
                  >
                    {awaitingData
                      ? "-"
                      : metric === "cost"
                        ? formatUsd(totals?.costUsd ?? 0, locale)
                        : formatTokens(totals?.totalTokens ?? 0, locale)}
                  </span>
                  <span className={cn("col-start-2", detailClass)}>
                    {sessionsLabel(totals?.sessions ?? 0)}
                  </span>
                  <span className={cn("text-end", detailClass)}>
                    {formatPercent(share, undefined, locale)}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      </div>

      <div className={cn("min-w-0", USAGE_CHART_PULL)}>
        <UsageProviderChart
          providers={rankedProviders}
          view={chartView}
          highlighted={highlighted}
          loadingProviders={
            new Set(activeProviders.filter((provider) => loadingProviders.has(provider)))
          }
          days={days}
          daily={merged.daily}
          hours={hours}
          hourly={merged.hourly}
          metric={metric}
          referenceTime={shownWindow.untilTime}
          resolution={shownWindow.resolution === "hour" ? "hour" : "day"}
          timeZone={shownWindow.timeZone}
          hour12={hour12}
        />
      </div>
    </section>
  );
}
