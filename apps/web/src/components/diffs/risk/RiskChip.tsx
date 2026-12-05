import { T } from "gt-react";

import { cn } from "~/lib/utils";
import type { RiskLevel } from "./riskSignals";

export function riskChipClass(level: RiskLevel): string {
  switch (level) {
    case "high":
      return "border-destructive/40 bg-destructive/10 text-destructive";
    case "medium":
      return "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300";
    case "low":
      return "border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300";
    case "none":
      return "border-border bg-muted/40 text-muted-foreground";
  }
}

function RiskChipLabel({ level }: { readonly level: RiskLevel }) {
  switch (level) {
    case "high":
      return <T>High</T>;
    case "medium":
      return <T>Medium</T>;
    case "low":
      return <T>Low</T>;
    case "none":
      return <T>Clear</T>;
  }
}

export function RiskChip({
  level,
  className,
}: {
  readonly level: RiskLevel;
  readonly className?: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center rounded border px-1.5 py-0.5 text-[10px] font-medium leading-none",
        riskChipClass(level),
        className,
      )}
    >
      <RiskChipLabel level={level} />
    </span>
  );
}
