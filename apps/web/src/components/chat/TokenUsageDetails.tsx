import {
  type ContextWindowSnapshot,
  formatContextWindowTokens,
  formatPercentage,
} from "~/lib/contextWindow";
import { useFormattingLocale } from "../../i18n/I18nProvider";

function lastTurnSummary(usage: ContextWindowSnapshot, locale: string | undefined): string | null {
  const lastInputTokens = usage.lastInputTokens ?? null;
  const lastCachedInputTokens = usage.lastCachedInputTokens ?? null;
  const lastOutputTokens = usage.lastOutputTokens ?? null;
  const parts: string[] = [];
  if (lastInputTokens !== null) {
    const cached =
      lastCachedInputTokens !== null && lastCachedInputTokens > 0
        ? ` (${formatContextWindowTokens(lastCachedInputTokens, locale)} cached)`
        : "";
    parts.push(`${formatContextWindowTokens(lastInputTokens, locale)} in${cached}`);
  }
  if (lastOutputTokens !== null) {
    parts.push(`${formatContextWindowTokens(lastOutputTokens, locale)} out`);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function TokenUsageDetails(props: { usage: ContextWindowSnapshot; heading: string }) {
  const { usage, heading } = props;
  const usedPercentage = formatPercentage(usage.usedPercentage);
  const maxTokens = usage.maxTokens ?? null;
  const totalTokens = usage.threadTotalTokens;
  const locale = useFormattingLocale();
  const lastTurn = lastTurnSummary(usage, locale);

  return (
    <div className="space-y-1.5 leading-tight">
      <div className="text-2xs font-medium uppercase tracking-wider text-muted-foreground">
        {heading}
      </div>
      {maxTokens !== null && usedPercentage ? (
        <div className="whitespace-nowrap text-xs font-medium text-foreground">
          <span>{usedPercentage}</span>
          <span className="mx-1">⋅</span>
          <span>{formatContextWindowTokens(usage.usedTokens, locale)}</span>
          <span>/</span>
          <span>{formatContextWindowTokens(maxTokens, locale)} context used</span>
        </div>
      ) : (
        <div className="text-xs font-medium text-foreground">
          {formatContextWindowTokens(usage.usedTokens, locale)} tokens in context
        </div>
      )}
      {totalTokens > usage.usedTokens ? (
        <div className="text-xs text-muted-foreground">
          Total processed: {formatContextWindowTokens(totalTokens, locale)} tokens
        </div>
      ) : null}
      {lastTurn ? <div className="text-xs text-muted-foreground">Last turn: {lastTurn}</div> : null}
      {usage.compactsAutomatically ? (
        <div className="text-xs text-muted-foreground">
          Automatically compacts its context when needed.
        </div>
      ) : null}
    </div>
  );
}
