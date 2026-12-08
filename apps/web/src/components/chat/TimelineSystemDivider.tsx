import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";

export function TimelineSystemDivider(props: {
  readonly label: string;
  readonly detail?: ReactNode | null;
  readonly tone?: "neutral" | "danger";
  readonly icon?: LucideIcon;
  readonly showDetailSeparator?: boolean;
  readonly wrapDetail?: boolean;
  readonly actionLabel?: string;
  readonly onAction?: () => void;
  /** A visible action after the text, which keeps the divider's text as its accessible name. */
  readonly trailingAction?: { readonly label: string; readonly onClick: () => void };
}) {
  const Icon = props.icon;
  const content = (
    <>
      <span
        className={cn(
          "inline-flex items-baseline gap-1.5 align-baseline font-medium",
          props.wrapDetail && "shrink-0 whitespace-nowrap",
        )}
      >
        {Icon ? <Icon className="size-3 shrink-0 self-center" /> : null}
        {props.label}
      </span>
      {props.detail ? (
        <span
          className={cn(
            "min-w-0 opacity-70",
            props.wrapDetail ? "ml-1.5 wrap-anywhere" : "inline-flex items-center",
            typeof props.detail === "string" &&
              (props.wrapDetail ? "whitespace-pre-wrap" : "max-w-80 truncate"),
          )}
        >
          {props.showDetailSeparator === false ? null : "·\u00a0"}
          {props.detail}
        </span>
      ) : null}
    </>
  );

  return (
    <div
      className={cn(
        "flex min-w-0 items-center gap-2 py-2 text-2xs text-muted-foreground",
        props.tone === "danger" && "text-destructive",
      )}
    >
      <span aria-hidden="true" className="h-px flex-1 bg-border/70" />
      {props.onAction ? (
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              aria-label={props.actionLabel}
              onClick={props.onAction}
              className={cn(
                "min-w-0 cursor-pointer rounded-full border border-border/70 bg-background px-2.5 py-1 transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
                props.wrapDetail ? "text-center" : "flex items-center gap-1.5",
              )}
            />
          }
          label={props.actionLabel}
        >
          {content}
        </SharedTooltipTrigger>
      ) : (
        <span
          className={cn(
            "min-w-0 rounded-full px-2 py-1",
            props.wrapDetail ? "text-center" : "flex flex-wrap items-center justify-center gap-1.5",
          )}
        >
          {content}
          {props.trailingAction ? (
            <button
              type="button"
              onClick={props.trailingAction.onClick}
              className="ml-1.5 shrink-0 cursor-pointer rounded-full border border-border/70 bg-background px-2 py-0.5 font-medium transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
            >
              {props.trailingAction.label}
            </button>
          ) : null}
        </span>
      )}
      <span aria-hidden="true" className="h-px flex-1 bg-border/70" />
    </div>
  );
}
