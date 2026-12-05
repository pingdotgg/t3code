import {
  type ActivityHeaderSegment,
  type ActivityItem,
  type ActivityKind,
  type ActivityStatus,
  activityTone,
  buildActivityOverview,
  canStopActivity,
  formatActivityElapsed,
} from "./activityOverview.logic";
import { msg, plural, T, useGT, useMessages, type Msg } from "gt-react";
import {
  BotIcon,
  CalendarClockIcon,
  CircleDashedIcon,
  LinkIcon,
  MessageSquareIcon,
  MonitorIcon,
  SquareIcon,
  TerminalIcon,
  type LucideIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import type { MessageResolver } from "~/i18n/messages";
import { tickTextContent } from "~/lib/tickTextContent";
import { cn } from "~/lib/utils";
import { InlineButton } from "../ui/button";

const KIND_ICONS: Record<ActivityKind, LucideIcon> = {
  subagent: BotIcon,
  command: TerminalIcon,
  monitor: MonitorIcon,
  queued_message: MessageSquareIcon,
  scheduled_task: CalendarClockIcon,
  delegate: LinkIcon,
  background_task: CircleDashedIcon,
};

const TONE_CLASSES = {
  info: "text-info",
  warning: "text-warning-foreground",
  muted: "text-muted-foreground",
  success: "text-success",
  error: "text-error",
} as const;

const STATUS_LABELS: Record<ActivityStatus, string | Msg> = {
  running: msg({ context: "running work status" })`running`,
  waiting: msg({ context: "running work status" })`waiting`,
  queued: msg({ context: "running work status" })`queued`,
  scheduled: msg({ context: "running work status" })`scheduled`,
  completed: msg({ context: "running work status" })`completed`,
  failed: msg({ context: "running work status" })`failed`,
  stopped: msg({ context: "running work status" })`stopped`,
  cancelled: msg({ context: "running work status" })`cancelled`,
  idle: msg({ context: "running work status" })`idle`,
};

const KIND_LABELS: Record<ActivityKind, (count: number) => string | Msg> = {
  subagent: (count) => msg`${plural({ count }, { one: "subagent", other: "subagents" })}`,
  command: (count) => msg`${plural({ count }, { one: "command", other: "commands" })}`,
  monitor: (count) => msg`${plural({ count }, { one: "monitor", other: "monitors" })}`,
  queued_message: (count) =>
    msg`${plural({ count }, { one: "queued message", other: "queued messages" })}`,
  scheduled_task: (count) =>
    msg`${plural({ count }, { one: "scheduled task", other: "scheduled tasks" })}`,
  delegate: (count) => msg`${plural({ count }, { one: "delegate", other: "delegates" })}`,
  background_task: (count) =>
    msg`${plural({ count }, { one: "background task", other: "background tasks" })}`,
};

function headerSegmentText(segment: ActivityHeaderSegment, m: MessageResolver): string {
  const label =
    segment.group === "status"
      ? m(STATUS_LABELS[segment.key as ActivityStatus])
      : m(KIND_LABELS[segment.key as ActivityKind](segment.count));
  return m(msg`${{ count: segment.count }} ${{ label: label }}`);
}

function ActivityRowView(props: {
  readonly item: ActivityItem;
  readonly onDetails: (item: ActivityItem) => void;
  readonly onStop: (item: ActivityItem) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const Icon = KIND_ICONS[props.item.kind];
  const tone = TONE_CLASSES[activityTone(props.item.status)];
  const stoppable = canStopActivity(props.item);
  return (
    <li
      className="flex min-w-0 items-center gap-2 rounded-md px-2.5 py-1.5 text-sm"
      data-activity-kind={props.item.kind}
      data-activity-status={props.item.status}
    >
      <Icon aria-hidden className={cn("size-3.5 shrink-0", tone)} />
      <span className="min-w-0 flex-1 truncate" title={props.item.title || undefined}>
        {props.item.title}
      </span>
      <span
        className="shrink-0 text-2xs tabular-nums text-muted-foreground"
        ref={tickTextContent(
          (nowMs) => formatActivityElapsed(props.item, nowMs),
          stoppable,
        )}
      />
      <span className={cn("shrink-0 text-2xs", tone)}>{m(STATUS_LABELS[props.item.status])}</span>
      <InlineButton
        aria-label={gt`Details for ${{ title: props.item.title }}`}
        onClick={() => props.onDetails(props.item)}
      >
        <T>Details</T>
      </InlineButton>
      <InlineButton
        tone="destructive"
        disabled={!stoppable}
        aria-label={gt`Stop ${{ title: props.item.title }}`}
        onClick={() => props.onStop(props.item)}
      >
        <SquareIcon aria-hidden className="size-3 fill-current" />
        <T context="verb, stops background work">Stop</T>
      </InlineButton>
      {props.item.detail ? <span className="sr-only">{props.item.detail}</span> : null}
    </li>
  );
}

/** Presentational only: callers map their sources to ActivityItem and own the actions. */
export function ActivityOverview(props: {
  readonly items: ReadonlyArray<ActivityItem>;
  readonly onDetails: (item: ActivityItem) => void;
  readonly onStop: (item: ActivityItem) => void;
  readonly title?: ReactNode;
  readonly className?: string;
}) {
  const m = useMessages();
  const overview = buildActivityOverview(props.items);
  const header = overview.headerSegments
    .map((segment) => headerSegmentText(segment, m))
    .join(" · ");
  return (
    <section
      className={cn("flex min-w-0 flex-col gap-1", props.className)}
      data-slot="activity-overview"
      aria-label={typeof props.title === "string" ? props.title : undefined}
    >
      <div className="flex items-baseline justify-between gap-3 px-2.5 py-1">
        <h3 className="text-xs font-medium text-muted-foreground">
          {props.title ?? <T>Running work</T>}
        </h3>
        <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">{header}</span>
      </div>
      <ul className="m-0 list-none p-0">
        {overview.active.map((item) => (
          <ActivityRowView
            key={item.id}
            item={item}
            onDetails={props.onDetails}
            onStop={props.onStop}
          />
        ))}
        {overview.active.length === 0 ? (
          <li className="px-2.5 py-1.5 text-2xs text-muted-foreground">
            <T>Nothing running</T>
          </li>
        ) : null}
      </ul>
      {overview.previous.length > 0 ? (
        <div className="flex min-w-0 flex-col">
          <h4 className="px-2.5 py-1 text-2xs font-medium text-muted-foreground">
            <T>Previous</T>
          </h4>
          <ul className="m-0 list-none p-0">
            {overview.previous.map((item) => (
              <ActivityRowView
                key={item.id}
                item={item}
                onDetails={props.onDetails}
                onStop={props.onStop}
              />
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
