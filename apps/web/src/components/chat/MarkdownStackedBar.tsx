import { formatPercent, formatTokens } from "@t3tools/shared/usageFormat";
import { useGT, useLocale } from "gt-react";

import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { StackedBarSegment } from "./MarkdownStackedBar.logic";

/**
 * A ```stacked-bar fence, drawn like the usage page's share bars. The legend carries every figure,
 * zeros included; the bar's tooltips are pointer-only.
 */
export function MarkdownStackedBar({
  segments,
}: {
  readonly segments: readonly StackedBarSegment[];
}) {
  const gt = useGT();
  const locale = useLocale();
  const total = segments.reduce((sum, segment) => sum + segment.value, 0);
  if (total <= 0) return null;
  const visible = segments.filter((segment) => segment.value > 0);
  const tokens = (value: number) => formatTokens(value, locale);
  const percent = (value: number) => formatPercent(value / total, undefined, locale);

  return (
    <div className="my-3 flex min-w-0 flex-col gap-2.5">
      <div aria-hidden className="flex h-2.5 gap-0.5">
        {visible.map((segment) => (
          <SharedTooltipTrigger
            key={segment.key}
            render={
              <div
                className="h-full min-w-1 rounded-xs first:rounded-l-full last:rounded-r-full"
                style={{
                  flex: `${(segment.value / total) * 100} 1 0`,
                  backgroundColor: segment.color,
                }}
              />
            }
            label={`${segment.label} · ${tokens(segment.value)} · ${percent(segment.value)}`}
          />
        ))}
      </div>
      {/* Not a <ul>: chat Markdown styles every list inside it. */}
      <div
        role="list"
        aria-label={gt`Stacked bar chart`}
        className="grid grid-cols-1 gap-x-8 gap-y-1 text-xs sm:grid-cols-2"
      >
        {segments.map((segment) => (
          <div key={segment.key} role="listitem" className="flex min-w-0 items-center gap-2">
            <span
              aria-hidden
              className="size-2 shrink-0 rounded-xs"
              style={{ backgroundColor: segment.color }}
            />
            <span className="min-w-0 truncate text-muted-foreground">{segment.label}</span>
            <span className="ms-auto shrink-0 text-foreground tabular-nums">
              {tokens(segment.value)}
            </span>
            <span className="w-11 shrink-0 text-end text-muted-foreground tabular-nums">
              {percent(segment.value)}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
