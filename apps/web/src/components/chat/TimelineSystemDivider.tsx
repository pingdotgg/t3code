import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { ActivityShimmerOverlay } from "./TimelineRowParts";
import { WorkLogButton, WorkLogRow, WorkLogTarget, WorkLogVerb } from "./WorkLog";

export function TimelineSystemDivider(props: {
  readonly label: string;
  readonly detail?: ReactNode | null;
  readonly tone?: "neutral" | "danger";
  readonly icon?: LucideIcon;
  readonly active?: boolean;
  readonly wrapDetail?: boolean;
  readonly actionLabel?: string;
  readonly onAction?: () => void;
}) {
  const Icon = props.icon;
  const danger = props.tone === "danger";
  const icon = Icon ? (
    <Icon
      aria-hidden
      className={cn(
        "size-3.5 shrink-0 stroke-2",
        danger ? "text-error-foreground" : "text-dim-foreground",
      )}
    />
  ) : undefined;
  const verb = (
    <WorkLogVerb tone={danger ? "error" : "muted"}>
      {props.active ? (
        <span
          ref={observeVisibleAnimation}
          className="relative inline-block overflow-hidden align-top"
        >
          {props.label}
          <ActivityShimmerOverlay>{props.label}</ActivityShimmerOverlay>
        </span>
      ) : (
        props.label
      )}
    </WorkLogVerb>
  );
  const hasInlineDetail = props.detail != null && typeof props.detail !== "string";
  const wrapLabel = props.wrapDetail === true || hasInlineDetail;
  const label = props.wrapDetail ? (
    <span className="block min-w-0 wrap-break-word">
      {verb}
      {props.detail ? (
        <>
          {" "}
          <span
            className={cn(
              "text-body whitespace-pre-wrap wrap-break-word",
              danger ? "text-foreground" : "text-dim-foreground",
            )}
          >
            {props.detail}
          </span>
        </>
      ) : null}
    </span>
  ) : (
    <span className={cn("flex min-w-0 items-baseline gap-1.25", hasInlineDetail && "flex-wrap")}>
      {verb}
      {hasInlineDetail ? (
        <span
          className={cn(
            "inline-flex min-w-0 items-center",
            danger ? "text-foreground" : "text-dim-foreground",
          )}
        >
          {props.detail}
        </span>
      ) : props.detail ? (
        danger ? (
          <span className="min-w-0 truncate text-body text-foreground">{props.detail}</span>
        ) : (
          <WorkLogTarget>{props.detail}</WorkLogTarget>
        )
      ) : null}
    </span>
  );

  return props.onAction ? (
    <SharedTooltipTrigger
      render={
        <WorkLogButton
          aria-label={props.actionLabel}
          onClick={props.onAction}
          icon={icon}
          label={label}
          wrapLabel={wrapLabel}
        />
      }
      label={props.actionLabel}
    />
  ) : (
    <WorkLogRow icon={icon} label={label} wrapLabel={wrapLabel} />
  );
}
