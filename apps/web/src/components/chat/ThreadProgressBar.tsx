import { useAtomValue } from "@effect/atom-react";
import { progressOverview, progressRow } from "@t3tools/client-runtime/progress-reporter";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProgressLaneSnapshot, ProgressTaskSnapshot } from "@t3tools/contracts/progress";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import {
  ActivityIcon,
  ArrowUpRightIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  LayersIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";

function ProgressRow({
  row,
  lane,
  action,
}: {
  row: ProgressLaneSnapshot;
  lane?: boolean;
  action?: React.ReactNode;
}) {
  const display = progressRow(row, useMessages());
  return (
    <div className="min-w-0 space-y-1.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <div className="flex min-w-0 flex-1 basis-40 items-center gap-2">
          {!lane && <LayersIcon className="size-4 shrink-0 text-primary" />}
          <span className={lane ? "truncate font-medium" : "truncate text-sm font-semibold"}>
            {row.label}
          </span>
          {row.detail && <span className="truncate text-muted-foreground">{row.detail}</span>}
        </div>
        <div className="flex items-center gap-3 tabular-nums">
          {display.rate && <span className="text-muted-foreground">{display.rate}</span>}
          <span className="font-medium">{display.status}</span>
          <span className="font-semibold">{display.percent}</span>
          {action}
        </div>
      </div>
      <div
        className={
          lane
            ? "h-1 overflow-hidden rounded-full bg-muted"
            : "h-1.5 overflow-hidden rounded-full bg-muted"
        }
        role="progressbar"
        aria-label={row.label}
        aria-valuenow={row.percent ?? undefined}
      >
        <div
          className={
            row.state === "error"
              ? "h-full bg-destructive"
              : row.state === "completed"
                ? "h-full bg-success"
                : lane
                  ? "h-full bg-info"
                  : "h-full bg-primary"
          }
          style={{ width: display.width }}
        />
      </div>
      {display.resources.length > 0 && (
        <div className="flex flex-wrap gap-1 tabular-nums">
          {display.resources.map((label) => (
            <span
              key={label}
              className="rounded-md bg-muted/70 px-1.5 py-0.5 text-2xs text-muted-foreground"
            >
              {label}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

export function ProgressOverview({
  tasks,
  environmentId,
  threadId,
  onDismiss,
  onJump,
}: {
  tasks: readonly ProgressTaskSnapshot[];
  environmentId: EnvironmentId;
  threadId?: string;
  onDismiss?: ((id: string) => void) | undefined;
  onJump?: () => void;
}) {
  const gt = useGT();
  const overview = progressOverview(tasks, useMessages(), threadId);
  const [expanded, setExpanded] = useState(false);
  if (!overview.tasks.length) return null;
  const collapsible = !!threadId && overview.multiple;
  const show = !collapsible || expanded;
  return (
    <section aria-label={gt`Active progress`} className="space-y-2 text-xs text-foreground">
      {collapsible ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
          className="flex w-full items-center gap-2 rounded-lg border border-border/70 bg-card px-3 py-2 text-start font-medium tabular-nums hover:bg-accent"
        >
          <ActivityIcon className="size-4 shrink-0 text-primary" />
          <span className="flex-1">{overview.title}</span>
          {expanded ? (
            <ChevronDownIcon className="size-4" />
          ) : (
            <ChevronRightIcon className="size-4" />
          )}
        </button>
      ) : !threadId ? (
        <div className="flex flex-wrap items-center justify-between gap-2 pb-1">
          <h2 className="text-sm font-semibold">{gt`Active Builds & Lanes`}</h2>
          <span className="text-muted-foreground tabular-nums">{overview.title}</span>
        </div>
      ) : null}
      {show && (
        <div className={threadId ? "max-h-[40dvh] space-y-2 overflow-y-auto" : "space-y-3"}>
          {overview.tasks.map((task) => (
            <div
              key={task.id}
              className="space-y-3 rounded-xl border border-border/70 bg-card px-3 py-3"
            >
              <ProgressRow
                row={task}
                action={
                  onDismiss ? (
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={gt`Dismiss progress`}
                      onClick={() => onDismiss(task.id)}
                    >
                      <XIcon className="size-3" />
                    </Button>
                  ) : !threadId && task.threadId ? (
                    <Link
                      to="/$environmentId/$threadId"
                      params={{ environmentId, threadId: task.threadId }}
                      onClick={onJump}
                      aria-label={gt`Open thread for ${{ build: task.label }}`}
                      className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                      <ArrowUpRightIcon className="size-4" />
                    </Link>
                  ) : null
                }
              />
              {task.lanes.length > 0 && (
                <div className="ms-1 space-y-3 border-s border-border ps-3">
                  {task.lanes.map((lane) => (
                    <ProgressRow key={lane.id} row={lane} lane />
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function useProgress(environmentId: EnvironmentId) {
  return useEnvironmentQuery(serverEnvironment.progressTasks({ environmentId, input: {} }));
}

export function ThreadProgressBar({
  environmentId,
  threadId,
}: {
  environmentId: EnvironmentId;
  threadId: string;
}) {
  const query = useProgress(environmentId);
  const allowed = useAtomValue(serverEnvironment.dismissProgressTask.permissionAtom(environmentId));
  const dismiss = useAtomCommand(serverEnvironment.dismissProgressTask, { reportFailure: false });
  return (
    <div className="mb-2 empty:hidden">
      <ProgressOverview
        tasks={query.data?.tasks ?? []}
        environmentId={environmentId}
        threadId={threadId}
        onDismiss={
          allowed
            ? (id) => {
                void dismiss({ environmentId, input: { id } }).then(() => query.refresh());
              }
            : undefined
        }
      />
    </div>
  );
}

export function ActiveBuilds({
  environmentId,
  pill,
}: {
  environmentId: EnvironmentId;
  pill?: boolean;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const query = useProgress(environmentId);
  const overview = progressOverview(query.data?.tasks ?? [], useMessages());
  if (!overview.tasks.length) return null;
  const content = (
    <ProgressOverview
      tasks={overview.tasks}
      environmentId={environmentId}
      onJump={() => setOpen(false)}
    />
  );
  if (!pill)
    return <div className="rounded-xl border border-border/70 bg-muted/20 p-4">{content}</div>;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            className="pointer-events-auto flex h-8 items-center gap-1.5 rounded-full border border-border/70 bg-card/95 px-3 text-xs font-medium tabular-nums shadow-xs hover:bg-accent"
            aria-label={gt`All Active Builds & Lanes`}
          />
        }
      >
        <LayersIcon className="size-3.5 text-primary" />
        {overview.compact}
      </PopoverTrigger>
      <PopoverPopup side="top" align="end">
        <div className="w-[min(40rem,80vw)]">{content}</div>
      </PopoverPopup>
    </Popover>
  );
}
