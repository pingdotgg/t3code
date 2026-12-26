import type * as Html from "effect/ui/html/Html";
import type { UsageProviderKind, UsageSummaryInput } from "@t3tools/contracts/usage";
import {
  formatCount,
  formatDayShort,
  formatHourShort,
  formatPercent,
  formatTokens,
  formatUsd,
} from "@t3tools/shared/usageFormat";
import { CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";
import {
  isModelCostUnknown,
  type DailyTotals,
  type HourlyTotals,
  type MergedUsage,
} from "@t3tools/shared/usageMerge";
import { msg, plural, part as gtPart } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import { formatCacheSavings } from "@t3tools/shared/usageFormatCopy";
import { DEFAULT_LOCALE } from "../../i18n/messages.ts";
import { ExternalLink } from "lucide";

import {
  inlineButtonClass,
  LinkButton,
  LucideIcon,
  PlainButton,
  Skeleton,
  Tooltip,
} from "../../ui/index.ts";
import { SegmentedControl } from "../../ui/ToggleGroup.ts";
import { ProviderIcon } from "../composer/providerIcons.ts";
import { Icons } from "../Icons.ts";
import { interleave, part } from "../workflows/workflowUi.ts";
import { UsageMessage } from "../../domain/usage/usageModel.ts";
import {
  costTypeSegments,
  modelShare,
  PROVIDER_ORDER,
  PROVIDER_PRESENTATION,
  sortModelsByTokens,
  speedCostSegments,
  tokenTypeSegments,
  type ShareSegment,
} from "./usagePresentation.ts";
import { UsageProviderChart, windowChartPeriods } from "./UsageProviderChart.ts";

type H = Html.H<UsageMessage>;

/** What is still loading: every provider, or only those still scanning. */
export interface UsageLoading {
  readonly partial: boolean;
  readonly everyProvider: boolean;
  readonly providers: ReadonlySet<UsageProviderKind>;
}

export const figureClass = (loading: boolean) =>
  loading ? "transition-opacity opacity-40 delay-150" : "transition-opacity";

/** apps/web's ProviderMark: the provider's brand icon. */
export const ProviderMark = <M>(h: Html.H<M>, provider: UsageProviderKind, size: number) =>
  ProviderIcon(h, {
    driver: PROVIDER_PRESENTATION[provider].driver,
    displayName: PROVIDER_PRESENTATION[provider].label,
    size,
  });

/** apps/web's segmented toggles: `px-2.5` and `text-sm` from `sm` up, which src/ui's xs lacks. */
export const SEGMENTED_CLASS =
  "contents [&_[data-slot=toggle]]:px-2.5 sm:[&_[data-slot=toggle]]:text-sm";

/** apps/web's SpeedPremium: the premium paid for fast modes. */
export const SpeedPremium = <M>(h: Html.H<M>, m: Messages, premium: string) =>
  h.span.class("text-xs text-muted-foreground").children(
    interleave(m(msg`Premium ${{ premium: part("premium") }}`), {
      premium: h.span.key("premium").class("text-foreground tabular-nums").children(premium),
    }),
  );

export const ShareBar = <M>(
  h: Html.H<M>,
  m: Messages,
  options: {
    readonly label: string;
    readonly segments: ReadonlyArray<ShareSegment>;
    readonly format: (value: number) => string;
    readonly locale: string | undefined;
    /** apps/web's SpeedPremium aside, as a formatted amount. */
    readonly premium?: string | undefined;
  },
) => {
  const visible = options.segments.filter((segment) => segment.value > 0);
  const total = visible.reduce((sum, segment) => sum + segment.value, 0);
  if (total <= 0) return null;
  const share = (value: number) => formatPercent(value / total, undefined, options.locale);
  return h.div.class("flex min-w-0 flex-col gap-2.5").children(
    h.div
      .class("flex items-baseline justify-between gap-3")
      .children(
        h.h3.class("text-sm font-medium text-foreground").children(options.label),
        options.premium === undefined ? null : SpeedPremium(h, m, options.premium),
      ),
    // The legend below carries every figure; the bar's tooltips are pointer-only.
    h.div
      .attr("aria-hidden", "true")
      .class("flex h-2 gap-0.5")
      .children(
        visible.map((segment, index) =>
          Tooltip.Trigger(h, {
            key: `share:${options.label}:${segment.label}`,
            label: `${m(segment.label)} · ${options.format(segment.value)} · ${share(segment.value)}`,
            render: (trigger) =>
              // The kit's trigger takes only a <button>; this one stays out of the tab order.
              trigger(h.button)
                .attr("type", "button")
                .attr("tabindex", "-1")
                // Grow by percent share: flex-grow values summing under 1 leave part of the track empty.
                .attr(
                  "style",
                  `flex:${(segment.value / total) * 100} 1 0;background-color:${segment.color}`,
                )
                // Each sits alone in the tooltip's wrapper, so `first:` and `last:` can't see the row.
                .class(
                  "h-full min-w-1 cursor-default rounded-xs",
                  index === 0 ? "rounded-l-full" : "",
                  index === visible.length - 1 ? "rounded-r-full" : "",
                ),
          }),
        ),
      ),
    h.ul
      .attr("aria-label", options.label)
      .class("flex flex-wrap gap-x-4 gap-y-1 text-xs")
      .children(
        visible.map((segment) =>
          h.li
            .key(segment.label)
            .class("flex items-center gap-1.5")
            .children(
              h.span
                .attr("aria-hidden", "true")
                .attr("style", `background-color:${segment.color}`)
                .class("size-2 rounded-xs"),
              h.span.class("text-muted-foreground").children(m(segment.label)),
              " ",
              h.span.class("text-foreground tabular-nums").children(options.format(segment.value)),
              h.span.class("sr-only").children(`, ${share(segment.value)}`),
            ),
        ),
      ),
  );
};

const sessionsLabel = (m: Messages, count: number, locale: string | undefined) =>
  m(
    msg`${plural({ count }, { one: gtPart`${{ formatted: formatCount(count, locale) }} session`, other: gtPart`${{ formatted: formatCount(count, locale) }} sessions` })}`,
  );

const totalLabels = (m: Messages) => [
  m(msg("Processed tokens")),
  m(msg("Cached input")),
  m(msg("Uncached input")),
  m(msg({ context: "output tokens" })`Output`),
  m(msg("Cache savings")),
];

const Metric = (h: H, label: string, value: string, loading: boolean) =>
  h.div
    .key(label)
    .class("flex min-w-0 flex-col gap-0.5")
    .children(
      h.dt.class("text-xs text-muted-foreground").children(label),
      h.dd
        .class("text-base font-medium text-foreground tabular-nums", figureClass(loading))
        .children(value),
    );

export interface UsageOverviewOptions {
  readonly m: Messages;
  readonly locale: string | undefined;
  readonly hour12: boolean;
  readonly data: MergedUsage;
  readonly input: UsageSummaryInput;
  readonly metric: "cost" | "tokens";
  readonly breakdown: "model" | "time";
  readonly hidden: ReadonlySet<string>;
  readonly loading: UsageLoading;
  readonly sourceMessages: ReadonlyArray<string>;
  readonly showChatGptSharing: boolean;
}

export const UsageOverview = (h: H, options: UsageOverviewOptions) => {
  const { m, locale, data, input, metric, loading } = options;
  const usd = (value: number) => formatUsd(value, locale);
  const hourly = input.resolution === "hour";
  const loadingProviders = new Set(
    PROVIDER_ORDER.filter((provider) => loading.everyProvider || loading.providers.has(provider)),
  );
  const totalsByProvider = new Map(data.providers.map((entry) => [entry.provider, entry]));
  const providersWithData = new Set(
    data.providers
      .filter((entry) => entry.totalTokens > 0 || entry.costUsd > 0)
      .map((entry) => entry.provider),
  );
  const active = PROVIDER_ORDER.filter(
    (provider) => providersWithData.has(provider) || loading.providers.has(provider),
  );
  const field = metric === "cost" ? "costUsd" : "totalTokens";
  const ranked = active.toSorted(
    (left, right) =>
      (totalsByProvider.get(right)?.[field] ?? 0) - (totalsByProvider.get(left)?.[field] ?? 0),
  );
  const models =
    options.breakdown === "model" && metric === "tokens"
      ? sortModelsByTokens(data.models)
      : data.models;
  const peak = models.reduce(
    (best, entry) => Math.max(best, metric === "tokens" ? entry.totalTokens : entry.costUsd),
    0,
  );
  const periods: ReadonlyArray<DailyTotals | HourlyTotals> = (
    hourly ? data.hourly : data.daily
  ).toReversed();

  return h.div
    .attr("aria-busy", loading.partial ? "true" : "false")
    .class("flex flex-col gap-6")
    .children(
      options.sourceMessages.map((message) =>
        h.p.key(message).class("mb-4 text-sm text-muted-foreground").children(message),
      ),
      h.section.class("grid gap-6 lg:grid-cols-[minmax(0,18rem)_minmax(0,1fr)]").children(
        h.div.class("flex min-w-0 flex-col gap-5").children(
          h.div.class("flex flex-col gap-1").children(
            h.p
              .class(
                "text-4xl font-semibold text-foreground tabular-nums",
                figureClass(loading.partial),
              )
              .children(
                metric === "cost" ? usd(data.costUsd) : formatTokens(data.totalTokens, locale),
              ),
            h.p.class("inline-flex items-center gap-1 text-xs text-muted-foreground").children(
              h.span.children(
                h.span
                  .class(figureClass(loading.partial))
                  .children(sessionsLabel(m, data.sessions, locale)),
                metric === "cost" ? ` · ${m(msg("API estimate"))}` : null,
              ),
              metric === "cost" && data.costQuality.unpricedShare > 0
                ? Tooltip.Trigger(h, {
                    key: "unpriced",
                    label: m(
                      msg`API estimate excludes ${{ share: formatPercent(data.costQuality.unpricedShare, undefined, locale) }} unpriced records.`,
                    ),
                    render: (trigger) =>
                      trigger(h.button)
                        .attr("type", "button")
                        .class(inlineButtonClass({ tone: "muted" }))
                        .attr("aria-label", m(msg("Unpriced usage details")))
                        .children(Icons.info(h, 12)),
                  })
                : null,
            ),
          ),
          options.showChatGptSharing
            ? h.div
                .class("flex items-center justify-between gap-2 text-xs text-muted-foreground")
                .children(
                  h.span.children(m(msg("ChatGPT shared usage"))),
                  LinkButton(h, {
                    href: CHATGPT_USAGE_URL,
                    variant: "ghost-muted",
                    size: "xs",
                  }).children(m(msg("Manage usage")), LucideIcon(h, ExternalLink, { size: 14 })),
                )
            : null,
          ranked.map((provider) => {
            const totals = totalsByProvider.get(provider);
            const share = metric === "cost" ? (totals?.costShare ?? 0) : (totals?.tokenShare ?? 0);
            const providerLoading = loadingProviders.has(provider);
            const awaitingData = providerLoading && !providersWithData.has(provider);
            return h.div
              .key(provider)
              .class("flex flex-col gap-1")
              .children(
                h.dl
                  .class("flex items-baseline justify-between gap-4")
                  .children(
                    h.dt
                      .class("flex min-w-0 items-center gap-2 text-sm text-foreground")
                      .children(
                        h.span
                          .attr("aria-hidden", "true")
                          .attr(
                            "style",
                            `background-color:${PROVIDER_PRESENTATION[provider].color}`,
                          )
                          .class("size-2 shrink-0 rounded-full"),
                        ProviderMark(h, provider, 16),
                        h.span
                          .class("flex min-w-0 items-baseline gap-1.5")
                          .children(
                            h.span
                              .class("truncate")
                              .children(PROVIDER_PRESENTATION[provider].label),
                            h.span
                              .class(
                                "shrink-0 text-2xs whitespace-nowrap text-muted-foreground tabular-nums",
                                figureClass(providerLoading),
                                awaitingData ? "invisible" : "",
                              )
                              .children(sessionsLabel(m, totals?.sessions ?? 0, locale)),
                          ),
                      ),
                    h.dd
                      .class(
                        "shrink-0 text-sm font-medium text-foreground tabular-nums",
                        figureClass(providerLoading),
                      )
                      .children(
                        awaitingData
                          ? "-"
                          : metric === "cost"
                            ? usd(totals?.costUsd ?? 0)
                            : formatTokens(totals?.totalTokens ?? 0, locale),
                      ),
                  ),
                h.p
                  .class(
                    "text-xs text-muted-foreground",
                    figureClass(providerLoading),
                    awaitingData ? "invisible" : "",
                  )
                  .children(
                    metric === "cost"
                      ? m(
                          msg`${{ share: formatPercent(share, undefined, locale) }} of cost · ${{ tokens: formatTokens(totals?.totalTokens ?? 0, locale) }} ${plural({ n: Math.round(totals?.totalTokens ?? 0) }, { one: "token", other: "tokens" })}`,
                        )
                      : m(
                          msg`${{ share: formatPercent(share, undefined, locale) }} of tokens · ${{ cost: usd(totals?.costUsd ?? 0) }}`,
                        ),
                  ),
              );
          }),
        ),
        h.div.class("flex min-w-0 flex-col gap-3").children(
          h.h2
            .class("text-sm font-medium text-foreground")
            .children(
              hourly
                ? metric === "tokens"
                  ? m(msg("Hourly processed tokens"))
                  : m(msg("Hourly cost"))
                : metric === "tokens"
                  ? m(msg("Daily processed tokens"))
                  : m(msg("Daily cost")),
            ),
          UsageProviderChart(h, {
            props: {
              providers: active,
              loadingProviders: active.filter((provider) => loadingProviders.has(provider)),
              periods: windowChartPeriods(input, data, metric, {
                hour12: options.hour12,
                locale,
                m,
              }),
              metric,
              hourly,
            },
          }),
        ),
      ),
      h.section
        .class("flex flex-col gap-2")
        .children(
          h.h2.class("text-sm font-medium text-foreground").children(m(msg("Totals"))),
          h.dl
            .class("grid grid-cols-2 gap-x-6 gap-y-4 py-1 md:grid-cols-5")
            .children(
              totalLabels(m).map((label, index) =>
                Metric(
                  h,
                  label,
                  [
                    formatTokens(data.totalTokens, locale),
                    formatTokens(data.cachedInputTokens, locale),
                    formatTokens(data.uncachedInputTokens, locale),
                    formatTokens(data.outputTokens, locale),
                    formatCacheSavings(data.costQuality, m, locale ?? DEFAULT_LOCALE),
                  ][index] ?? "",
                  loading.partial,
                ),
              ),
            ),
        ),
      data.totalTokens > 0
        ? h.section
            .class("grid gap-x-12 gap-y-8 lg:grid-cols-2", figureClass(loading.partial))
            .children(
              metric === "tokens"
                ? ShareBar(h, m, {
                    label: m(msg("Tokens by type")),
                    segments: tokenTypeSegments(data),
                    format: (value: number) => formatTokens(value, locale),
                    locale,
                  })
                : ShareBar(h, m, {
                    label: m(msg("Cost by type")),
                    segments: costTypeSegments(data.categoryCost),
                    format: usd,
                    locale,
                  }),
              metric === "cost" && data.speedCost.fast + data.speedCost.ultrafast > 0
                ? ShareBar(h, m, {
                    label: m(msg("Cost by speed")),
                    segments: speedCostSegments(data.speedCost),
                    format: usd,
                    locale,
                    premium: usd(data.speedCost.premium),
                  })
                : null,
            )
        : null,
      h.section.class("flex flex-col gap-3").children(
        h.div.class("flex items-center justify-between gap-3").children(
          h.h2.class("text-sm font-medium text-foreground").children(m(msg("Breakdown"))),
          h.div.class(SEGMENTED_CLASS).children(
            SegmentedControl(h, {
              key: "breakdown",
              label: m(msg("Usage breakdown")),
              value: options.breakdown,
              options: [
                { value: "model", label: m(msg("Model")) },
                { value: "time", label: hourly ? m(msg("Hour")) : m(msg("Day")) },
              ],
              onChange: (breakdown) => UsageMessage.PickedBreakdown({ breakdown }),
            }),
          ),
        ),
        options.breakdown === "model"
          ? ModelTable(h, { m, locale, usd, models, peak, metric, loadingProviders })
          : TimeTable(h, {
              tokens: (value) => formatTokens(value, locale),
              m,
              usd,
              periods,
              active,
              hourly,
              loadingProviders,
              partial: loading.partial,
              formatPeriod: (period) =>
                "hourStart" in period
                  ? formatHourShort(period.hourStart, input.timeZone, options.hour12, locale)
                  : formatDayShort(period.day, locale),
            }),
      ),
    );
};

const ModelTable = (
  h: H,
  options: {
    readonly m: Messages;
    readonly locale: string | undefined;
    readonly usd: (value: number) => string;
    readonly models: MergedUsage["models"];
    readonly peak: number;
    readonly metric: "cost" | "tokens";
    readonly loadingProviders: ReadonlySet<UsageProviderKind>;
  },
) => {
  const { m, locale } = options;
  return h.table.class("w-full text-sm").children(
    h.thead.children(
      h.tr
        .class("border-b border-border text-right text-xs text-muted-foreground")
        .children(
          h.th.class("py-2 pr-3 pl-2 text-left font-normal").children("#"),
          h.th.class("w-full py-2 text-left font-normal").children(m(msg("Model"))),
          h.th.class("py-2 pl-6 font-normal").children(m(msg("Cost"))),
          h.th
            .class("hidden py-2 pl-6 font-normal sm:table-cell")
            .children(m(msg({ context: "column heading, percentage share" })`Share`)),
          h.th.class("py-2 pr-2 pl-6 font-normal").children(m(msg("Tokens"))),
        ),
    ),
    h.tbody.children(
      options.models.length === 0
        ? h.tr.children(
            h.td
              .attr("colspan", "5")
              .class("py-6 text-center text-muted-foreground")
              .children(m(msg("No activity in this window."))),
          )
        : options.models.map((entry, index) => {
            const key = `${entry.provider}:${entry.model}`;
            const value = options.metric === "tokens" ? entry.totalTokens : entry.costUsd;
            const hasBar = value > 0 && options.peak > 0;
            const share = modelShare(entry, options.metric);
            const rowFigures = figureClass(options.loadingProviders.has(entry.provider));
            return h.tr
              .key(key)
              .class(
                "relative border-b border-border/50 text-right whitespace-nowrap text-muted-foreground tabular-nums transition-colors hover:bg-muted/50 has-focus-visible:bg-muted/50",
              )
              .children(
                h.td.class("py-2.5 pr-3 pl-2 text-left text-xs").children(String(index + 1)),
                h.td.class("py-2.5 text-left whitespace-normal").children(
                  PlainButton(h, { onPress: UsageMessage.PressedModel({ key }) })
                    .class(
                      "flex items-center gap-2 text-left text-foreground outline-none after:absolute after:inset-0",
                      hasBar ? "" : "py-1",
                    )
                    .children(ProviderMark(h, entry.provider, 14), entry.model),
                  hasBar
                    ? h.div
                        .attr("aria-hidden", "true")
                        .class("mt-1.5 h-0.5 max-w-48", rowFigures)
                        .children(
                          h.div
                            .attr(
                              "style",
                              `width:max(0.5rem, ${(value / options.peak) * 100}%);background-color:${PROVIDER_PRESENTATION[entry.provider].color}`,
                            )
                            .class("h-full rounded-full"),
                        )
                    : null,
                ),
                h.td
                  .class("py-2.5 pl-6 text-foreground", rowFigures)
                  .children(
                    isModelCostUnknown(entry)
                      ? h.span.class("text-muted-foreground").children(m(msg("Unpriced")))
                      : options.usd(entry.costUsd),
                  ),
                h.td
                  .class("hidden py-2.5 pl-6 sm:table-cell", rowFigures)
                  .children(share === null ? "" : formatPercent(share, undefined, locale)),
                h.td
                  .class("py-2.5 pr-2 pl-6", rowFigures)
                  .children(formatTokens(entry.totalTokens, locale)),
              );
          }),
    ),
  );
};

const TimeTable = (
  h: H,
  options: {
    readonly m: Messages;
    readonly usd: (value: number) => string;
    readonly tokens: (value: number) => string;
    readonly periods: ReadonlyArray<DailyTotals | HourlyTotals>;
    readonly active: ReadonlyArray<UsageProviderKind>;
    readonly hourly: boolean;
    readonly loadingProviders: ReadonlySet<UsageProviderKind>;
    readonly partial: boolean;
    readonly formatPeriod: (period: DailyTotals | HourlyTotals) => string;
  },
) => {
  const { m, active } = options;
  return h.div
    .attr("role", "region")
    .attr("aria-label", m(msg("Usage breakdown by time")))
    .attr("tabindex", "0")
    .class(
      "overflow-x-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
    )
    .children(
      h.table.class("w-full text-sm whitespace-nowrap").children(
        h.colgroup.children(h.col.class("w-2/5")),
        h.thead.children(
          h.tr.class("border-b border-border text-left text-xs text-muted-foreground").children(
            h.th
              .class("py-2 pl-2 font-normal")
              .children(options.hourly ? m(msg("Hour")) : m(msg("Day"))),
            active.map((provider) =>
              h.th
                .key(provider)
                .class("py-2 pl-4 text-right font-normal")
                .children(PROVIDER_PRESENTATION[provider].label),
            ),
            h.th.class("py-2 pl-4 text-right font-normal").children(m(msg("Total"))),
            h.th.class("py-2 pr-2 pl-4 text-right font-normal").children(m(msg("Tokens"))),
          ),
        ),
        h.tbody.children(
          options.periods.length === 0
            ? h.tr.children(
                h.td
                  .attr("colspan", String(active.length + 3))
                  .class("py-6 text-center text-muted-foreground")
                  .children(m(msg("No activity in this window."))),
              )
            : options.periods.map((period) =>
                h.tr
                  .key("hourStart" in period ? period.hourStart : period.day)
                  .class("border-b border-border/50 transition-colors hover:bg-muted/50")
                  .children(
                    h.td.class("py-2 pl-2 text-foreground").children(options.formatPeriod(period)),
                    active.map((provider) =>
                      h.td
                        .key(provider)
                        .class(
                          "py-2 pl-4 text-right text-muted-foreground tabular-nums",
                          figureClass(options.loadingProviders.has(provider)),
                        )
                        .children(options.usd(period.byProvider.get(provider)?.costUsd ?? 0)),
                    ),
                    h.td
                      .class(
                        "py-2 pl-4 text-right text-foreground tabular-nums",
                        figureClass(options.partial),
                      )
                      .children(options.usd(period.costUsd)),
                    h.td
                      .class(
                        "py-2 pr-2 pl-4 text-right text-muted-foreground tabular-nums",
                        figureClass(options.partial),
                      )
                      .children(options.tokens(period.totalTokens)),
                  ),
              ),
        ),
      ),
    );
};

/** apps/web's UsageSkeleton: the overview's shape while the first answer loads. */
export const UsageSkeleton = (h: H, m: Messages) =>
  h.div
    .attr("role", "status")
    .attr("aria-label", m(msg("Loading usage")))
    .class("contents")
    .children(
      h.section.class("grid gap-6 lg:grid-cols-[minmax(0,18rem)_minmax(0,1fr)]").children(
        h.div.class("flex flex-col gap-5").children(
          h.div
            .class("flex flex-col gap-1")
            .children(Skeleton(h).class("h-10 w-36"), Skeleton(h).class("h-4 w-32")),
          PROVIDER_ORDER.map((provider) =>
            h.div
              .key(provider)
              .class("flex flex-col gap-1")
              .children(
                h.div
                  .class("flex min-h-5 items-center justify-between gap-4")
                  .children(
                    h.span
                      .class("flex items-center gap-2")
                      .children(
                        Skeleton(h, { shape: "pill" }).class("size-2 shrink-0"),
                        Skeleton(h, { shape: "pill" }).class("size-4 shrink-0"),
                        Skeleton(h).class("h-3.5 w-20"),
                      ),
                    Skeleton(h).class("h-3.5 w-14"),
                  ),
                Skeleton(h).class("h-4 w-36"),
              ),
          ),
        ),
        h.div
          .class("flex flex-col gap-3")
          .children(
            Skeleton(h).class("h-5 w-24"),
            h.div
              .class("flex flex-col gap-1")
              .children(Skeleton(h).class("ml-16 h-56"), Skeleton(h).class("ml-16 h-4")),
          ),
      ),
      h.section
        .class("flex flex-col gap-2")
        .children(
          h.h2.class("text-sm font-medium text-foreground").children(m(msg("Totals"))),
          h.div
            .class("grid grid-cols-2 gap-x-6 gap-y-4 py-1 md:grid-cols-5")
            .children(
              totalLabels(m).map((label) =>
                h.div
                  .key(label)
                  .class("flex flex-col gap-0.5")
                  .children(
                    h.span.class("text-xs text-muted-foreground").children(label),
                    Skeleton(h).class("h-6 w-16"),
                  ),
              ),
            ),
        ),
      h.section
        .class("grid gap-x-12 gap-y-8 lg:grid-cols-2")
        .children(
          h.div
            .class("flex flex-col gap-2.5")
            .children(
              Skeleton(h).class("h-5 w-28"),
              Skeleton(h).class("h-2"),
              Skeleton(h).class("h-4 w-72"),
            ),
        ),
      h.section
        .class("flex flex-col gap-3")
        .children(
          h.div
            .class("flex items-center justify-between gap-3")
            .children(
              h.h2.class("text-sm font-medium text-foreground").children(m(msg("Breakdown"))),
              Skeleton(h, { shape: "card" }).class("h-7 w-28"),
            ),
          Skeleton(h).class("h-44"),
        ),
    );
