import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowLeftIcon,
  ArrowUpRightIcon,
  ChevronDownIcon,
  FileDiffIcon,
  KanbanIcon,
  MessageSquareIcon,
} from "lucide-react";
import { lazy, Suspense, useState } from "react";

import { useWorkspaceRevision } from "~/hooks/useWorkspaceRevision";
import type { SideChatParentPanel } from "~/lib/sideChatPane";
import { cn } from "~/lib/utils";
import type { ProviderInstanceEntry } from "~/providerInstances";
import { useQuietThreadProjection, useThreadCheckpointSummaries } from "~/state/entities";
import { deriveWorkspaceMutationId } from "@t3tools/client-runtime/state/threads";
import SideThreadPane from "../chat/SideThreadPane";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import {
  groupWorkerCardsByColumn,
  type CoordinatorWorkerCardModel,
  type WorkerKanbanColumn,
} from "./coordinatorHub.logic";
import type { CoordinatorBoardScope } from "./coordinatorHubStore";
import { CoordinatorWorkerCard } from "./CoordinatorWorkerCard";

const DiffPanel = lazy(() => import("../DiffPanel"));

export type CoordinatorRightPaneMode =
  | { readonly kind: "board" }
  | { readonly kind: "diff"; readonly workerRef: ScopedThreadRef }
  | { readonly kind: "thread"; readonly workerRef: ScopedThreadRef };

const COLUMN_META: ReadonlyArray<{
  readonly key: WorkerKanbanColumn;
  readonly label: string;
  readonly dotClassName: string;
  readonly defaultCollapsed?: boolean;
}> = [
  {
    key: "needs_attention",
    label: msg("Needs you"),
    dotClassName: "bg-warning",
  },
  {
    key: "running",
    label: msg("In progress"),
    dotClassName: "bg-info",
  },
  {
    key: "completed",
    label: msg("Ready for review"),
    dotClassName: "bg-success",
  },
  {
    key: "failed",
    label: msg("Failed / stopped"),
    dotClassName: "bg-destructive",
  },
];

function EmbeddedWorkerDiffView(props: { readonly threadRef: ScopedThreadRef }) {
  const projection = useQuietThreadProjection(props.threadRef)?.projection ?? null;
  const checkpoints = useThreadCheckpointSummaries(props.threadRef);
  const mutationId = projection
    ? deriveWorkspaceMutationId(
        projection.visibleTurnItems,
        checkpoints.at(-1)?.completedAt ?? null,
      )
    : null;
  const revision = useWorkspaceRevision({
    threadKey: scopedThreadKey(props.threadRef),
    unloaded: projection === null,
    mutationId,
  });

  return (
    <Suspense fallback={null}>
      <DiffPanel
        key={scopedThreadKey(props.threadRef)}
        mode="embedded"
        threadRef={props.threadRef}
        composerDraftTarget={props.threadRef}
        workspaceMutationId={revision.revision}
        visible
      />
    </Suspense>
  );
}

export interface CoordinatorKanbanWallProps {
  readonly mode: CoordinatorRightPaneMode;
  readonly scope: CoordinatorBoardScope;
  readonly coordinatorRef: ScopedThreadRef | null;
  readonly cards: ReadonlyArray<CoordinatorWorkerCardModel>;
  readonly dispatchedCount: number;
  readonly projectTotalCount: number;
  readonly providerEntriesByEnvironment: ReadonlyMap<
    string,
    ReadonlyMap<string, ProviderInstanceEntry>
  >;
  readonly stoppingCardId: string | null;
  readonly canOperate: boolean;
  readonly parentPanel: SideChatParentPanel | null;
  readonly onScopeChange: (scope: CoordinatorBoardScope) => void;
  readonly onModeChange: (mode: CoordinatorRightPaneMode) => void;
  readonly onOpenMainView: (threadRef: ScopedThreadRef) => void;
  readonly onStopWorker: (card: CoordinatorWorkerCardModel) => void;
}

export function CoordinatorKanbanWall(props: CoordinatorKanbanWallProps) {
  const { mode, scope, cards, coordinatorRef } = props;
  const gt = useGT();
  const m = useMessages();
  const [collapsedColumns, setCollapsedColumns] = useState<ReadonlySet<WorkerKanbanColumn>>(
    () => new Set(),
  );

  const grouped = groupWorkerCardsByColumn(cards);
  const diffableCards = cards.filter(
    (card): card is CoordinatorWorkerCardModel & { readonly threadRef: ScopedThreadRef } =>
      card.threadRef !== null,
  );
  const activeWorkerKey = mode.kind === "board" ? null : scopedThreadKey(mode.workerRef);
  const activeCard =
    activeWorkerKey === null
      ? null
      : (diffableCards.find((card) => scopedThreadKey(card.threadRef) === activeWorkerKey) ?? null);

  const toggleColumn = (column: WorkerKanbanColumn) => {
    setCollapsedColumns((current) => {
      const next = new Set(current);
      if (!next.delete(column)) next.add(column);
      return next;
    });
  };

  const resolveProviderLabel = (card: CoordinatorWorkerCardModel): string | null => {
    if (!card.providerInstanceId || !card.threadRef) return card.providerInstanceId;
    const entry = props.providerEntriesByEnvironment
      .get(card.threadRef.environmentId)
      ?.get(card.providerInstanceId);
    return entry?.displayName ?? card.providerInstanceId;
  };

  const handleOpenDiffForCard = (card: CoordinatorWorkerCardModel) => {
    if (!card.threadRef) return;
    props.onModeChange({ kind: "diff", workerRef: card.threadRef });
  };

  const handleOpenThreadForCard = (card: CoordinatorWorkerCardModel) => {
    if (!card.threadRef) return;
    props.onModeChange({ kind: "thread", workerRef: card.threadRef });
  };

  const handleSelectDiffWorker = (nextKey: string | null) => {
    if (!nextKey) return;
    const matched = diffableCards.find((card) => scopedThreadKey(card.threadRef) === nextKey);
    if (matched) props.onModeChange({ kind: "diff", workerRef: matched.threadRef });
  };

  const firstDiffable = diffableCards[0] ?? null;

  return (
    <aside
      data-testid="coordinator-kanban-wall"
      className="flex h-full min-h-0 flex-col border-l border-border/70 bg-background"
    >
      <div className="flex h-10 shrink-0 items-center gap-1.5 border-b border-border/70 px-2.5">
        <div className="flex items-center gap-1">
          <Button
            size="xs"
            variant={mode.kind === "board" ? "secondary" : "ghost-muted"}
            onClick={() => props.onModeChange({ kind: "board" })}
          >
            <KanbanIcon aria-hidden />
            <T>
              Board (<Var>{cards.length}</Var>)
            </T>
          </Button>
          <Button
            size="xs"
            variant={mode.kind === "diff" ? "secondary" : "ghost-muted"}
            disabled={mode.kind !== "diff" && firstDiffable === null}
            onClick={() => {
              if (mode.kind === "thread") {
                props.onModeChange({ kind: "diff", workerRef: mode.workerRef });
              } else if (mode.kind === "board" && firstDiffable !== null) {
                props.onModeChange({ kind: "diff", workerRef: firstDiffable.threadRef });
              }
            }}
          >
            <FileDiffIcon aria-hidden />
            <T>Diff</T>
          </Button>
          {mode.kind === "thread" ? (
            <Button size="xs" variant="secondary">
              <MessageSquareIcon aria-hidden />
              <T>Worker</T>
            </Button>
          ) : null}
        </div>

        <div className="ml-auto flex items-center gap-1">
          {grouped.needs_attention.length > 0 ? (
            <Badge size="sm" variant="warning">
              <T>
                <Var>{grouped.needs_attention.length}</Var> waiting
              </T>
            </Badge>
          ) : null}
          {grouped.running.length > 0 ? (
            <Badge size="sm" variant="info">
              <T>
                <Var>{grouped.running.length}</Var> running
              </T>
            </Badge>
          ) : null}
        </div>
      </div>

      {mode.kind === "board" ? (
        <>
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/50 px-2.5 py-1.5">
            <div className="flex items-center gap-1">
              <Button
                size="micro"
                variant={scope === "coordinator" ? "secondary" : "ghost-muted"}
                onClick={() => props.onScopeChange("coordinator")}
              >
                <T>
                  Dispatched (<Var>{props.dispatchedCount}</Var>)
                </T>
              </Button>
              <Button
                size="micro"
                variant={scope === "project" ? "secondary" : "ghost-muted"}
                onClick={() => props.onScopeChange("project")}
              >
                <T>
                  All project (<Var>{props.projectTotalCount}</Var>)
                </T>
              </Button>
            </div>
            <span className="text-2xs tabular-nums text-muted-foreground">
              <T>
                <Var>{grouped.completed.length}</Var> done
              </T>
            </span>
          </div>

          <ScrollArea className="min-h-0 flex-1">
            <div className="flex flex-col gap-3 p-2.5">
              {cards.length === 0 ? (
                <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-border/80 bg-muted/20 px-4 py-8 text-center">
                  <KanbanIcon aria-hidden className="mb-2 size-6 text-muted-foreground/70" />
                  <p className="text-xs font-medium text-foreground">
                    {scope === "coordinator" ? (
                      <T>No dispatched workers yet</T>
                    ) : (
                      <T>No worker tasks in this project</T>
                    )}
                  </p>
                  <p className="mt-1 max-w-xs text-2xs leading-relaxed text-muted-foreground">
                    <T>
                      Describe your goal to the Coordinator on the left. Parallel workers it
                      dispatches appear here with live status and one-click Diff review.
                    </T>
                  </p>
                  {scope === "coordinator" && props.projectTotalCount > 0 ? (
                    <div className="mt-3">
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => props.onScopeChange("project")}
                      >
                        <T>
                          Show all project threads (<Var>{props.projectTotalCount}</Var>)
                        </T>
                      </Button>
                    </div>
                  ) : null}
                </div>
              ) : (
                COLUMN_META.map((column) => {
                  const columnCards = grouped[column.key];
                  if (columnCards.length === 0) return null;
                  const collapsed = collapsedColumns.has(column.key);
                  return (
                    <section key={column.key} className="flex flex-col gap-1.5">
                      <button
                        type="button"
                        aria-expanded={!collapsed}
                        onClick={() => toggleColumn(column.key)}
                        className="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-1 py-1 text-left text-2xs font-semibold tracking-wide text-muted-foreground uppercase hover:bg-accent/50 hover:text-foreground"
                      >
                        <ChevronDownIcon
                          aria-hidden
                          className={cn(
                            "size-3 shrink-0 transition-transform",
                            collapsed && "-rotate-90",
                          )}
                        />
                        <span
                          aria-hidden
                          className={cn("size-1.5 shrink-0 rounded-full", column.dotClassName)}
                        />
                        <span className="min-w-0 flex-1 truncate">{m(column.label)}</span>
                        <span className="shrink-0 tabular-nums">{columnCards.length}</span>
                      </button>
                      {collapsed ? null : (
                        <div className="flex flex-col gap-2">
                          {columnCards.map((card) => (
                            <CoordinatorWorkerCard
                              key={card.id}
                              card={card}
                              providerLabel={resolveProviderLabel(card)}
                              selected={
                                card.threadRef !== null &&
                                activeWorkerKey === scopedThreadKey(card.threadRef)
                              }
                              stopping={props.stoppingCardId === card.id}
                              canOperate={props.canOperate}
                              onInspectDiff={handleOpenDiffForCard}
                              onInspectThread={handleOpenThreadForCard}
                              onOpenMainView={(target) => {
                                if (target.threadRef) props.onOpenMainView(target.threadRef);
                              }}
                              onStop={props.onStopWorker}
                            />
                          ))}
                        </div>
                      )}
                    </section>
                  );
                })
              )}
            </div>
          </ScrollArea>
        </>
      ) : mode.kind === "diff" ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex shrink-0 items-center gap-1.5 border-b border-border/60 bg-muted/20 px-2 py-1.5">
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Back to board`}
              onClick={() => props.onModeChange({ kind: "board" })}
            >
              <ArrowLeftIcon aria-hidden />
            </Button>
            <div className="min-w-0 flex-1">
              <Select
                value={activeWorkerKey}
                onValueChange={handleSelectDiffWorker}
                disabled={diffableCards.length === 0}
              >
                <SelectTrigger size="xs">
                  <SelectValue>{activeCard?.title ?? gt`Select worker`}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {diffableCards.map((card) => {
                    const key = scopedThreadKey(card.threadRef);
                    return (
                      <SelectItem key={key} value={key}>
                        {card.title}
                      </SelectItem>
                    );
                  })}
                </SelectPopup>
              </Select>
            </div>
            <Button
              size="xs"
              variant="ghost"
              onClick={() => props.onModeChange({ kind: "thread", workerRef: mode.workerRef })}
            >
              <MessageSquareIcon aria-hidden />
              <T>Chat</T>
            </Button>
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Open worker thread in main view`}
              onClick={() => props.onOpenMainView(mode.workerRef)}
            >
              <ArrowUpRightIcon aria-hidden />
            </Button>
          </div>
          <div className="min-h-0 flex-1 overflow-hidden">
            <EmbeddedWorkerDiffView threadRef={mode.workerRef} />
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex shrink-0 items-center gap-1.5 border-b border-border/60 bg-muted/20 px-2 py-1.5">
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Back to board`}
              onClick={() => props.onModeChange({ kind: "board" })}
            >
              <ArrowLeftIcon aria-hidden />
            </Button>
            <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
              {activeCard?.title ?? gt`Worker thread`}
            </span>
            <Button
              size="xs"
              variant="outline"
              onClick={() => props.onModeChange({ kind: "diff", workerRef: mode.workerRef })}
            >
              <FileDiffIcon aria-hidden />
              <T>Diff</T>
            </Button>
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Open worker thread in main view`}
              onClick={() => props.onOpenMainView(mode.workerRef)}
            >
              <ArrowUpRightIcon aria-hidden />
            </Button>
          </div>
          <div className="min-h-0 flex-1 overflow-hidden">
            {coordinatorRef !== null &&
            coordinatorRef.environmentId === mode.workerRef.environmentId &&
            props.parentPanel !== null ? (
              <SideThreadPane
                key={scopedThreadKey(mode.workerRef)}
                parentRef={coordinatorRef}
                surface={{
                  id: `thread:${mode.workerRef.threadId}`,
                  kind: "thread",
                  threadId: mode.workerRef.threadId as ThreadId,
                }}
                parentPanel={props.parentPanel}
                onClose={() => props.onModeChange({ kind: "board" })}
                onBackToSubagents={() => props.onModeChange({ kind: "board" })}
                onOpenInMainView={() => props.onOpenMainView(mode.workerRef)}
              />
            ) : (
              <div className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center">
                <p className="text-xs text-muted-foreground">
                  <T>Start or select a Coordinator thread first, or open this worker directly.</T>
                </p>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => props.onOpenMainView(mode.workerRef)}
                >
                  <ArrowUpRightIcon aria-hidden />
                  <T>Open in main view</T>
                </Button>
              </div>
            )}
          </div>
        </div>
      )}
    </aside>
  );
}
