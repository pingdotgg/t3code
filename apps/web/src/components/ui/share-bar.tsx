import { formatPercent } from "@t3tools/shared/usageFormat";
import { cva, type VariantProps } from "class-variance-authority";
import { useLocale } from "gt-react";

import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "./shared-tooltip";

const shareBarTrackVariants = cva("flex gap-0.5", {
  variants: {
    size: {
      default: "h-2",
      lg: "h-2.5",
    },
  },
  defaultVariants: { size: "default" },
});

const shareBarLegendVariants = cva("text-xs", {
  variants: {
    legend: {
      inline: "flex flex-wrap gap-x-4 gap-y-1",
      // Aligns figures in two columns, for legends too long to wrap cleanly.
      columns: "grid grid-cols-1 gap-x-8 gap-y-1 sm:grid-cols-2",
    },
  },
  defaultVariants: { legend: "inline" },
});

interface ShareBarSegment {
  readonly key: string;
  readonly label: string;
  readonly value: number;
  readonly color: string;
}

type ShareBarProps = Omit<React.ComponentProps<"div">, "children"> &
  VariantProps<typeof shareBarTrackVariants> &
  VariantProps<typeof shareBarLegendVariants> & {
    /** Names the legend for assistive technology. */
    readonly label: string;
    readonly segments: readonly ShareBarSegment[];
    readonly format: (value: number) => string;
  };

/**
 * Parts of a whole as one bar over a legend, in the same order. The legend carries every figure,
 * zeros included; the bar draws only positive parts and its tooltips are pointer-only.
 */
function ShareBar({ className, label, segments, format, size, legend, ...props }: ShareBarProps) {
  const locale = useLocale();
  const visible = segments.filter((segment) => segment.value > 0);
  const total = visible.reduce((sum, segment) => sum + segment.value, 0);
  if (total <= 0) return null;
  const columns = legend === "columns";

  return (
    <div
      className={cn("flex min-w-0 flex-col gap-2.5", className)}
      data-slot="share-bar"
      {...props}
    >
      <div aria-hidden className={shareBarTrackVariants({ size })}>
        {visible.map((segment) => (
          <SharedTooltipTrigger
            key={segment.key}
            render={
              <div
                className="h-full min-w-1 rounded-xs first:rounded-l-full last:rounded-r-full"
                style={{ flex: `${segment.value} 1 0`, backgroundColor: segment.color }}
              />
            }
            label={`${segment.label} · ${format(segment.value)} · ${formatPercent(segment.value / total, undefined, locale)}`}
          />
        ))}
      </div>
      {/* Not a <ul>: chat Markdown styles every list inside it. */}
      <div role="list" aria-label={label} className={shareBarLegendVariants({ legend })}>
        {segments.map((segment) => (
          <div
            key={segment.key}
            role="listitem"
            className={cn("flex items-center", columns ? "min-w-0 gap-2" : "gap-1.5")}
          >
            <span
              aria-hidden
              className="size-2 shrink-0 rounded-xs"
              style={{ backgroundColor: segment.color }}
            />
            <span className={cn("text-muted-foreground", columns && "min-w-0 truncate")}>
              {segment.label}
            </span>{" "}
            <span className={cn("shrink-0 text-foreground tabular-nums", columns && "ms-auto")}>
              {format(segment.value)}
            </span>
            <span
              className={
                columns ? "w-11 shrink-0 text-end text-muted-foreground tabular-nums" : "sr-only"
              }
            >
              {columns ? null : ", "}
              {formatPercent(segment.value / total, undefined, locale)}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

export { ShareBar, type ShareBarSegment };
