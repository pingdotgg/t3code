import { formatPercent } from "@t3tools/shared/usageFormat";
import { useLocale, useMessages, type Msg } from "gt-react";
import { useState, type ReactNode } from "react";
import { cn } from "~/lib/utils";

export interface ShareSegment {
  readonly label: string | Msg;
  readonly value: number;
  readonly color: string;
}

// Shares of the ring's length (pathLength 100); the gap leaves about 2px of surface between slices.
const GAP = 0.8;
const MIN_SLICE = 0.4;

export function UsageShareDonut({
  label,
  segments,
  format,
  aside,
}: {
  readonly label: string;
  readonly segments: readonly ShareSegment[];
  readonly format: (value: number) => string;
  readonly aside?: ReactNode;
}) {
  const m = useMessages();
  const locale = useLocale();
  const [active, setActive] = useState<number | null>(null);
  const visible = segments.filter((segment) => segment.value > 0);
  const total = visible.reduce((sum, segment) => sum + segment.value, 0);
  if (total <= 0) return null;
  const gap = visible.length > 1 ? GAP : 0;
  const slices = visible.map((segment, index) => {
    const before = visible.slice(0, index).reduce((sum, previous) => sum + previous.value, 0);
    const share = segment.value / total;
    return {
      segment,
      share,
      offset: (before / total) * 100,
      length: Math.max(share * 100 - gap, MIN_SLICE),
    };
  });
  const highlight = (index: number) => ({
    onPointerEnter: () => setActive(index),
    onPointerLeave: () => setActive(null),
  });

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="text-sm font-medium text-foreground">{label}</h3>
        {aside}
      </div>
      <div className="flex items-center gap-5">
        {/* The legend carries every figure; the ring's highlight is pointer-only. */}
        <svg viewBox="0 0 100 100" className="size-24 shrink-0 -rotate-90" aria-hidden>
          {slices.map(({ segment, offset, length }, index) => (
            <circle
              key={m(segment.label)}
              cx="50"
              cy="50"
              r="42"
              fill="none"
              stroke={segment.color}
              strokeWidth="14"
              pathLength={100}
              strokeDasharray={`${length} ${100 - length}`}
              strokeDashoffset={-offset}
              className={cn(
                "transition-opacity",
                active !== null && active !== index && "opacity-30",
              )}
              {...highlight(index)}
            />
          ))}
        </svg>
        <ul aria-label={label} className="flex min-w-0 flex-1 flex-col gap-1.5 text-xs">
          {slices.map(({ segment, share }, index) => (
            <li
              key={m(segment.label)}
              className={cn(
                "flex min-w-0 items-center gap-2 transition-opacity",
                active !== null && active !== index && "opacity-50",
              )}
              {...highlight(index)}
            >
              <span
                aria-hidden
                className="size-2 shrink-0 rounded-xs"
                style={{ backgroundColor: segment.color }}
              />
              <span className="min-w-0 flex-1 truncate text-muted-foreground">
                {m(segment.label)}
              </span>
              <span className="shrink-0 text-foreground tabular-nums">{format(segment.value)}</span>
              <span className="w-9 shrink-0 text-end text-muted-foreground tabular-nums">
                {formatPercent(share, undefined, locale)}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
