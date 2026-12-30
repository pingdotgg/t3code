import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  progressLanes,
  progressOverview,
  progressRow,
  progressStrip,
  transferDisplay,
  transferPreferencesAtom,
} from "@t3tools/client-runtime/progress-reporter";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProgressLaneSnapshot, ProgressTaskSnapshot } from "@t3tools/contracts/progress";
import { Link } from "@tanstack/react-router";
import { part, plural, useGT, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  SlidersHorizontalIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";

const progressTone = {
  normal: "text-info",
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
  if (!labels.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-2xs text-muted-foreground tabular-nums">
      {labels.map((label, index) => (
        <span key={label} className="inline-flex items-center gap-2.5 whitespace-nowrap">
          {index > 0 && (
            <span aria-hidden className="text-border">
              ·
            </span>
          )}
          <span>{label}</span>
        </span>
      ))}
    </div>
  );
}

function BuildBranch({
  last,
  lane,
  children,
}: {
  last: boolean;
  lane?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className={cn("relative min-w-0", lane ? "ps-6 pt-2" : "ps-7 pt-2")}>
      <span
        aria-hidden
        className={cn(
          "pointer-events-none absolute inset-y-0 text-info/40",
          lane ? "start-1.5 w-3" : "start-3.5 w-3.5",
        )}
      >
        {!last && <span className="absolute inset-y-0 start-0 border-s border-current" />}
        <span
          className={cn(
            "absolute start-0 top-0 w-full rounded-es-lg border-s border-b border-current",
            lane ? "h-4" : "h-8",
          )}
        />
      </span>
      {children}
    </div>
  );
}

function TransferDisplayMenu({ task }: { task: ProgressTaskSnapshot }) {
  const options = transferDisplay(task, useMessages());
  const setPreferences = useAtomSet(transferPreferencesAtom);
  if (!options) return null;
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button size="icon-xs" variant="ghost" aria-label={options.title} title={options.title} />
        }
      >
        <SlidersHorizontalIcon className="size-3.5" />
      </MenuTrigger>
      <MenuPopup align="end">
        {options.settings.map(({ key, label, checked }) => (
          <MenuCheckboxItem
            key={key}
            checked={checked}
            closeOnClick={false}
            onCheckedChange={(value) => setPreferences((prev) => ({ ...prev, [key]: value }))}
          >
            {label}
          </MenuCheckboxItem>
        ))}
        <MenuSeparator />
        <MenuItem onClick={() => setPreferences({})}>{options.reset}</MenuItem>
      </MenuPopup>
    </Menu>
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
  if (lane && row.state === "completed") {
    return (
      <div className="flex min-w-0 items-start gap-2 py-1 text-muted-foreground">
        <CheckIcon className="mt-0.5 size-3.5 shrink-0 text-success" />
        <div className="min-w-0 flex-1">
          <div dir="auto" className="wrap-anywhere">
            {display.label}
          </div>
          {display.detail && (
            <div dir="auto" className="wrap-anywhere text-2xs">
              {display.detail}
            </div>
          )}
          <Resources
            labels={display.rate ? [display.rate, ...display.resources] : display.resources}
          />
        </div>
      </div>
    );
  }
  return (
    <div
      className={cn(
        "min-w-0",
        lane &&
          "@lg:grid @lg:grid-cols-[minmax(0,1fr)_minmax(6rem,26%)_auto] @lg:items-center @lg:gap-x-3 @lg:gap-y-0.5",
      )}
    >
      <div
        className={cn(
          "flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1",
          lane && "@lg:contents",
        )}
      >
        <div
          className={cn("flex min-w-0 flex-1 items-center gap-2", lane ? "basis-32" : "basis-56")}
        >
          <span className={progressTone[row.state]}>
            {lane ? (
              <span className="block size-1.5 rounded-full bg-current" />
            ) : (
              <ProgressRing percent={row.percent} />
            )}
          </span>
          <span
            dir="auto"
            className={cn("wrap-anywhere font-medium", !lane && "text-sm font-semibold")}
          >
            {display.label}
          </span>
          {action}
        </div>
        <div
          className={cn("ms-auto flex items-center gap-2 tabular-nums", lane && "@lg:col-start-3")}
        >
          {display.status && (
            <span
              className={
                row.state === "normal"
                  ? "text-2xs text-muted-foreground"
                  : cn("text-2xs font-medium", progressTone[row.state])
              }
            >
              {display.status}
            </span>
          )}
          {display.percent && (
            <span className="min-w-[4ch] text-end font-semibold">{display.percent}</span>
          )}
        </div>
      </div>
      <div
        role="progressbar"
        aria-label={row.label}
        aria-valuenow={row.percent ?? undefined}
        className={cn(
          "my-1.5 overflow-hidden rounded-full bg-foreground/10 last:mb-0",
          lane ? "ms-3.5 h-1 @lg:col-start-2 @lg:row-start-1 @lg:m-0" : "h-1",
          progressTone[row.state],
        )}
      >
        <div
          className="h-full rounded-full bg-current transition-[width] duration-300 ease-out"
          style={{ width: display.width }}
        />
      </div>
      {(display.detail || display.rate || display.resources.length > 0) && (
        <div
          className={cn(
            "flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5 text-2xs text-muted-foreground",
            lane && "ps-3.5 @lg:col-span-full @lg:row-start-2",
          )}
        >
          {display.detail && (
            <span dir="auto" className="min-w-0 wrap-anywhere text-2xs text-muted-foreground">
              {display.detail}
            </span>
          )}
          <Resources
            labels={display.rate ? [display.rate, ...display.resources] : display.resources}
          />
        </div>
      )}
    </div>
  );
}

function BuildLanes({ task }: { task: ProgressTaskSnapshot }) {
  const { active, completed, completedLabel } = progressLanes(task, useMessages());
  return (
    <div>
      {active.map((lane, index) => (
        <BuildBranch key={lane.id} lane last={index === active.length - 1}>
          <ProgressRow row={lane} lane />
        </BuildBranch>
      ))}
      {completed.length > 0 && (
        <div className={cn(active.length > 0 && "mt-2 border-t border-border/50 pt-1")}>
          <Collapsible>
            <CollapsibleTrigger className="group flex min-h-6 w-full items-center gap-1.5 rounded-md text-start text-2xs font-medium text-muted-foreground hover:text-foreground">
              <ChevronRightIcon className="size-3.5 group-aria-expanded:rotate-90 rtl:rotate-180" />
              {completedLabel}
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <div className="ps-5">
                {completed.map((lane) => (
                  <ProgressRow key={lane.id} row={lane} lane />
                ))}
              </div>
            </CollapsiblePanel>
          </Collapsible>
        </div>
      )}
    </div>
  );
}

function SingleBuildBody({ task }: { task: ProgressTaskSnapshot }) {
  const display = progressRow(task, useMessages());
  const metrics = display.rate ? [display.rate, ...display.resources] : display.resources;
  const hasMeta = Boolean(display.detail || metrics.length > 0);
  const lanes = task.lanes.length;
  if (!hasMeta && lanes === 0) return null;
  return (
    <div className="px-3 py-2">
      {hasMeta && (
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
          {display.detail && (
            <span dir="auto" className="min-w-0 wrap-anywhere text-xs text-foreground/85">
              {display.detail}
            </span>
          )}
          <Resources labels={metrics} />
        </div>
      )}
      {lanes > 0 && <BuildLanes key={task.id} task={task} />}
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
  unified,
  overview,
  expanded,
  onDismiss,
}: {
  flat?: boolean;
  unified?: boolean;
  overview: ReturnType<typeof progressOverview>;
  expanded: boolean;
  onDismiss: ((id: string) => void) | undefined;
}) {
  const strip = progressStrip(overview, useMessages());
  const single = overview.single;
  const compare = !expanded && strip.previews.length > 0;
  const hideResources = Boolean(expanded && single);
  return (
    <div
      className={
        unified
          ? undefined
          : flat
            ? "border-b"
            : "overflow-hidden rounded-xl bg-card ring-1 ring-border/70 ring-inset"
      }
    >
      <div className="flex items-center pe-2">
        <CollapsibleTrigger
          aria-label={strip.accessibilityLabel}
          className="flex min-h-[34px] min-w-0 flex-1 flex-col justify-center gap-0.5 rounded-xl px-3 py-1.5 text-start font-medium hover:bg-foreground/5"
        >
          <span className="flex w-full min-w-0 items-center gap-2">
            <span className={progressTone[strip.state]}>
              <ProgressRing percent={strip.percent} />
            </span>
            <span className="flex min-w-0 flex-1 items-center gap-1.5">
              <span dir="auto" className="truncate font-semibold">
                {strip.label}
              </span>
              {strip.detail && (
                <span
                  dir="auto"
                  className="max-w-1/2 shrink-0 truncate font-normal text-muted-foreground"
                >
                  · {strip.detail}
                </span>
              )}
            </span>
            <span className="shrink-0 font-semibold tabular-nums">{strip.stats}</span>
            {!hideResources && strip.resources && (
              <span className="hidden font-normal text-muted-foreground tabular-nums @md:inline">
                {strip.resources}
              </span>
            )}
            {expanded ? (
              <ChevronUpIcon className="size-3.5 shrink-0 text-muted-foreground" />
            ) : (
              <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
            )}
          </span>
          {compare ? (
            <span className="grid w-full grid-cols-2 gap-4 pt-1 pb-1">
              {strip.previews.map((preview) => (
                <span key={preview.id} className="min-w-0">
                  <span className="mb-1 flex items-center justify-between gap-2 text-2xs">
                    <span dir="auto" className="truncate text-muted-foreground">
                      {preview.label}
                    </span>
                    <span className="shrink-0 tabular-nums">{preview.value}</span>
                  </span>
                  <span
                    className={cn(
                      "block h-0.5 overflow-hidden rounded-full bg-foreground/10",
                      progressTone[preview.state],
                    )}
                  >
                    <span
                      className="block h-full rounded-full bg-current"
                      style={{ width: preview.width }}
                    />
                  </span>
                </span>
              ))}
            </span>
          ) : (
            !expanded &&
            strip.activity && (
              <span
                dir="auto"
                className="w-full truncate ps-5.5 text-2xs font-normal text-muted-foreground"
              >
                {strip.activity}
              </span>
            )
          )}
        </CollapsibleTrigger>
        {single && <TransferDisplayMenu task={single} />}
        {onDismiss && single && <DismissProgress onClick={() => onDismiss(single.id)} />}
      </div>
      {!compare && (
        <div className={cn("h-0.5 bg-foreground/10", progressTone[strip.state])}>
          <div
            className="h-full bg-current transition-[width] duration-300 ease-out"
            style={{ width: strip.width }}
          />
        </div>
      )}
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
  const overview = progressOverview(
    tasks,
    useMessages(),
    threadId,
    useAtomValue(transferPreferencesAtom),
  );
  const [userExpanded, setExpanded] = useState<boolean>();
  const expanded = userExpanded ?? overview.defaultExpanded;
  const [laneExpansion, setLaneExpansion] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  if (!overview.tasks.length) return null;
  const collapsible = !!threadId || monitor;
  const single = collapsible ? overview.single : undefined;
  return (
    <section aria-label={gt`Active progress`} className="@container text-xs text-foreground">
      <Collapsible open={!collapsible || expanded} onOpenChange={setExpanded}>
        {single ? (
          <div
            className={
              monitor
                ? "border-b"
                : "overflow-hidden rounded-xl bg-card ring-1 ring-border/70 ring-inset"
            }
          >
            <ProgressStrip
              flat={monitor}
              unified
              overview={overview}
              expanded={expanded}
              onDismiss={onDismiss}
            />
            <CollapsiblePanel animate>
              <div className="max-h-[40dvh] overflow-y-auto">
                <SingleBuildBody task={single} />
              </div>
            </CollapsiblePanel>
          </div>
        ) : (
          <>
            {collapsible ? (
              <ProgressStrip
                flat={monitor}
                overview={overview}
                expanded={expanded}
                onDismiss={onDismiss}
              />
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                <h2 className="text-sm font-semibold">{gt`Active Builds & Lanes`}</h2>
                <span className="text-muted-foreground tabular-nums">
                  <span className="@md:hidden">{overview.compact}</span>
                  <span className="hidden @md:inline">{overview.title}</span>
                </span>
              </div>
            )}
            <CollapsiblePanel animate={collapsible}>
              <div className={cn(collapsible && "max-h-[40dvh] overflow-y-auto")}>
                {overview.tasks.map((task, index) => {
                  const lanes = task.lanes.length;
                  const lanesExpanded =
                    laneExpansion.get(task.id) ?? task.ui?.presentation !== "compact";
                  return (
                    <BuildBranch key={task.id} last={index === overview.tasks.length - 1}>
                      <div
                        role="group"
                        aria-label={task.label}
                        className="rounded-2xl border border-border/70 bg-card px-3.5 py-3"
                      >
                        <Collapsible
                          open={lanesExpanded}
                          onOpenChange={(open) =>
                            setLaneExpansion((prev) => new Map(prev).set(task.id, open))
                          }
                        >
                          <ProgressRow
                            row={task}
                            action={
                              <div className="flex items-center gap-1">
                                <TransferDisplayMenu task={task} />
                                {lanes > 0 && (
                                  <CollapsibleTrigger
                                    aria-label={
                                      lanesExpanded
                                        ? gt`Collapse lanes for ${{ build: task.label }}`
                                        : gt`Expand lanes for ${{ build: task.label }}`
                                    }
                                    className="inline-flex shrink-0 items-center gap-1 rounded-md bg-foreground/5 px-1.5 py-1 text-2xs font-medium text-muted-foreground hover:bg-foreground/10 hover:text-foreground"
                                  >
                                    <span>
                                      {gt`${plural({ lanes }, { one: part`${{ lanes }} lane`, other: part`${{ lanes }} lanes` })}`}
                                    </span>
                                    <ChevronRightIcon
                                      className={cn(
                                        "size-3 motion-safe:transition-transform",
                                        lanesExpanded && "rotate-90",
                                      )}
                                    />
                                  </CollapsibleTrigger>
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
                          {lanes > 0 && (
                            <CollapsiblePanel>
                              <BuildLanes task={task} />
                            </CollapsiblePanel>
                          )}
                        </Collapsible>
                      </div>
                    </BuildBranch>
                  );
                })}
              </div>
            </CollapsiblePanel>
          </>
        )}
      </Collapsible>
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
  const overview = progressOverview(
    query.data?.tasks ?? [],
    m,
    undefined,
    useAtomValue(transferPreferencesAtom),
  );
  const first = overview.tasks[0];
  if (!first) return null;
  const content = (
    <ProgressOverview
      monitor={!pill}
      tasks={query.data?.tasks ?? []}
      environmentId={environmentId}
      onJump={() => setOpen(false)}
    />
  );
  if (!pill) return content;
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
        <ProgressRing percent={overview.summary.percent} />
        {overview.pill}
      </PopoverTrigger>
      <PopoverPopup side="top" align="end">
        <div className="w-[min(42rem,80vw)]">{content}</div>
      </PopoverPopup>
    </Popover>
  );
}
