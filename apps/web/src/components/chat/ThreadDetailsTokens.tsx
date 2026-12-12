import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { formatCount, formatPercent, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { useGT } from "gt-react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQueryData } from "../../state/query";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { UsageRow } from "./ThreadDetailsUsage";

/** The thread's own recorded token usage and its cost, priced by the server. */
export function ThreadDetailsTokens({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const cost = useEnvironmentQueryData(
    orchestrationEnvironment.threadUsageCost({ environmentId, input: { threadId } }),
  );
  if (cost === null) return null;
  const { totals, categoryCostUsd: category } = cost;
  const input = totals.uncachedInputTokens + totals.cachedInputTokens + totals.cacheCreationTokens;
  const total = input + totals.outputTokens;
  if (total === 0) return null;

  // A cost that leaves out unpriced models is as much a guess as an estimated one.
  const approximate = cost.estimated || cost.unpricedModels.length > 0;
  const costText =
    cost.costUsd === null ? null : `${approximate ? "~" : ""}${formatUsd(cost.costUsd, locale)}`;
  const tokens = formatTokens(total, locale);
  const lines = (
    [
      [gt`Uncached input`, totals.uncachedInputTokens, category?.input],
      [gt`Cache read`, totals.cachedInputTokens, category?.cacheRead],
      [gt`Cache write`, totals.cacheCreationTokens, category?.cacheWrite],
      [gt({ context: "output tokens" })`Output`, totals.outputTokens, category?.output],
    ] as const
  ).map(([label, count, usd]) => ({
    label,
    count,
    price: usd === undefined ? "" : ` · ${formatUsd(usd, locale)}`,
  }));
  const cacheHit =
    input > 0
      ? gt`Cache hit: ${{ percent: formatPercent(totals.cachedInputTokens / input, 0, locale) }}`
      : null;
  const notes = [
    ...(approximate && cost.costUsd !== null ? [gt`~ Estimated cost`] : []),
    ...(cost.unpricedModels.length > 0
      ? [gt`Unpriced: ${{ models: cost.unpricedModels.join(", ") }}`]
      : []),
    ...(cost.turnsWithoutUsage > 0
      ? [gt`Turns without usage: ${{ count: formatCount(cost.turnsWithoutUsage, locale) }}`]
      : []),
  ];

  return (
    <ThreadDetailsSection
      headingId="thread-details-tokens-heading"
      title={gt`Tokens`}
      showHeading={false}
      data-thread-details-compact-rows
    >
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        <UsageRow
          label={gt`Tokens`}
          fill={null}
          tone={null}
          value={costText === null ? tokens : `${tokens} · ${costText}`}
          description={[
            ...lines.map(
              ({ label, count, price }) => `${label}: ${formatCount(count, locale)}${price}`,
            ),
            ...(cacheHit === null ? [] : [cacheHit]),
            ...notes,
          ]}
          tooltip={
            <>
              <span className="text-foreground">
                {gt`${{ count: formatCount(total, locale) }} tokens`}
              </span>
              <span className="grid grid-cols-[auto_auto] gap-x-3 text-muted-foreground tabular-nums">
                {lines.map(({ label, count, price }) => (
                  <span key={label} className="contents">
                    <span>{label}</span>
                    <span className="text-end">
                      {formatTokens(count, locale)}
                      {price}
                    </span>
                  </span>
                ))}
              </span>
              {cacheHit === null ? null : <span className="text-muted-foreground">{cacheHit}</span>}
              {notes.map((note) => (
                <span key={note} className="text-muted-foreground">
                  {note}
                </span>
              ))}
            </>
          }
        />
      </div>
    </ThreadDetailsSection>
  );
}
