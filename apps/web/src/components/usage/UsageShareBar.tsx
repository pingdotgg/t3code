import { formatPercent } from "@t3tools/shared/usageFormat";
import { useLocale, useMessages, type Msg } from "gt-react";
import type { ReactNode } from "react";
import { cn } from "../../lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export interface ShareSegment {
  readonly label: string | Msg;
  readonly value: number;
  readonly color: string;
}

export function UsageShareBar({
  label,
  segments,
  format,
  aside,
  hideHeader = false,
  hideLegend = false,
  size = "sm",
}: {
  readonly label: string;
  readonly segments: readonly ShareSegment[];
  readonly format: (value: number) => string;
  readonly aside?: ReactNode;
  readonly hideHeader?: boolean;
  readonly hideLegend?: boolean;
  readonly size?: "sm" | "md";
}) {
  const m = useMessages();
  const locale = useLocale();
  const visible = segments.filter((segment) => segment.value > 0);
  const total = visible.reduce((sum, segment) => sum + segment.value, 0);
  if (total <= 0) return null;

  return (
    <div className="flex min-w-0 flex-col gap-2.5">
      {hideHeader ? null : (
        <div className="flex items-baseline justify-between gap-3">
          <h3 className="text-sm font-semibold text-foreground">{label}</h3>
          {aside}
        </div>
      )}
      {/* The legend or adjacent rows carry every figure; the bar's tooltips are pointer-only. */}
      <div
        aria-hidden
        className={cn(
          "flex gap-0.5 overflow-hidden rounded-full bg-muted/60",
          size === "md" ? "h-2.5" : "h-2",
        )}
      >
        {visible.map((segment) => (
          <SharedTooltipTrigger
            key={m(segment.label)}
            render={
              <div
                className="h-full min-w-1 first:rounded-s-full last:rounded-e-full"
                // Grow by percent share: flex-grow values summing under 1 leave part of the track empty.
                style={{
                  flex: `${(segment.value / total) * 100} 1 0`,
                  backgroundColor: segment.color,
                }}
              />
            }
            label={
              <>
                {m(segment.label)} · {format(segment.value)} ·{" "}
                {formatPercent(segment.value / total, undefined, locale)}
              </>
            }
          />
        ))}
      </div>
      {hideLegend ? null : (
        <ul aria-label={label} className="flex flex-wrap gap-x-4 gap-y-1.5 text-xs">
          {visible.map((segment) => (
            <li key={m(segment.label)} className="flex items-center gap-1.5">
              <span
                aria-hidden
                className="size-2 rounded-full"
                style={{ backgroundColor: segment.color }}
              />
              <span className="text-muted-foreground">{m(segment.label)}</span>{" "}
              <span className="font-semibold text-foreground tabular-nums">
                {format(segment.value)}
              </span>
              <span className="sr-only">
                , {formatPercent(segment.value / total, undefined, locale)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
