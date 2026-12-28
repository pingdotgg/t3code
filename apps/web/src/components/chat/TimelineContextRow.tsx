import type { ReactNode } from "react";
import { cn } from "~/lib/utils";
import { TraceSignal } from "./TraceSignal";
import type { TracePattern } from "./TraceSignal.logic";
import { WorkLogRow } from "./WorkLog";

export function ContextArrow() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 14 14"
      className="size-3.5 shrink-0 text-muted-foreground rtl:rotate-180"
      fill="currentColor"
    >
      <path d="M1 6.5h9.6L7.1 3l.7-.7L12.5 7l-4.7 4.7-.7-.7 3.5-3.5H1z" />
    </svg>
  );
}

export function TimelineContextRow({
  pattern = "wait",
  state,
  label,
  detail,
  showDivider = true,
}: {
  pattern?: TracePattern;
  state: "live" | "done" | "failed";
  label: ReactNode;
  detail?: ReactNode;
  showDivider?: boolean;
}) {
  const failed = state === "failed";
  return (
    <div className="py-1">
      <WorkLogRow
        icon={
          <TraceSignal
            pattern={pattern}
            live={state === "live"}
            className={failed ? "text-destructive" : undefined}
          />
        }
        label={
          <span className="flex min-w-0 items-center gap-3">
            <span className="flex min-w-0 flex-wrap items-center gap-x-3">
              <span className={cn("min-w-0", failed && "text-destructive")}>{label}</span>
              {detail}
            </span>
            {showDivider ? (
              <span aria-hidden className="min-w-0 flex-1 border-b border-border/60" />
            ) : null}
          </span>
        }
        wrapLabel
      />
    </div>
  );
}
