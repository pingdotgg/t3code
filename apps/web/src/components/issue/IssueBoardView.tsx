import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import { issueEntryKey } from "@t3tools/client-runtime/state/issues";
import type { IssueListState } from "@t3tools/contracts";
import {
  dependencyNeighborhood,
  ISSUE_WORKFLOW_STAGES,
  resolveIssueWorkflowStage,
  unresolvedOpenQuestions,
  visibleIssueLabels,
  type IssueDependencyGraph,
  type IssueWorkflowStage,
  type OpenIssueWorkflowStage,
} from "@t3tools/shared/issuePlanning";
import {
  ArrowUpRightIcon,
  CircleHelpIcon,
  ListChecksIcon,
  LockIcon,
  MessageSquareIcon,
  PlusIcon,
  RouteIcon,
} from "lucide-react";
import { T, part, plural, useGT, useMessages } from "gt-react";
import { useState, type DragEvent } from "react";

import { cn } from "~/lib/utils";
import { formatRelativeTimeLabel } from "~/timestampFormat";

import {
  PullRequestActorAvatar,
  PullRequestLabelChip,
} from "../pullRequest/pullRequestPresentation";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { IssueRowTarget } from "./IssueRow";
import { issueReadinessPresentation, issueStagePresentation } from "./issueWorkflowPresentation";

const DRAG_MIME = "application/x-t3-issue-id";

export function boardEntryId(
  entry: Pick<EnvironmentIssueEntry, "environmentId" | "projectId" | "host" | "scope" | "key">,
): string {
  return `${entry.environmentId}:${issueEntryKey(entry)}`;
}

function shortScopeName(scope: string): string {
  const tail = scope.split("/").at(-1);
  return tail && tail.length > 0 ? tail : scope;
}

export function IssueBoardView({
  entries,
  allEntries,
  graph,
  optimisticStages,
  selectedId,
  statusFilter,
  showScope,
  canCreate,
  onSelect,
  onIntent,
  onMoveStage,
  onQuickCreate,
  onShowClosed,
}: {
  entries: ReadonlyArray<EnvironmentIssueEntry>;
  allEntries?: ReadonlyArray<EnvironmentIssueEntry>;
  graph: IssueDependencyGraph;
  optimisticStages: ReadonlyMap<string, IssueWorkflowStage>;
  selectedId: string | null;
  statusFilter: IssueListState;
  showScope: boolean;
  canCreate: boolean;
  onSelect: (entry: IssueRowTarget) => void;
  onIntent?: (entry: IssueRowTarget | null) => void;
  onMoveStage: (entry: EnvironmentIssueEntry, nextStage: IssueWorkflowStage) => void;
  onQuickCreate?: (stage: OpenIssueWorkflowStage) => void;
  onShowClosed?: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const [dragOverStage, setDragOverStage] = useState<IssueWorkflowStage | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [tracedId, setTracedId] = useState<string | null>(null);

  const entryById = new Map(
    (allEntries ?? entries).map((entry) => [boardEntryId(entry), entry] as const),
  );
  const byStage = new Map<IssueWorkflowStage, Array<EnvironmentIssueEntry>>(
    ISSUE_WORKFLOW_STAGES.map((stage) => [stage, []]),
  );
  for (const entry of entries) {
    const id = boardEntryId(entry);
    const stage = optimisticStages.get(id) ?? resolveIssueWorkflowStage(entry);
    byStage.get(stage)?.push(entry);
  }

  const tracedNeighborhood = tracedId ? dependencyNeighborhood(graph, tracedId) : null;
  const traceOf = (id: string): "self" | "up" | "down" | "off" | undefined => {
    if (!tracedId || !tracedNeighborhood) return undefined;
    if (id === tracedId) return "self";
    if (tracedNeighborhood.up.has(id)) return "up";
    if (tracedNeighborhood.down.has(id)) return "down";
    return "off";
  };

  const hoverEntry = (entry: EnvironmentIssueEntry | null) => {
    onIntent?.(entry);
    if (!entry) {
      setTracedId(null);
      return;
    }
    const id = boardEntryId(entry);
    const hood = dependencyNeighborhood(graph, id);
    setTracedId(hood.up.size + hood.down.size > 0 ? id : null);
  };

  const handleDrop = (event: DragEvent, targetStage: IssueWorkflowStage) => {
    event.preventDefault();
    setDragOverStage(null);
    const id = event.dataTransfer.getData(DRAG_MIME) || draggingId;
    setDraggingId(null);
    if (!id) return;
    const entry = entryById.get(id);
    if (!entry) return;
    const currentStage = optimisticStages.get(id) ?? resolveIssueWorkflowStage(entry);
    if (currentStage === targetStage) return;
    onMoveStage(entry, targetStage);
  };

  return (
    <div
      className="flex h-full min-h-0 flex-1 items-stretch gap-3 overflow-x-auto pb-1"
      onMouseLeave={() => setTracedId(null)}
    >
      {ISSUE_WORKFLOW_STAGES.map((stage) => {
        const meta = issueStagePresentation(stage, resolve);
        const cards = byStage.get(stage) ?? [];
        const isOver = dragOverStage === stage;
        return (
          <section
            key={stage}
            aria-label={meta.label}
            data-board-stage={stage}
            onDragOver={(event) => {
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
              if (dragOverStage !== stage) setDragOverStage(stage);
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                setDragOverStage((current) => (current === stage ? null : current));
              }
            }}
            onDrop={(event) => handleDrop(event, stage)}
            className={cn(
              "flex h-full max-h-full min-h-0 w-72 min-w-64 shrink-0 flex-1 flex-col overflow-hidden rounded-xl border transition-colors",
              isOver ? "border-primary/60 bg-accent/40" : "border-border/60 bg-muted/20",
            )}
          >
            <header className="flex shrink-0 items-center gap-2 border-b border-border/50 px-3 py-2.5">
              <meta.Icon aria-hidden className={cn("size-3.5 shrink-0", meta.toneClassName)} />
              <h2 className="min-w-0 flex-1 truncate text-xs font-semibold text-foreground">
                {meta.label}
              </h2>
              <span className="text-xs font-medium text-muted-foreground tabular-nums">
                {cards.length}
              </span>
              {stage !== "done" && canCreate && onQuickCreate ? (
                <SharedTooltipTrigger
                  render={
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={gt`Add to ${{ stage: meta.label }}`}
                      onClick={() => onQuickCreate(stage)}
                    />
                  }
                  label={gt`Add to ${{ stage: meta.label }}`}
                >
                  <PlusIcon aria-hidden className="size-3.5" />
                </SharedTooltipTrigger>
              ) : null}
            </header>

            <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-2">
              {cards.length === 0 ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border/50 px-3 py-6 text-center">
                  <p className="text-xs text-muted-foreground">
                    {stage === "done" && statusFilter === "open" ? (
                      <T>Drop an issue here to close it</T>
                    ) : (
                      meta.description
                    )}
                  </p>
                  {stage === "done" && statusFilter === "open" && onShowClosed ? (
                    <Button size="xs" variant="outline" onClick={onShowClosed}>
                      <T>Show closed issues</T>
                    </Button>
                  ) : null}
                </div>
              ) : (
                cards.map((entry) => {
                  const id = boardEntryId(entry);
                  const node = graph.nodeById.get(id);
                  const openQuestions = unresolvedOpenQuestions(entry.plan);
                  const tasksTotal = entry.plan?.tasksTotal ?? 0;
                  const tasksDone = entry.plan?.tasksDone ?? 0;
                  const openBlockers = node?.openBlockerIds ?? [];
                  const firstBlocker =
                    openBlockers.length === 1 ? entryById.get(openBlockers[0]!) : undefined;
                  const readiness = node
                    ? issueReadinessPresentation(node.readiness, resolve)
                    : null;
                  const labels = visibleIssueLabels(entry.labels);
                  const trace = traceOf(id);
                  const selected = selectedId === id;

                  return (
                    <article
                      key={id}
                      draggable
                      data-board-card={entry.displayKey}
                      data-trace={trace}
                      onDragStart={(event) => {
                        event.dataTransfer.setData(DRAG_MIME, id);
                        event.dataTransfer.effectAllowed = "move";
                        setDraggingId(id);
                      }}
                      onDragEnd={() => {
                        setDraggingId(null);
                        setDragOverStage(null);
                      }}
                      onMouseEnter={() => hoverEntry(entry)}
                      onMouseLeave={() => hoverEntry(null)}
                      onClick={() => onSelect(entry)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          onSelect(entry);
                        }
                      }}
                      tabIndex={0}
                      role="button"
                      aria-current={selected ? "true" : undefined}
                      className={cn(
                        "group flex cursor-pointer flex-col gap-2 rounded-lg border bg-card p-3 text-left shadow-2xs transition-all outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                        selected
                          ? "border-primary/70 ring-1 ring-inset ring-primary/30"
                          : trace === "up"
                            ? "border-warning/70 bg-warning-surface/40"
                            : trace === "down"
                              ? "border-primary/60 bg-accent/40"
                              : "border-border/70 hover:border-border hover:bg-accent/25",
                        draggingId === id && "opacity-50",
                        trace === "off" && "opacity-45",
                      )}
                    >
                      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                        {readiness ? (
                          <SharedTooltipTrigger
                            render={
                              <span
                                aria-label={readiness.label}
                                className={cn(
                                  "size-2 shrink-0 rounded-full",
                                  readiness.dotClassName,
                                )}
                              />
                            }
                            label={readiness.label}
                          />
                        ) : null}
                        <span className="shrink-0 font-mono font-medium">{entry.displayKey}</span>
                        {showScope ? (
                          <span className="min-w-0 truncate opacity-75">
                            {shortScopeName(entry.scope)}
                          </span>
                        ) : null}
                        <span className="flex-1" />
                        {node?.critical ? (
                          <SharedTooltipTrigger
                            render={
                              <span className="inline-flex shrink-0 items-center text-warning">
                                <RouteIcon aria-hidden className="size-3.5" />
                              </span>
                            }
                            label={gt`On the critical path`}
                          />
                        ) : null}
                        {node && node.unlocks > 0 ? (
                          <SharedTooltipTrigger
                            render={
                              <span className="inline-flex shrink-0 items-center gap-0.5 text-2xs font-medium text-muted-foreground tabular-nums">
                                <ArrowUpRightIcon aria-hidden className="size-3" />
                                {node.unlocks}
                              </span>
                            }
                            label={gt`${plural(
                              { count: node.unlocks },
                              {
                                one: part`Unblocks ${{ count: node.unlocks }} issue`,
                                other: part`Unblocks ${{ count: node.unlocks }} issues`,
                              },
                            )}`}
                          />
                        ) : null}
                      </div>

                      <div className="line-clamp-2 text-sm font-medium leading-snug text-foreground">
                        {entry.title}
                      </div>

                      {openQuestions > 0 || tasksTotal > 0 || openBlockers.length > 0 ? (
                        <div className="flex flex-wrap items-center gap-1.5">
                          {openQuestions > 0 ? (
                            <Badge variant="warning" size="sm">
                              <CircleHelpIcon aria-hidden className="size-3" />
                              <span>
                                {gt`${plural(
                                  { count: openQuestions },
                                  {
                                    one: part`${{ count: openQuestions }} open question`,
                                    other: part`${{ count: openQuestions }} open questions`,
                                  },
                                )}`}
                              </span>
                            </Badge>
                          ) : null}
                          {tasksTotal > 0 ? (
                            <Badge
                              variant={tasksDone === tasksTotal ? "success" : "secondary"}
                              size="sm"
                            >
                              <ListChecksIcon aria-hidden className="size-3" />
                              <span className="tabular-nums">
                                {tasksDone}/{tasksTotal}
                              </span>
                            </Badge>
                          ) : null}
                          {openBlockers.length > 0 ? (
                            <Badge variant="error" size="sm">
                              <LockIcon aria-hidden className="size-3" />
                              <span>
                                {firstBlocker
                                  ? gt`Blocked by ${{ key: firstBlocker.displayKey }}`
                                  : gt`${plural(
                                      { count: openBlockers.length },
                                      {
                                        one: part`${{ count: openBlockers.length }} blocker`,
                                        other: part`${{ count: openBlockers.length }} blockers`,
                                      },
                                    )}`}
                              </span>
                            </Badge>
                          ) : null}
                        </div>
                      ) : null}

                      {tasksTotal > 0 ? (
                        <div className="h-1 w-full overflow-hidden rounded-full bg-muted">
                          <div
                            className={cn(
                              "h-full rounded-full transition-all",
                              tasksDone === tasksTotal ? "bg-success" : "bg-primary/70",
                            )}
                            style={{ width: `${Math.round((tasksDone / tasksTotal) * 100)}%` }}
                          />
                        </div>
                      ) : null}

                      <div className="flex items-center gap-1.5 pt-0.5 text-xs text-muted-foreground">
                        {labels.length > 0 ? (
                          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
                            {labels.slice(0, 2).map((label) => (
                              <PullRequestLabelChip
                                key={label.name}
                                label={label}
                                className="max-w-28"
                              />
                            ))}
                            {labels.length > 2 ? (
                              <span className="shrink-0 text-2xs text-muted-foreground">
                                +{labels.length - 2}
                              </span>
                            ) : null}
                          </div>
                        ) : (
                          <span className="flex-1" />
                        )}

                        {entry.commentCount > 0 ? (
                          <span className="inline-flex shrink-0 items-center gap-0.5 tabular-nums">
                            <MessageSquareIcon aria-hidden className="size-3" />
                            {entry.commentCount}
                          </span>
                        ) : null}
                        {entry.assignees.length > 0 ? (
                          <span className="flex shrink-0 items-center -space-x-1">
                            {entry.assignees.slice(0, 2).map((assignee) => (
                              <PullRequestActorAvatar
                                key={assignee.login}
                                actor={assignee}
                                className="ring-1 ring-card"
                              />
                            ))}
                          </span>
                        ) : null}
                        <span className="shrink-0 text-2xs tabular-nums">
                          {formatRelativeTimeLabel(entry.updatedAt, undefined, resolve)}
                        </span>
                      </div>
                    </article>
                  );
                })
              )}
            </div>
          </section>
        );
      })}
    </div>
  );
}
