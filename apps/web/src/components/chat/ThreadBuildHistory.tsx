import {
  buildHistoryLabel,
  buildHistoryRow,
  threadBuildHistory,
} from "@t3tools/client-runtime/progress-history";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProgressLaneSnapshot, ProgressTaskSnapshot } from "@t3tools/contracts/progress";
import { useMessages } from "gt-react";
import { CircleCheckIcon, CircleXIcon, HistoryIcon, MinusCircleIcon } from "lucide-react";
import { use, useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { TraceBranch, TraceIndicator } from "../ui/trace";
import { HiddenThreadContext } from "./backgroundThread";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

function ResultIcon({ state }: { state: ProgressLaneSnapshot["state"] }) {
  if (state === "completed")
    return <CircleCheckIcon aria-hidden className="size-3.5 shrink-0 text-success" />;
  if (state === "error")
    return <CircleXIcon aria-hidden className="size-3.5 shrink-0 text-destructive" />;
  return <MinusCircleIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
}

function Lane({ lane }: { lane: ProgressLaneSnapshot }) {
  const { status, duration, details } = buildHistoryRow(lane, useMessages());
  return (
    <li className="py-1">
      <div className="flex items-center gap-1.5">
        <ResultIcon state={lane.state} />
        <span dir="auto" className="min-w-0 flex-1 wrap-anywhere text-foreground">
          {lane.label}
        </span>
        <span className="text-2xs">{status}</span>
        <span className="shrink-0 tabular-nums">{duration}</span>
      </div>
      {details && (
        <p dir="auto" className="ms-5 text-2xs wrap-anywhere">
          {details}
        </p>
      )}
    </li>
  );
}

function Build({ task }: { task: ProgressTaskSnapshot }) {
  const [expanded, setExpanded] = useState(false);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const { status, duration, details } = buildHistoryRow(task, useMessages());
  const expandable = task.lanes.length > 0 || !!details;
  const summary = (
    <>
      <ResultIcon state={task.state} />
      <span className="min-w-0 flex-1">
        <span dir="auto" className="block whitespace-normal wrap-anywhere">
          {task.label}
        </span>
        <span className="block text-2xs font-normal whitespace-normal text-muted-foreground">
          <span className="sr-only">{status} </span>
          <time dateTime={task.updatedAt}>
            {formatDateTimeTimestamp(task.updatedAt, timestampFormat)}
          </time>
        </span>
      </span>
      <span className="shrink-0 text-xs tabular-nums">{duration}</span>
      {expandable && <TraceIndicator expanded={expanded} />}
    </>
  );
  return (
    <li>
      {expandable ? (
        <ThreadDetailsControl
          multiline
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {summary}
        </ThreadDetailsControl>
      ) : (
        <div className="flex items-center gap-2.5 px-2.5 py-1.5 text-xs font-medium text-foreground/80">
          {summary}
        </div>
      )}
      {expanded && (
        <div className="px-2.5 text-xs">
          <TraceBranch>
            {details && (
              <p dir="auto" className="wrap-anywhere">
                {details}
              </p>
            )}
            {task.lanes.length > 0 && (
              <ul>
                {task.lanes.map((lane) => (
                  <Lane key={lane.id} lane={lane} />
                ))}
              </ul>
            )}
          </TraceBranch>
        </div>
      )}
    </li>
  );
}

export function ThreadBuildHistory({
  environmentId,
  threadId,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
}) {
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const hidden = use(HiddenThreadContext);
  const { data } = useEnvironmentQuery(
    hidden
      ? null
      : serverEnvironment.progressTasks({
          environmentId,
          input: { threadId, includeHistory: true },
        }),
  );
  const tasks = threadBuildHistory(data?.tasks ?? [], threadId);
  if (!tasks.length) return null;

  return (
    <ThreadDetailsSection
      headingId="thread-build-history"
      title={m(buildHistoryLabel)}
      showHeading={false}
    >
      <ThreadDetailsControl aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <HistoryIcon aria-hidden className="size-4 text-muted-foreground" />
        <span className="flex-1 truncate">{m(buildHistoryLabel)}</span>
        <span className="text-xs text-muted-foreground tabular-nums">{tasks.length}</span>
        <TraceIndicator expanded={expanded} />
      </ThreadDetailsControl>
      {expanded && (
        <ol
          data-thread-build-history
          className="max-h-64 divide-y divide-border/50 overflow-y-auto"
        >
          {tasks.map((task) => (
            <Build key={task.id} task={task} />
          ))}
        </ol>
      )}
    </ThreadDetailsSection>
  );
}
