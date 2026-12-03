import { useGT, useLocale } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { use, useLayoutEffect, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { Badge } from "../../ui/badge";
import { SimpleWorkEntryRow } from "../TimelineWorkEntryRow";
import { workEntryCommandSummary } from "../TimelineWorkEntryRow.logic";
import { WorkLogButton, WorkLogList, WorkLogRow } from "../WorkLog";
import { type TimelineRow, TimelineRowCtx, WorkGroupViewCtx } from "../timelineRowContext";
import { CommandRunMarkIcon } from "./CommandRunCall";
import { commandRunHeaderModel, type CommandRunCall } from "./commandRun.logic";
import { formatCommandSeconds } from "./commandSummary.logic";

type CommandRunRow = Extract<TimelineRow, { kind: "command-run" }>;
type Gt = ReturnType<typeof useGT>;
// Long runs scroll inside the card, as an expanded tool group does.
const MAX_UNSCROLLED_CALLS = 8;

function MarkTile({
  markKey,
  running,
  grow,
}: {
  markKey: string;
  running: boolean;
  grow: boolean;
}) {
  return (
    <span
      className={cn(
        "flex size-6 shrink-0 items-center justify-center rounded-md ring-2 ring-background transition-colors duration-300 ease-out not-first:-ms-0.75",
        running
          ? "bg-info/8 text-info-foreground dark:bg-info/16"
          : "bg-muted text-muted-foreground",
        grow && "animate-command-run-tile-in",
      )}
    >
      <CommandRunMarkIcon markKey={markKey} />
    </span>
  );
}

function runTitle(
  gt: Gt,
  program: string,
  running: boolean,
  services: ReadonlyArray<string>,
  locale: string,
): string {
  switch (program) {
    case "mcp-gateway": {
      if (services.length === 0)
        return running ? gt("Calling the gateway…") : gt("Called the gateway");
      const names = new Intl.ListFormat(locale, { type: "conjunction" }).format(services);
      return running
        ? gt("Consulting {services}…", { services: names })
        : gt("Consulted {services}", { services: names });
    }
    case "recall":
      return running ? gt("Searching past sessions…") : gt("Searched past sessions");
    case "glab":
      return running ? gt("Checking GitLab…") : gt("Checked GitLab");
    case "dp":
      return running ? gt("Checking dispatch…") : gt("Checked dispatch");
    default:
      return running ? gt("Running {program}…", { program }) : gt("Ran {program}", { program });
  }
}

function callsOf(row: CommandRunRow): CommandRunCall[] {
  return row.entries.flatMap((entry) => {
    const item = entry.structuredPayload;
    if (item?.type !== "command_execution" || item.summary === undefined) return [];
    const summary = workEntryCommandSummary(entry);
    const startedAtMs = summary?.startedAtMs ?? null;
    const durationSeconds = summary?.durationSeconds ?? null;
    return [
      {
        summary: item.summary,
        running: entry.toolLifecycleStatus === "inProgress",
        failed: summary?.model.variant === "failed",
        startedAtMs,
        completedAtMs:
          startedAtMs === null || durationSeconds === null
            ? null
            : startedAtMs + durationSeconds * 1000,
      },
    ];
  });
}

/** Consecutive calls to one CLI, drawn as one card that grows while the turn runs. */
export function CommandRunTimelineRow({ row }: { row: CommandRunRow }) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const locale = useLocale();
  const calls = callsOf(row);
  const header = commandRunHeaderModel(calls);
  const running = header.runningMarks.size > 0;
  const open = row.live || row.expanded;
  // Anything already here when the card mounted is history, so only later arrivals animate.
  const [mountedEntryIds] = useState(() => new Set(row.entries.map((entry) => entry.id)));
  const [mountedMarks] = useState(() => new Set(header.marks));
  const [openAtMount] = useState(open);
  const services = header.marks.filter((mark) => mark !== "mcp-gateway");
  const title = runTitle(gt, row.program, row.live, services, locale);
  const countText = gt("{count, plural, one {# call} other {# calls}}", {
    count: header.callCount,
  });
  const multiMark = header.marks.length > 1;

  const stack = (
    <span className="flex shrink-0 items-center">
      {header.marks.map((mark) => (
        <MarkTile
          key={mark}
          markKey={mark}
          running={header.runningMarks.has(mark)}
          grow={row.live && !mountedMarks.has(mark)}
        />
      ))}
    </span>
  );
  const label = (
    <span className="flex min-w-0 items-center gap-2.5">
      {stack}
      <span
        key={title}
        className={cn(
          "min-w-0 truncate text-foreground",
          row.live && "animate-command-run-text-in",
        )}
      >
        {title}
      </span>
    </span>
  );
  const trailing = (
    <span className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground tabular-nums">
      {header.failedCount > 0 ? (
        <Badge variant="error">{gt("{count} failed", { count: header.failedCount })}</Badge>
      ) : null}
      <span key={header.callCount} className={cn(row.live && "animate-command-run-text-in")}>
        {countText}
      </span>
      {header.durationSeconds !== null && !running ? (
        <span className="animate-command-run-fade-in">
          {formatCommandSeconds(header.durationSeconds)}
        </span>
      ) : null}
      {row.live ? null : (
        <ChevronRightIcon
          aria-hidden
          className={cn(
            "size-3.5 shrink-0 text-icon-muted transition-transform duration-200 ease-out",
            open && "rotate-90",
          )}
        />
      )}
    </span>
  );
  const accessibleTitle = `${title}, ${countText}`;

  return (
    <div className="flex min-w-0 flex-col" data-command-run={row.program}>
      {row.live ? (
        <WorkLogRow aria-label={accessibleTitle} label={label} trailing={trailing} />
      ) : (
        <WorkLogButton
          aria-label={accessibleTitle}
          aria-expanded={open}
          onClick={() => ctx.onToggleWorkGroup(row.groupId, row.id)}
          label={label}
          trailing={trailing}
        />
      )}
      {open ? (
        <CommandRunBody
          row={row}
          multiMark={multiMark}
          mountedEntryIds={mountedEntryIds}
          staggerIn={!row.live && !openAtMount}
        />
      ) : null}
    </div>
  );
}

function CommandRunBody({
  row,
  multiMark,
  mountedEntryIds,
  staggerIn,
}: {
  row: CommandRunRow;
  multiMark: boolean;
  mountedEntryIds: ReadonlySet<string>;
  staggerIn: boolean;
}) {
  const ctx = use(TimelineRowCtx);
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrolls = row.entries.length > MAX_UNSCROLLED_CALLS;
  const groupView = {
    state: ctx.workGroupViewState,
    viewedImages: [],
    onToggleEntry: () => ctx.onToggleWorkEntry(row.id),
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the newest call in view inside a scrolling card while it grows
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element && row.live) element.scrollTop = element.scrollHeight;
  });

  return (
    <WorkGroupViewCtx value={groupView}>
      <div
        ref={scrollRef}
        className={cn(
          "ms-3 border-s border-border ps-2",
          scrolls && "max-h-[min(18rem,50dvh)] overflow-y-auto overscroll-contain",
        )}
      >
        <WorkLogList>
          {row.entries.map((entry, index) => {
            const arriving = row.live && !mountedEntryIds.has(entry.id);
            return (
              <div
                key={entry.id}
                className={cn(
                  arriving && "animate-command-run-row-in",
                  staggerIn && "animate-command-run-fade-in",
                )}
                style={staggerIn ? { animationDelay: `${Math.min(index * 25, 125)}ms` } : undefined}
              >
                <SimpleWorkEntryRow
                  workEntry={entry}
                  workspaceRoot={ctx.workspaceRoot}
                  commandRun={{ showMark: multiMark }}
                />
              </div>
            );
          })}
        </WorkLogList>
      </div>
    </WorkGroupViewCtx>
  );
}
