import type { EnvironmentId } from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { msg, useGT, useMessages } from "gt-react";
import { CalendarClockIcon, ChevronRightIcon, ChevronUpIcon } from "lucide-react";
import { useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import type { MessageResolver } from "../../i18n/messages";
import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { formatDayAwareTimestamp, formatShortTimestamp } from "../../timestampFormat";
import type { FloatingBotAutomationRun, FloatingBotBubble } from "./floatingBotTimeline";

/** From the first run to the last. A last run on the first one's day gives its time only. */
function formatRunTimeRange(
  first: string,
  last: string,
  timestampFormat: TimestampFormat,
  resolve: MessageResolver,
): string {
  const start = formatDayAwareTimestamp(first, timestampFormat, undefined, undefined, resolve);
  const sameDay = new Date(first).toDateString() === new Date(last).toDateString();
  const end = sameDay
    ? formatShortTimestamp(last, timestampFormat)
    : formatDayAwareTimestamp(last, timestampFormat, undefined, undefined, resolve);
  if (sameDay && end === formatShortTimestamp(first, timestampFormat)) return start;
  return resolve(msg({ context: "from one time to a later time" })`${{ start }} – ${{ end }}`);
}

/**
 * The scheduled prompts that reached the bot in a row: one light line for a single run, and for
 * more a count that unfolds into the runs.
 */
export function FloatingBotAutomationRow({
  bubble,
  environmentId,
  pane,
}: {
  readonly bubble: Extract<FloatingBotBubble, { readonly kind: "automation" }>;
  readonly environmentId: EnvironmentId;
  /** The feed fills a pane of the main window, at the chat's type size. */
  readonly pane: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const tasks = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
  ).data?.tasks;
  const [expanded, setExpanded] = useState(false);
  const size = pane
    ? { text: "text-xs", pad: "px-3 py-1.5", inset: "px-3", icon: "size-3.5" }
    : { text: "text-3xs", pad: "px-2.5 py-1", inset: "px-2.5", icon: "size-3" };

  const first = bubble.runs[0];
  const last = bubble.runs.at(-1);
  if (first === undefined || last === undefined) return null;

  const titleOf = (run: FloatingBotAutomationRun) =>
    tasks?.find((task) => task.id === run.scheduledTaskId)?.title ?? run.summary;
  const timeOf = (run: FloatingBotAutomationRun) =>
    formatDayAwareTimestamp(run.createdAt, timestampFormat, undefined, undefined, m);

  if (bubble.runs.length === 1) {
    const title = titleOf(first);
    return (
      <div
        data-slot="floating-bot-automation-row"
        data-floating-bubble-id={bubble.id}
        data-floating-glass-rect="bubble"
        data-floating-glass-radius="999"
        className={cn(
          "floating-bot-glass-island inline-flex max-w-full items-center gap-1.5 self-center rounded-full text-muted-foreground",
          size.text,
          size.pad,
        )}
      >
        <CalendarClockIcon aria-hidden className={cn("shrink-0", size.icon)} />
        <span className="truncate">{gt`Triggered automation "${{ title }}"`}</span>
        <time dateTime={first.createdAt} className="shrink-0 font-mono tabular-nums opacity-70">
          {timeOf(first)}
        </time>
      </div>
    );
  }

  return (
    <div
      data-slot="floating-bot-automation-row"
      data-floating-bubble-id={bubble.id}
      data-floating-glass-rect="bubble"
      data-floating-glass-radius={pane ? "16" : "12"}
      className={cn(
        "floating-bot-glass-island max-w-full self-center text-muted-foreground",
        // Folded, the row is as round as the single run's line.
        pane ? "rounded-2xl" : "rounded-xl",
        size.text,
      )}
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
        className={cn(
          "flex w-full cursor-pointer items-center gap-1.5 rounded-[inherit] whitespace-nowrap transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring",
          size.pad,
        )}
      >
        <CalendarClockIcon aria-hidden className={cn("shrink-0", size.icon)} />
        <span className="truncate">{gt`Automation triggered`}</span>
        <span className="font-medium tabular-nums">×{bubble.runs.length}</span>
        <span className="font-mono tabular-nums opacity-70">
          {formatRunTimeRange(first.createdAt, last.createdAt, timestampFormat, m)}
        </span>
        <ChevronRightIcon
          aria-hidden
          className={cn(
            "shrink-0 transition-transform duration-200 ease-out motion-reduce:transition-none",
            size.icon,
            expanded && "rotate-90",
          )}
        />
      </button>
      <div
        className={cn(
          "grid transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none",
          expanded ? "grid-rows-[1fr]" : "grid-rows-[0fr]",
        )}
      >
        <div inert={!expanded} className="min-h-0 overflow-hidden">
          {/* No width of its own, so a long title cannot widen the folded row. */}
          <ul className={cn("flex w-0 min-w-full flex-col gap-0.5 pt-0.5", size.inset)}>
            {bubble.runs.map((run) => (
              <li key={run.id} className="flex items-baseline gap-2">
                <time
                  dateTime={run.createdAt}
                  className="shrink-0 font-mono tabular-nums opacity-70"
                >
                  {timeOf(run)}
                </time>
                <span className="min-w-0 truncate">{titleOf(run)}</span>
              </li>
            ))}
          </ul>
          <div className="flex justify-center py-1">
            <button
              type="button"
              onClick={() => setExpanded(false)}
              className="inline-flex cursor-pointer items-center gap-1 rounded-full px-2 py-0.5 transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            >
              {gt`Collapse`}
              <ChevronUpIcon aria-hidden className={size.icon} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
