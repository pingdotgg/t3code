import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { formatCount, formatPercent, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { useGT } from "gt-react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQueryData } from "../../state/query";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { UsageRow } from "./ThreadDetailsUsage";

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
  if (total === 0 && cost.turnsWithoutUsage === 0) return null;

  const price = (usd: number) =>
    usd > 0 && usd < 0.01 ? `<${formatUsd(0.01, locale)}` : formatUsd(usd, locale);
  const costText =
    cost.costUsd === null ? "" : ` · ${cost.estimated ? "~" : ""}${price(cost.costUsd)}`;
  const tokens = total > 0 ? formatTokens(total, locale) : gt`Unavailable`;
  const exact = total > 0 ? gt`${{ count: formatCount(total, locale) }} tokens` : tokens;
  const lines = (
    [
      [gt`Uncached input`, totals.uncachedInputTokens, category?.input],
      [gt`Cache read`, totals.cachedInputTokens, category?.cacheRead],
      [gt`Cache write`, totals.cacheCreationTokens, category?.cacheWrite],
      [gt({ context: "output tokens" })`Output`, totals.outputTokens, category?.output],
    ] as const
  )
    .filter(([, count]) => count > 0)
    .map(([label, count, usd]) => ({
      label,
      count: formatCount(count, locale),
      amount: usd === undefined ? "" : price(usd),
    }));
  const notes: string[] = [];
  if (totals.reasoningTokens > 0) {
    notes.push(
      gt`Output includes ${{ count: formatCount(totals.reasoningTokens, locale) }} thinking tokens`,
    );
  }
  if (input > 0) {
    notes.push(
      gt`Cache hit: ${{ percent: formatPercent(totals.cachedInputTokens / input, undefined, locale) }}`,
    );
  }
  if (cost.estimated && cost.costUsd !== null) notes.push(gt`~ Estimated cost`);
  if (cost.unpricedTokens > 0) {
    const unpriced = gt`${{ count: formatCount(cost.unpricedTokens, locale) }} tokens`;
    const models = cost.unpricedModels.length
      ? `${unpriced} (${cost.unpricedModels.join(", ")})`
      : unpriced;
    notes.push(gt`Unpriced: ${{ models }}`);
  }
  if (cost.turnsWithoutUsage > 0) {
    notes.push(gt`Turns without usage: ${{ count: formatCount(cost.turnsWithoutUsage, locale) }}`);
  }

  return (
    <ThreadDetailsSection
      headingId="thread-details-tokens-heading"
      title={gt`Tokens`}
      showHeading={false}
      data-thread-details-compact-rows
    >
      <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] gap-x-3 text-xs">
        <UsageRow
          label={gt`Tokens`}
          fill={null}
          tone={null}
          value={`${tokens}${costText}`}
          ariaValue={`${total > 0 ? formatCount(total, locale) : tokens}${costText}`}
          description={[
            ...lines.map(({ label, count, amount }) => `${label}: ${count} ${amount}`.trimEnd()),
            ...notes,
          ]}
          tooltip={
            <>
              <span className="font-medium text-foreground tabular-nums">
                {exact}
                {costText}
              </span>
              <span className="grid grid-cols-[1fr_auto_auto] gap-x-2 tabular-nums">
                {lines.map(({ label, count, amount }) => (
                  <span key={label} className="contents">
                    <span className="text-muted-foreground">{label}</span>
                    <span className="text-end">{count}</span>
                    <span className="text-end">{amount}</span>
                  </span>
                ))}
              </span>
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
