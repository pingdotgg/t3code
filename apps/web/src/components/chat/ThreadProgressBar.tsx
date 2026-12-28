import { useAtomValue } from "@effect/atom-react";
import { progressOverview, progressRow } from "@t3tools/client-runtime/progress-reporter";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProgressLaneSnapshot, ProgressTaskSnapshot } from "@t3tools/contracts/progress";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { formatProgressEta, summarizeProgress } from "@t3tools/shared/progressReporter";
import { Link } from "@tanstack/react-router";
import { part, plural, useGT, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";

const progressTone = {
  normal: "text-foreground/80",
  indeterminate: "text-muted-foreground",
  completed: "text-success",
  paused: "text-warning",
  error: "text-destructive",
};

function ProgressRing({ percent }: { percent: number | null }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 16 16"
      className="size-3.5 shrink-0 -rotate-90"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
    >
      <circle cx="8" cy="8" r="6" opacity="0.18" />
      <circle
        cx="8"
        cy="8"
        r="6"
        pathLength="100"
        strokeDasharray="100"
        strokeDashoffset={100 - (percent ?? 35)}
        strokeLinecap="round"
      />
    </svg>
  );
}

function Resources({ labels }: { labels: string[] }) {
  return (
    <div className="flex flex-wrap items-center gap-y-0.5 text-muted-foreground tabular-nums">
      {labels.map((label) => (
        <span
          key={label}
          className="not-first:before:mx-1.5 not-first:before:opacity-60 not-first:before:content-['·']"
        >
          {label}
        </span>
      ))}
    </div>
  );
}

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
    <div className={cn("min-w-0", lane && "py-1.5 last:pb-0")}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
        <div className="flex min-w-0 flex-1 basis-44 items-center gap-2">
          <span className={progressTone[row.state]}>
            {lane ? (
              <span className="block size-1.5 rounded-full bg-current opacity-75" />
            ) : (
              <ProgressRing percent={row.percent} />
            )}
          </span>
          <span dir="auto" className={cn("wrap-anywhere font-semibold", !lane && "text-sm")}>
            {row.label}
          </span>
          {action}
          {row.detail && (
            <span dir="auto" className="wrap-anywhere text-muted-foreground">
              {row.detail}
            </span>
          )}
        </div>
        <div className="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-x-2 tabular-nums @max-md:text-2xs @md:gap-x-3">
          {lane && display.resources.length > 0 && (
            <div className="border-e border-foreground/15 pe-2 @md:pe-3">
              <Resources labels={display.resources} />
            </div>
          )}
          {display.rate && (
            <span className="text-end wrap-anywhere text-muted-foreground @lg:min-w-[10ch]">
              {display.rate}
            </span>
          )}
          <div className="flex items-center gap-2 @md:gap-3">
            {display.status && (
              <span className="text-end font-medium @lg:min-w-[11ch]">{display.status}</span>
            )}
            {display.percent && (
              <span className="min-w-[4ch] text-end font-semibold">{display.percent}</span>
            )}
          </div>
        </div>
      </div>
      <div
        role="progressbar"
        aria-label={row.label}
        aria-valuenow={row.percent ?? undefined}
        className={cn(
          "mt-1 overflow-hidden rounded-full bg-foreground/10",
          lane ? "h-[2.5px]" : "h-[3px]",
          progressTone[row.state],
        )}
      >
        <div
          className={cn(
            "h-full rounded-full bg-current transition-[width] duration-200 motion-reduce:transition-none",
            lane && "opacity-75",
          )}
          style={{ width: display.width }}
        />
      </div>
      {!lane && display.resources.length > 0 && (
        <div className="mt-1 text-2xs">
          <Resources labels={display.resources} />
        </div>
      )}
    </div>
  );
}

function DismissProgress({ onClick }: { onClick: () => void }) {
  const gt = useGT();
  return (
    <Button size="icon-xs" variant="ghost" aria-label={gt`Dismiss progress`} onClick={onClick}>
      <XIcon className="size-3 text-muted-foreground" />
    </Button>
  );
}

function ProgressStrip({
  flat,
  overview,
  expanded,
  onToggle,
  onDismiss,
}: {
  flat?: boolean;
  overview: ReturnType<typeof progressOverview>;
  expanded: boolean;
  onToggle: () => void;
  onDismiss: ((id: string) => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const active = overview.tasks.filter((task) => task.state !== "completed");
  const single = overview.tasks.length === 1 ? overview.tasks[0] : undefined;
  const count = active.length;
  const lanes = (single ? single.lanes : active.flatMap((task) => task.lanes)).filter(
    (lane) => lane.state !== "completed",
  ).length;
  const label =
    single?.label ??
    (count
      ? gt`${plural({ count }, { one: part`${{ count }} build`, other: part`${{ count }} builds` })}`
      : overview.title);
  const detail = lanes
    ? gt`${plural({ lanes }, { one: part`${{ lanes }} lane`, other: part`${{ lanes }} lanes` })}`
    : single?.detail;
  const row: ProgressLaneSnapshot = single ?? {
    ...overview.tasks[0]!,
    ...summarizeProgress(count ? active : overview.tasks, false),
    state: !count
      ? "completed"
      : active.some((task) => task.state === "error")
        ? "error"
        : active.every((task) => task.state === "paused")
          ? "paused"
          : "normal",
  };
  const display = progressRow(row, m);
  const status =
    row.state === "normal" && row.etaSeconds ? formatProgressEta(row.etaSeconds) : display.status;
  const resources = [
    row.resources?.cpuPercent != null ? display.resources[0] : "",
    row.resources?.memoryBytes != null ? formatBytes(row.resources.memoryBytes) : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div
      className={
        flat ? "border-b" : "overflow-hidden rounded-xl bg-card ring-1 ring-border/70 ring-inset"
      }
    >
      <div className="flex items-center pe-2">
        <button
          type="button"
          aria-label={
            single
              ? [
                  label,
                  detail,
                  overview.activity,
                  display.percent,
                  display.status,
                  ...display.resources.slice(0, 2),
                ]
                  .filter(Boolean)
                  .join(" · ")
              : overview.title
          }
          aria-expanded={expanded}
          onClick={onToggle}
          className="flex min-h-[34px] min-w-0 flex-1 flex-col justify-center gap-0.5 rounded-xl px-3 py-1.5 text-start font-medium hover:bg-foreground/5"
        >
          <span className="flex w-full min-w-0 items-center gap-2">
            <span className={progressTone[row.state]}>
              <ProgressRing percent={row.percent} />
            </span>
            <span className="flex min-w-0 flex-1 items-center gap-1.5">
              <span dir="auto" className="truncate">
                {label}
              </span>
              {detail && !overview.activity && (
                <span className="max-w-1/2 shrink-0 truncate font-normal text-muted-foreground">
                  · {detail}
                </span>
              )}
            </span>
            <span className="shrink-0 font-semibold tabular-nums">
              {[display.percent, (single || count) && status].filter(Boolean).join(" · ")}
            </span>
            {resources && (
              <span className="hidden font-normal text-muted-foreground tabular-nums @md:inline">
                {resources}
              </span>
            )}
            {expanded ? (
              <ChevronUpIcon className="size-3.5 shrink-0 text-muted-foreground" />
            ) : (
              <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
            )}
          </span>
          {!expanded && overview.activity && (
            <span className="w-full truncate ps-5.5 text-2xs font-normal text-muted-foreground">
              {overview.activity}
            </span>
          )}
        </button>
        {onDismiss && single && <DismissProgress onClick={() => onDismiss(single.id)} />}
      </div>
      <div className={cn("h-0.5 bg-foreground/10", progressTone[row.state])}>
        <div
          className="h-full bg-current transition-[width] duration-200 motion-reduce:transition-none"
          style={{ width: display.width }}
        />
      </div>
    </div>
  );
}

export function ProgressOverview({
  monitor = false,
  tasks,
  environmentId,
  threadId,
  onDismiss,
  onJump,
}: {
  monitor?: boolean;
  tasks: readonly ProgressTaskSnapshot[];
  environmentId: EnvironmentId;
  threadId?: string;
  onDismiss?: ((id: string) => void) | undefined;
  onJump?: () => void;
}) {
  const gt = useGT();
  const overview = progressOverview(tasks, useMessages(), threadId);
  const [expanded, setExpanded] = useState(false);
  const [collapsedBuilds, setCollapsedBuilds] = useState<ReadonlySet<string>>(() => new Set());
  if (!overview.tasks.length) return null;
  const toggleBuildLanes = (taskId: string) => {
    setCollapsedBuilds((prev) => {
      const next = new Set(prev);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      return next;
    });
  };
  return (
    <section
      aria-label={gt`Active progress`}
      className="@container space-y-2 text-xs text-foreground"
    >
      {threadId || monitor ? (
        <ProgressStrip
          flat={monitor}
          overview={overview}
          expanded={expanded}
          onToggle={() => setExpanded(!expanded)}
          onDismiss={onDismiss}
        />
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
          <h2 className="text-sm font-semibold">{gt`Active Builds & Lanes`}</h2>
          <span className="text-muted-foreground tabular-nums">{overview.title}</span>
        </div>
      )}
      {((!threadId && !monitor) || expanded) && (
        <div className={cn("space-y-2", (threadId || monitor) && "max-h-[40dvh] overflow-y-auto")}>
          {overview.tasks.map((task) => {
            const lanes = task.lanes.length;
            const lanesExpanded = !collapsedBuilds.has(task.id);
            return (
              <div
                key={task.id}
                className={
                  monitor
                    ? "border-b px-4 py-2"
                    : "rounded-2xl border border-border/60 bg-card px-3.5 py-2.5"
                }
              >
                <ProgressRow
                  row={task}
                  action={
                    <div className="flex items-center gap-1">
                      {lanes > 0 && (
                        <button
                          type="button"
                          aria-expanded={lanesExpanded}
                          aria-label={
                            lanesExpanded
                              ? gt`Collapse lanes for ${{ build: task.label }}`
                              : gt`Expand lanes for ${{ build: task.label }}`
                          }
                          onClick={() => toggleBuildLanes(task.id)}
                          className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-2xs font-normal text-muted-foreground hover:bg-foreground/5 hover:text-foreground"
                        >
                          <span>
                            {gt`${plural({ lanes }, { one: part`${{ lanes }} lane`, other: part`${{ lanes }} lanes` })}`}
                          </span>
                          {lanesExpanded ? (
                            <ChevronDownIcon className="size-3" />
                          ) : (
                            <ChevronRightIcon className="size-3" />
                          )}
                        </button>
                      )}
                      {onDismiss && overview.tasks.length > 1 ? (
                        <DismissProgress onClick={() => onDismiss(task.id)} />
                      ) : !threadId && task.threadId ? (
                        <Link
                          to="/$environmentId/$threadId"
                          params={{ environmentId, threadId: task.threadId }}
                          onClick={onJump}
                          aria-label={gt`Open thread for ${{ build: task.label }}`}
                          className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                        >
                          <ArrowUpRightIcon className="size-4" />
                        </Link>
                      ) : null}
                    </div>
                  }
                />
                {lanes > 0 && lanesExpanded && (
                  <div className="mt-1 divide-y divide-foreground/5">
                    {task.lanes.map((lane) => (
                      <ProgressRow key={lane.id} row={lane} lane />
                    ))}
                  </div>
                )}
              </div>
            );
          })}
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
  const m = useMessages();
  const overview = progressOverview(query.data?.tasks ?? [], m);
  const first = overview.tasks[0];
  if (!first) return null;
  const content = (
    <ProgressOverview
      monitor={!pill}
      tasks={overview.tasks}
      environmentId={environmentId}
      onJump={() => setOpen(false)}
    />
  );
  if (!pill) return content;
  const { percent } = summarizeProgress(overview.tasks, false);
  const percentLabel = progressRow({ ...first, percent }, m).percent;
  const count = overview.tasks.length;
  const builds = gt`${plural({ count }, { one: part`${{ count }} build`, other: part`${{ count }} builds` })}`;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            className="pointer-events-auto flex h-8 items-center gap-2 rounded-full border border-border/60 bg-card px-3 text-xs font-medium tabular-nums shadow-xs hover:bg-accent"
            aria-label={gt`All Active Builds & Lanes`}
            aria-description={overview.title}
          />
        }
      >
        <ProgressRing percent={percent} />
        {builds}
        {percent != null && <span className="text-muted-foreground">· {percentLabel}</span>}
      </PopoverTrigger>
      <PopoverPopup side="top" align="end">
        <div className="w-[min(42rem,80vw)]">{content}</div>
      </PopoverPopup>
    </Popover>
  );
}
