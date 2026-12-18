import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";

export function TimelineSystemDivider(props: {
  readonly label: string;
  readonly detail?: ReactNode | null;
  readonly centerDetail?: boolean;
  readonly tone?: "neutral" | "danger";
  readonly icon?: LucideIcon;
  readonly actionLabel?: string;
  readonly onAction?: () => void;
}) {
  const Icon = props.icon;
  const danger = props.tone === "danger";
  const inlineDetail = props.detail != null && typeof props.detail !== "string";

  const hairlineClassName = cn(
    "h-px min-w-4 flex-1",
    danger ? "bg-destructive/30" : "bg-border/45",
  );
  const pillClassName = cn(
    "group/divider inline-flex max-w-full min-w-0 items-center justify-center gap-1.5 rounded-full border px-3 py-0.5 text-xs font-medium",
    inlineDetail && "flex-wrap",
    danger
      ? "border-destructive/30 bg-destructive/10 text-destructive"
      : "border-border/45 bg-muted/60 text-muted-foreground",
  );

  const content = (
    <>
      {Icon ? (
        <Icon
          aria-hidden="true"
          className={cn(
            "size-3.5 shrink-0",
            danger ? "text-destructive" : "text-icon-muted",
            props.onAction && !danger && "transition-colors group-hover/divider:text-foreground",
          )}
        />
      ) : null}
      <span
        className={cn(
          "flex min-w-0 gap-1.5",
          inlineDetail && "flex-wrap justify-center",
          props.centerDetail || inlineDetail ? "items-center" : "items-baseline",
        )}
      >
        <span className="max-w-full shrink-0">{props.label}</span>
        {props.detail ? (
          <span
            className={cn(
              "min-w-0 font-normal opacity-80",
              inlineDetail ? "inline-flex flex-wrap items-center" : "truncate",
            )}
          >
            {props.detail}
          </span>
        ) : null}
      </span>
    </>
  );

  return (
    <div className="flex min-w-0 items-center gap-3 py-2 select-none">
      <span aria-hidden="true" className={hairlineClassName} />
      {props.onAction ? (
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              aria-label={props.actionLabel}
              onClick={props.onAction}
              className={cn(
                pillClassName,
                "cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
                danger
                  ? "hover:bg-destructive/15"
                  : "hover:border-border/70 hover:bg-muted hover:text-foreground",
              )}
            />
          }
          label={props.actionLabel}
        >
          {content}
        </SharedTooltipTrigger>
      ) : (
        <span className={pillClassName}>{content}</span>
      )}
      <span aria-hidden="true" className={hairlineClassName} />
    </div>
  );
}
