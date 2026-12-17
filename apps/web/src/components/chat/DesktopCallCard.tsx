import { useGT } from "gt-react";
import {
  CheckIcon,
  CircleStopIcon,
  LoaderIcon,
  MinusIcon,
  MonitorIcon,
  MousePointerClickIcon,
  XIcon,
} from "lucide-react";

import { cn } from "~/lib/utils";

import type { DesktopCallLine } from "@t3tools/client-runtime/work-log/desktop-call";

import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

const formatSeconds = (seconds: number) => `${seconds.toFixed(1)} s`;

/** A `desktop_observe` or `desktop_act` call: what the agent saw or did on the user's Mac. */
export function DesktopCallCard({
  row,
}: {
  readonly row: Extract<MessagesTimelineRow, { kind: "desktop-call" }>;
}) {
  const gt = useGT();
  const running = row.status === "running";
  const display = row.display + 1;
  const counts = { done: 0, failed: 0, skipped: 0 };
  let total = 0;
  for (const line of row.lines) {
    if (line.status !== "pending") counts[line.status] += 1;
    total += line.seconds ?? 0;
  }
  const title =
    row.tool === "observe"
      ? running
        ? gt`Looking at your screen`
        : gt`Looked at your screen`
      : running
        ? gt`Using your screen`
        : gt`Acted on your screen`;
  const meta =
    row.tool === "observe"
      ? [
          gt`Display ${display}`,
          row.observed?.frontApp ?? null,
          row.observed ? `${row.observed.width} × ${row.observed.height}` : null,
        ]
      : [
          gt`Display ${display}`,
          row.lines.length === 1 ? gt`1 command` : gt`${row.lines.length} commands`,
          total > 0 ? formatSeconds(total) : null,
        ];
  const Icon = row.tool === "observe" ? MonitorIcon : MousePointerClickIcon;

  return (
    <div className="rounded-lg border border-border/70 bg-card/60 text-xs">
      <div className="flex items-center gap-2 px-3 py-2">
        <Icon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="font-medium text-foreground">{title}</span>
        <span className="min-w-0 truncate text-muted-foreground">
          {meta.filter((part) => part !== null).join(" · ")}
        </span>
        {row.tool === "act" && !running ? (
          <span className="ms-auto flex shrink-0 items-center gap-1.5 text-muted-foreground">
            {counts.done > 0 ? <span>{gt`${counts.done} done`}</span> : null}
            {counts.failed > 0 ? (
              <span className="text-destructive">{gt`${counts.failed} failed`}</span>
            ) : null}
            {counts.skipped > 0 ? <span>{gt`${counts.skipped} skipped`}</span> : null}
          </span>
        ) : null}
        {row.tool === "observe" && row.observed && row.observed.marks > 0 ? (
          <span className="ms-auto shrink-0 text-muted-foreground">
            {row.observed.marks === 1
              ? gt`1 mark on screen`
              : gt`${row.observed.marks} marks on screen`}
          </span>
        ) : null}
      </div>
      {row.stopped !== null ? (
        <div className="flex items-center gap-1.5 border-t border-border/60 px-3 py-1.5 text-muted-foreground">
          <CircleStopIcon aria-hidden="true" className="size-3 shrink-0" />
          <span className="min-w-0">{row.stopped}</span>
        </div>
      ) : null}
      {row.error !== null ? (
        <div className="border-t border-border/60 px-3 py-1.5 text-destructive">{row.error}</div>
      ) : null}
      {row.lines.length > 0 ? (
        <ol className="border-t border-border/60 py-1">
          {row.lines.map((line, index) => (
            <DesktopCallStep
              // oxlint-disable-next-line react/no-array-index-key -- a batch's lines repeat and never reorder.
              key={index}
              line={line}
              running={running}
            />
          ))}
        </ol>
      ) : null}
    </div>
  );
}

function DesktopCallStep({
  line,
  running,
}: {
  readonly line: DesktopCallLine;
  readonly running: boolean;
}) {
  const gt = useGT();
  const note =
    line.status === "failed"
      ? (line.detail ?? gt`Failed`)
      : line.status === "skipped"
        ? gt`Skipped`
        : line.found !== null
          ? gt`Found at (${line.found.x}, ${line.found.y})`
          : line.detail;
  return (
    <li className="flex items-start gap-2 px-3 py-1">
      <StepIcon status={line.status} running={running} />
      <div className="min-w-0 flex-1">
        <code
          className={cn(
            "block truncate font-mono text-2xs",
            line.status === "skipped" ? "text-muted-foreground" : "text-foreground",
          )}
        >
          {line.line}
        </code>
        {note ? (
          <span
            className={cn(
              "block truncate",
              line.status === "failed" ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {note}
          </span>
        ) : null}
      </div>
      {line.seconds !== null ? (
        <span className="shrink-0 text-muted-foreground tabular-nums">
          {formatSeconds(line.seconds)}
        </span>
      ) : null}
    </li>
  );
}

function StepIcon({
  status,
  running,
}: {
  readonly status: DesktopCallLine["status"];
  readonly running: boolean;
}) {
  const className = "mt-0.5 size-3 shrink-0";
  if (status === "done")
    return <CheckIcon aria-hidden="true" className={cn(className, "text-success")} />;
  if (status === "failed")
    return <XIcon aria-hidden="true" className={cn(className, "text-destructive")} />;
  if (status === "pending" && running)
    return <LoaderIcon aria-hidden="true" className={cn(className, "text-muted-foreground")} />;
  return <MinusIcon aria-hidden="true" className={cn(className, "text-muted-foreground")} />;
}
