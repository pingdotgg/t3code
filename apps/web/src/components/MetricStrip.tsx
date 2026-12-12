import type { ReactNode } from "react";

import { cn } from "../lib/utils";

interface Metric {
  readonly label: string;
  /** A node so a loading page can show a skeleton of the value's own height. */
  readonly value: ReactNode;
  readonly hint?: string | undefined;
  readonly valueClassName?: string | undefined;
}

/** A row of key figures. A description list ties each value to its label for assistive tech. */
export function MetricStrip({
  metrics,
  className,
}: {
  readonly metrics: ReadonlyArray<Metric>;
  /** Sets the column counts, which differ with how much room the page gives the strip. */
  readonly className: string;
}) {
  return (
    <dl className={cn("grid gap-x-5 gap-y-4", className)}>
      {metrics.map(({ label, value, hint, valueClassName }) => (
        <div key={label} className="flex min-w-0 flex-col gap-1 border-s-2 border-border/80 ps-3">
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd
            className={cn(
              "break-words text-xl font-semibold tracking-tight tabular-nums text-foreground",
              valueClassName,
            )}
          >
            {value}
          </dd>
          {hint ? <dd className="text-xs text-muted-foreground">{hint}</dd> : null}
        </div>
      ))}
    </dl>
  );
}
