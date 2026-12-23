import { useGT, useMessages } from "gt-react";
import type { EnvironmentId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { ChevronDownIcon, type LucideIcon } from "lucide-react";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { formatChatTimestampTooltip, formatDayAwareTimestamp } from "../../timestampFormat";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";

export function useScheduledTaskTitle(
  environmentId: EnvironmentId,
  scheduledTaskId: ScheduledTaskId | undefined,
): string | undefined {
  const tasksQuery = useEnvironmentQuery(
    scheduledTaskId ? serverEnvironment.scheduledTasksLive({ environmentId, input: {} }) : null,
  );
  return tasksQuery.data?.tasks.find((task) => task.id === scheduledTaskId)?.title;
}

export function FoldedMessageHeader(props: {
  icon: LucideIcon;
  label: string;
  /** A generic label (not a thread title) never truncates, whatever its length in the UI language. */
  fitLabel?: boolean;
  summary: string;
  expanded: boolean;
  onToggle: () => void;
  /** Opens what `label` names, which then is a link beside the toggle instead of part of it. */
  onOpenLabel?: (() => void) | undefined;
}) {
  const gt = useGT();
  const Icon = props.icon;
  const icon = <Icon className="size-4 shrink-0 stroke-2 text-muted-foreground" />;
  const labelClassName = cn(
    "shrink-0 text-muted-foreground",
    props.fitLabel !== true && "max-w-1/2 truncate",
  );
  const labelDirection = props.fitLabel === true ? undefined : textDirection(props.label);
  const toggle = (
    <button
      type="button"
      aria-expanded={props.expanded}
      // A message of attachments alone has no summary, and its label is then a link beside this.
      aria-label={props.onOpenLabel && !props.summary ? props.label : undefined}
      data-scroll-anchor-ignore
      onClick={props.onToggle}
      className={cn(
        "flex min-w-0 items-center gap-1.5 rounded-2xl py-2 pr-3 text-left text-sm focus-visible:outline-2 focus-visible:outline-ring",
        // Beside a link, it still takes clicks anywhere else on the row.
        props.onOpenLabel ? "flex-1 before:absolute before:inset-0" : "w-full pl-3",
      )}
    >
      {props.onOpenLabel ? null : (
        <>
          {icon}
          <span className={labelClassName} dir={labelDirection}>
            {props.label}
          </span>
        </>
      )}
      {/* Mentioned macOS paths can be NFD; compose them like the chips in the body. */}
      <span className="min-w-0 flex-1 truncate" dir={textDirection(props.summary)}>
        {props.summary.normalize("NFC")}
      </span>
      <ChevronDownIcon
        className={cn(
          "size-3.5 shrink-0 text-muted-foreground transition-transform",
          props.expanded && "rotate-180",
        )}
      />
    </button>
  );
  if (!props.onOpenLabel) return toggle;
  return (
    <div className="relative flex w-full min-w-0 items-center gap-1.5 pl-3 text-sm">
      {icon}
      <SharedTooltipTrigger
        render={
          <button
            type="button"
            onClick={props.onOpenLabel}
            className={cn(
              labelClassName,
              "relative z-1 cursor-pointer rounded-sm underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring",
            )}
            dir={labelDirection}
          />
        }
        label={gt`Open thread ${{ title: props.label }}`}
      >
        {props.label}
      </SharedTooltipTrigger>
      {toggle}
    </div>
  );
}

export function TimelineRowTimestamp({
  createdAt,
  timestampFormat,
  className,
  alwaysVisible = false,
}: {
  createdAt: string;
  timestampFormat: TimestampFormat;
  className?: string;
  alwaysVisible?: boolean;
}) {
  const m = useMessages();
  return (
    <SharedTooltipTrigger
      holdPositionOnExit={!alwaysVisible}
      render={
        <span
          className={cn(
            "pointer-events-none absolute me-1 shrink-0 whitespace-nowrap rounded-md text-muted-foreground text-xs tabular-nums opacity-0 group-hover/timeline-row:pointer-events-auto group-hover/timeline-row:static group-hover/timeline-row:opacity-100 group-focus-within/timeline-row:pointer-events-auto group-focus-within/timeline-row:static group-focus-within/timeline-row:opacity-100",
            alwaysVisible && "pointer-events-auto static opacity-100",
            className,
          )}
        />
      }
      label={formatChatTimestampTooltip(createdAt, timestampFormat, m)}
    >
      {formatDayAwareTimestamp(createdAt, timestampFormat, undefined, undefined, m)}
    </SharedTooltipTrigger>
  );
}
