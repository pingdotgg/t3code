import type * as Html from "effect/ui/html/Html";
import {
  mergeAnsweredUsage,
  type EnvironmentUsageStatus,
} from "@t3tools/client-runtime/state/usage-selection";
import type { UsageSummaryInput } from "@t3tools/contracts/usage";
import { formatPercent, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { isModelCostUnknown, type ModelTotals } from "@t3tools/shared/usageMerge";
import { msg, plural, part as gtPart } from "gt-i18n";
import type { M } from "gt-i18n";

import { Button, Dialog } from "../../ui/index.ts";
import { UsageMessage } from "../../domain/usage/usageModel.ts";
import { ProviderMark, ShareBar } from "./UsageOverview.ts";
import {
  cacheHitRate,
  costPerMillionTokens,
  costTypeSegments,
  PROVIDER_PRESENTATION,
  speedCostSegments,
  tokenTypeSegments,
} from "./usagePresentation.ts";
import { UsageProviderChart, windowChartPeriods } from "./UsageProviderChart.ts";

/** apps/web's UsageModelDialog: one model's figures, its trend and where its cost went. */
export const UsageModelDialog = (
  h: Html.H<UsageMessage>,
  options: {
    readonly m: M;
    readonly locale: string | undefined;
    readonly hour12: boolean;
    readonly model: ModelTotals;
    readonly statuses: ReadonlyArray<EnvironmentUsageStatus>;
    readonly metric: "cost" | "tokens";
    readonly input: UsageSummaryInput;
  },
) => {
  const { m, locale, model } = options;
  const usd = (value: number) => formatUsd(value, locale);
  const usage = mergeAnsweredUsage(
    options.statuses,
    (bucket) => bucket.provider === model.provider && bucket.model === model.model,
  );
  const presentation = PROVIDER_PRESENTATION[model.provider];
  const costUnknown = isModelCostUnknown(model);
  const hitRate = cacheHitRate(model);
  const perMillion = costPerMillionTokens(model);
  const chartMetric = costUnknown ? "tokens" : options.metric;
  const stats = [
    { label: m(msg("Cost")), value: costUnknown ? m(msg("Unpriced")) : usd(model.costUsd) },
    { label: m(msg("Tokens")), value: formatTokens(model.totalTokens, locale) },
    perMillion === null ? null : { label: m(msg("Per 1M tokens")), value: usd(perMillion) },
    hitRate === null
      ? null
      : { label: m(msg("Cache hit")), value: formatPercent(hitRate, undefined, locale) },
  ].filter((stat) => stat !== null);
  return Dialog.Root(h, {
    key: "model",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => UsageMessage.RequestedCloseModelDialog() }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        size: "3xl",
        resolve: m,
        children: [
          Dialog.Header(h).children(
            h.div
              .class("flex items-center gap-2")
              .children(
                ProviderMark(h, model.provider, 20),
                Dialog.Title(h, dialog).children(model.model),
              ),
            Dialog.Description(h, dialog).children(
              presentation.label,
              costUnknown
                ? ""
                : ` · ${m(msg`${{ share: formatPercent(model.costShare, undefined, locale) }} of cost`)}`,
            ),
          ),
          Dialog.Panel(h).children(
            h.div.class("flex flex-col gap-8").children(
              h.dl
                .class("grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-4")
                .children(
                  stats.map((stat) =>
                    h.div
                      .key(stat.label)
                      .class("flex min-w-0 flex-col gap-0.5")
                      .children(
                        h.dt.class("text-xs text-muted-foreground").children(stat.label),
                        h.dd.class("text-2xl font-semibold text-foreground").children(stat.value),
                      ),
                  ),
                ),
              // Unpriced cost is unknown, not zero, so its trend shows tokens.
              UsageProviderChart(h, {
                key: "model",
                props: {
                  providers: [model.provider],
                  loadingProviders: [],
                  periods: windowChartPeriods(options.input, usage, chartMetric, {
                    hour12: options.hour12,
                    locale,
                    m,
                  }),
                  metric: chartMetric,
                  hourly: options.input.resolution === "hour",
                },
              }),
              h.div.class("grid gap-x-10 gap-y-8 sm:grid-cols-2").children(
                costUnknown
                  ? null
                  : ShareBar(h, m, {
                      label: m(msg("Cost by type")),
                      segments: costTypeSegments(usage.categoryCost),
                      format: usd,
                      locale,
                    }),
                ShareBar(h, m, {
                  label: m(msg("Tokens by type")),
                  segments: tokenTypeSegments(model.tokens),
                  format: (value: number) => formatTokens(value, locale),
                  locale,
                }),
                usage.speedCost.fast + usage.speedCost.ultrafast > 0
                  ? ShareBar(h, m, {
                      label: m(msg("Cost by speed")),
                      segments: speedCostSegments(usage.speedCost),
                      format: usd,
                      locale,
                      premium: usd(usage.speedCost.premium),
                    })
                  : null,
              ),
            ),
          ),
          model.unpricedTokens > 0
            ? Dialog.Footer(h, { variant: "bare", justify: "between" })
                .class("items-center")
                .children(
                  h.span
                    .class("text-xs text-muted-foreground")
                    .children(
                      m(
                        msg`${plural({ n: Math.round(model.unpricedTokens) }, { one: gtPart`${{ tokens: formatTokens(model.unpricedTokens, locale) }} token has no known price`, other: gtPart`${{ tokens: formatTokens(model.unpricedTokens, locale) }} tokens have no known price` })}`,
                      ),
                    ),
                  Button(h, {
                    onPress: UsageMessage.PressedSetModelPrice({ model: model.model }),
                  }).children(m(msg("Set price"))),
                )
            : null,
        ],
      }),
  });
};
