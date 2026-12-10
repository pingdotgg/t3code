import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  aggregateThreadTrace,
  mergeLiveProjectionIntoTrace,
  type TraceFailedItemEntry,
  type TraceFileActivity,
  type TraceLaneMark,
  type TraceTaskItem,
} from "@t3tools/client-runtime/state/thread-trace";
import type {
  OrchestrationV2TraceItemAction,
  RunId,
  ScopedThreadRef,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  AlertCircleIcon,
  ChartNoAxesGanttIcon,
  ClockIcon,
  FileCode2Icon,
  GitForkIcon,
  LayersIcon,
  RefreshCwIcon,
  WrenchIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { Skeleton } from "~/components/ui/skeleton";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { useDiffPanelStore } from "~/diffPanelStore";
import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { useQuietThreadProjection, useServerConfigs } from "~/state/entities";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import { buildThreadRouteParams } from "~/threadRoutes";
import { revealTimelineItem } from "./timelineItemReveal";
import { TraceDagView } from "./trace/TraceDagView";
import { TraceFilesView } from "./trace/TraceFilesView";
import { TraceHeaderTiles, type TraceTelemetryTarget } from "./trace/TraceHeaderTiles";
import { TraceSwimlaneView } from "./trace/TraceSwimlaneView";
import { TraceToolsView } from "./trace/TraceToolsView";

type TraceSubTab = TraceTelemetryTarget;

const ACTIVE_SUBAGENT_REFRESH_INTERVAL_MS = 3_000;

function isSubagentStatusActive(status: string): boolean {
  return (
    status === "running" || status === "pending" || status === "waiting" || status === "queued"
  );
}

function TraceLoadingSkeleton() {
  return (
    <div data-testid="thread-trace-loading" className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3 py-1.5">
        <Skeleton className="h-6 w-56" />
        <Skeleton className="size-6" />
      </div>
      <div className="flex shrink-0 flex-col gap-2 border-b border-border/60 px-3 py-2.5">
        <div className="flex items-center justify-between">
          <Skeleton className="h-4 w-28" />
          <Skeleton shape="pill" className="h-4 w-14" />
        </div>
        <Skeleton shape="pill" className="h-1.5 w-full" />
        <div className="grid grid-cols-4 gap-2 pt-1">
          <Skeleton className="h-8" />
          <Skeleton className="h-8" />
          <Skeleton className="h-8" />
          <Skeleton className="h-8" />
        </div>
      </div>
      <div className="flex flex-1 flex-col gap-2 p-3">
        <div className="flex items-center gap-3">
          <Skeleton className="h-7 w-40" />
          <Skeleton className="h-5 flex-1" />
        </div>
        <div className="flex items-center gap-3 pl-3">
          <Skeleton className="h-7 w-36" />
          <Skeleton className="h-5 w-1/2" />
        </div>
        <div className="flex items-center gap-3 pl-3">
          <Skeleton className="h-7 w-36" />
          <Skeleton className="h-5 w-2/3" />
        </div>
      </div>
    </div>
  );
}

export function ThreadTracePanel(props: {
  readonly threadRef: ScopedThreadRef;
  readonly workspaceRoot: string | undefined;
  readonly visible: boolean;
}) {
  const configs = useServerConfigs();
  if (configs.get(props.threadRef.environmentId) === undefined) return null;
  return <EnabledThreadTracePanel {...props} />;
}

function EnabledThreadTracePanel(props: {
  readonly threadRef: ScopedThreadRef;
  readonly workspaceRoot: string | undefined;
  readonly visible: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const { threadRef, workspaceRoot, visible } = props;
  const { environmentId, threadId } = threadRef;

  const [activeTab, setActiveTab] = useState<TraceSubTab>("timeline");
  const [foldBursts, setFoldBursts] = useState(true);
  const [actionFilter, setActionFilter] = useState<
    OrchestrationV2TraceItemAction | "failure" | null
  >(null);
  const [collapsedAgentIds, setCollapsedAgentIds] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const traceQuery = useEnvironmentQuery(
    orchestrationEnvironment.threadTrace({
      environmentId,
      input: { threadId },
    }),
    messages,
  );
  const liveProjection = useQuietThreadProjection(threadRef)?.projection ?? null;

  // Compute whether server trace data is missing any live subagent/workflow child threads
  // or lags behind a subagent status/timestamp transition (including across tab unmount/remount).
  const serverData = traceQuery.data;
  const serverThreadIds = new Set(serverData?.threads.map((thread) => thread.threadId) ?? []);
  const serverRootSubagents = new Map(
    (serverData?.threads.find((thread) => thread.threadId === threadId)?.subagents ?? []).map(
      (sub) => [sub.id, sub] as const,
    ),
  );
  const liveSubagents = liveProjection?.subagents ?? [];
  const subagentSyncParts: string[] = [];
  let needsSubagentSync = false;
  for (const sub of liveSubagents) {
    const serverSub = serverRootSubagents.get(sub.id);
    const liveUpdatedMs = DateTime.toEpochMillis(sub.updatedAt);
    const serverUpdatedMs = serverSub ? DateTime.toEpochMillis(serverSub.updatedAt) : -1;
    if (
      sub.childThreadId !== null &&
      serverData !== null &&
      !serverThreadIds.has(sub.childThreadId)
    ) {
      needsSubagentSync = true;
    }
    if (
      serverData !== null &&
      (serverSub === undefined ||
        serverSub.status !== sub.status ||
        liveUpdatedMs > serverUpdatedMs)
    ) {
      needsSubagentSync = true;
    }
    subagentSyncParts.push(`${sub.id}:${sub.status}:${liveUpdatedMs}:${sub.childThreadId ?? ""}`);
    for (const wfAgent of sub.workflow?.agents ?? []) {
      if (
        wfAgent.childThreadId !== undefined &&
        serverData !== null &&
        !serverThreadIds.has(wfAgent.childThreadId)
      ) {
        needsSubagentSync = true;
      }
      subagentSyncParts.push(
        `wf:${sub.id}:${wfAgent.index}:${wfAgent.state}:${wfAgent.toolCalls ?? 0}:${wfAgent.childThreadId ?? ""}`,
      );
    }
  }
  const subagentSyncSignature = subagentSyncParts.join("|");
  const lastRefreshedSyncSigRef = useRef<string | null>(null);
  const refreshTrace = traceQuery.refresh;
  const queryPending = traceQuery.isPending;

  // Refresh trace whenever live subagents are missing from or newer than the fetched trace snapshot.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches missing or newly updated child subagent traces when live projection advances ahead of cached RPC data
  useEffect(() => {
    if (!visible || queryPending || !needsSubagentSync) return;
    if (lastRefreshedSyncSigRef.current === subagentSyncSignature) return;
    lastRefreshedSyncSigRef.current = subagentSyncSignature;
    refreshTrace();
  }, [visible, queryPending, needsSubagentSync, subagentSyncSignature, refreshTrace]);

  const effectiveTrace = mergeLiveProjectionIntoTrace(serverData, liveProjection, nowMs);
  const summary =
    effectiveTrace !== null
      ? aggregateThreadTrace(effectiveTrace, {
          nowMs,
          foldBursts,
          workspaceRoot,
          collapsedAgentIds,
          actionFilter,
          isTraceLoading: traceQuery.isPending,
          resolve: messages,
        })
      : null;

  const isActive = summary?.isActive === true;
  const hasActiveSubagents =
    liveSubagents.some(
      (sub) =>
        isSubagentStatusActive(sub.status) ||
        (sub.workflow?.agents.some((agent) => isSubagentStatusActive(agent.state)) ?? false),
    ) ||
    (summary?.allAgents.some((agent) => agent.kind !== "root" && agent.isActive) ?? false);

  // Calm 1s wall-clock update ONLY while a run is active AND the panel is visible; zero timers when settled.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- updates elapsed wall time and quiet/stalled state at 1Hz only while a run is actively executing and visible
  useEffect(() => {
    if (!isActive || !visible) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [isActive, visible]);

  // Calm 3s trace refresh ONLY while subagents are actively executing AND the panel is visible,
  // so running child threads stream their tool calls into Timeline, DAG, Files, and Tools.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- streams live child subagent tool activity while subagents are actively running and visible
  useEffect(() => {
    if (!hasActiveSubagents || !visible) return;
    const timer = window.setInterval(() => {
      refreshTrace();
    }, ACTIVE_SUBAGENT_REFRESH_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [hasActiveSubagents, visible, refreshTrace]);

  const openSubagentThread = (childThreadId: ThreadId, inMainView: boolean) => {
    if (childThreadId === threadId) return;
    if (inMainView) {
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(environmentId, childThreadId)),
      });
      return;
    }
    useRightPanelStore.getState().openThread(threadRef, childThreadId);
  };

  const jumpToChatItem = (target: {
    readonly threadId: ThreadId;
    readonly itemId: TurnItemId;
    readonly runId: RunId | null;
    readonly childThreadId?: ThreadId | undefined;
  }) => {
    if (target.childThreadId !== undefined && target.childThreadId !== threadId) {
      openSubagentThread(target.childThreadId, false);
      return;
    }
    if (target.threadId !== threadId) {
      openSubagentThread(target.threadId, false);
      return;
    }
    revealTimelineItem(scopedThreadKey(threadRef), {
      itemId: target.itemId,
      runId: target.runId,
    });
  };

  const handleClickMark = (mark: TraceLaneMark) => {
    jumpToChatItem({
      threadId: mark.threadId,
      itemId: mark.primaryItemId,
      runId: mark.runId,
      childThreadId: mark.childThreadId,
    });
  };

  const handleClickTaskItem = (item: TraceTaskItem) => {
    jumpToChatItem({
      threadId: item.threadId,
      itemId: item.id,
      runId: item.runId,
      childThreadId: item.childThreadId,
    });
  };

  const handleSelectFailedItem = (item: TraceFailedItemEntry) => {
    jumpToChatItem({
      threadId: item.threadId,
      itemId: item.id,
      runId: item.runId,
    });
  };

  const handleOpenFileDiff = (file: TraceFileActivity) => {
    const diffStore = useDiffPanelStore.getState();
    if (file.latestRunId !== null) {
      diffStore.selectTurn(threadRef, file.latestRunId, file.path);
    } else {
      diffStore.selectGitScope(threadRef, "branch");
    }
    useRightPanelStore.getState().open(threadRef, "diff");
  };

  const handleOpenFilePreview = (relativePath: string) => {
    useRightPanelStore.getState().openFile(threadRef, relativePath);
  };

  const toggleCollapseAgent = (agentId: string) => {
    setCollapsedAgentIds((current) => {
      const next = new Set(current);
      if (next.has(agentId)) next.delete(agentId);
      else next.add(agentId);
      return next;
    });
  };

  if (summary === null) {
    if (traceQuery.isPending) {
      return <TraceLoadingSkeleton />;
    }
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2.5 p-6 text-center">
        <ChartNoAxesGanttIcon aria-hidden className="size-6 text-muted-foreground/55" />
        <div className="flex flex-col gap-1">
          <p className="text-sm font-medium text-foreground">
            {traceQuery.error !== null ? (
              <T>Could not load thread trace</T>
            ) : (
              <T>No trace activity yet</T>
            )}
          </p>
          <p className="max-w-xs text-xs text-muted-foreground">
            {traceQuery.error !== null ? (
              <T>Check your connection to this environment and try again.</T>
            ) : (
              <T>
                Tool calls, subagent graphs, file touches, and timing breakdowns will appear once
                this thread runs.
              </T>
            )}
          </p>
        </div>
        {traceQuery.error !== null ? (
          <Button size="xs" variant="outline" onClick={() => traceQuery.refresh()}>
            <T>Retry</T>
          </Button>
        ) : null}
      </div>
    );
  }

  return (
    <div
      data-testid="thread-trace-panel"
      className="@container flex h-full min-h-0 flex-col bg-background"
    >
      {/* Top toolbar: sub-tabs (Timeline, DAG, Files, Tools) + contextual controls */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3 py-1.5">
        <ToggleGroup
          aria-label={gt`Trace view`}
          size="segmented"
          variant="segmented"
          value={[activeTab]}
          onValueChange={(next) => {
            const picked = next[0] as TraceSubTab | undefined;
            if (picked) setActiveTab(picked);
          }}
        >
          <Toggle value="timeline">
            <ChartNoAxesGanttIcon aria-hidden className="size-3" />
            <T>Timeline</T>
          </Toggle>
          <Toggle value="dag">
            <GitForkIcon aria-hidden className="size-3" />
            {summary.allAgentCount > 1 ? (
              <T>
                DAG (<Var>{summary.allAgentCount}</Var>)
              </T>
            ) : (
              <T>DAG</T>
            )}
          </Toggle>
          <Toggle value="files">
            <FileCode2Icon aria-hidden className="size-3" />
            {summary.files.length > 0 ? (
              <T>
                Files (<Var>{summary.files.length}</Var>)
              </T>
            ) : (
              <T>Files</T>
            )}
          </Toggle>
          <Toggle value="tools">
            <WrenchIcon aria-hidden className="size-3" />
            <T>Tools</T>
          </Toggle>
        </ToggleGroup>

        <div className="flex shrink-0 items-center gap-1">
          {activeTab === "timeline" ? (
            <SharedTooltipTrigger
              render={
                <Button
                  aria-label={gt`Fold short call bursts`}
                  aria-pressed={foldBursts}
                  size="micro"
                  variant={foldBursts ? "secondary" : "ghost-muted"}
                  onClick={() => setFoldBursts((current) => !current)}
                >
                  <LayersIcon aria-hidden />
                  <span className="hidden @[430px]:inline">
                    <T>Fold bursts</T>
                  </span>
                </Button>
              }
              label={gt`Fold rapid consecutive short calls of the same kind into one mark`}
            />
          ) : null}
          <SharedTooltipTrigger
            render={
              <Button
                aria-label={gt`Refresh trace`}
                size="icon-xs"
                variant="ghost-muted"
                disabled={traceQuery.isPending}
                onClick={() => {
                  lastRefreshedSyncSigRef.current = null;
                  setNowMs(Date.now());
                  traceQuery.refresh();
                }}
              >
                <RefreshCwIcon
                  aria-hidden
                  className={cn(traceQuery.isPending && "motion-safe:animate-spin")}
                />
              </Button>
            }
            label={gt`Refresh trace`}
          />
        </div>
      </div>

      {/* Compact precision telemetry header */}
      <TraceHeaderTiles
        summary={summary}
        activeTab={activeTab}
        onNavigateTab={setActiveTab}
        onInspectFailures={() => {
          setActiveTab("timeline");
          setActionFilter("failure");
        }}
      />

      {/* Inline error notice when live root projection is shown but child trace fetch failed */}
      {traceQuery.error !== null && serverData === null ? (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-destructive/25 bg-destructive/6 px-3 py-1.5 text-3xs text-destructive">
          <span className="min-w-0 truncate">
            <T>Subagent trace history could not be loaded.</T>
          </span>
          <Button
            size="micro"
            variant="ghost-destructive"
            onClick={() => {
              lastRefreshedSyncSigRef.current = null;
              traceQuery.refresh();
            }}
          >
            <T>Retry</T>
          </Button>
        </div>
      ) : null}

      {/* Active sub-tab body */}
      {activeTab === "timeline" ? (
        <TraceSwimlaneView
          summary={summary}
          actionFilter={actionFilter}
          selectedAgentId={selectedAgentId}
          onSelectAgentId={setSelectedAgentId}
          onActionFilterChange={setActionFilter}
          onToggleCollapse={toggleCollapseAgent}
          onClickMark={handleClickMark}
          onClickTaskItem={handleClickTaskItem}
          onOpenSubagentThread={openSubagentThread}
        />
      ) : activeTab === "dag" ? (
        <TraceDagView
          summary={summary}
          selectedAgentId={selectedAgentId}
          onSelectAgentId={setSelectedAgentId}
          onClickMark={handleClickMark}
          onClickTaskItem={handleClickTaskItem}
          onOpenSubagentThread={openSubagentThread}
        />
      ) : activeTab === "files" ? (
        <TraceFilesView
          files={summary.files}
          onOpenDiff={handleOpenFileDiff}
          onOpenFile={handleOpenFilePreview}
        />
      ) : (
        <TraceToolsView
          summary={summary}
          onSelectFailedItem={handleSelectFailedItem}
          onSelectActionFilter={(action) => {
            setActionFilter(action);
            setActiveTab("timeline");
          }}
        />
      )}

      {/* Contextual legend & status footer (only where applicable, avoiding double footers on Files) */}
      {activeTab === "timeline" ||
      activeTab === "dag" ||
      summary.truncated ||
      summary.hasTruncatedItems ? (
        <footer className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border/60 bg-muted/15 px-3 py-1 text-3xs text-muted-foreground">
          {activeTab === "dag" ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
              <span className="inline-flex items-center gap-1">
                <span aria-hidden className="inline-block h-0.5 w-3 rounded-full bg-border" />
                <T>Spawn</T>
              </span>
              <span className="inline-flex items-center gap-1">
                <span
                  aria-hidden
                  className="inline-block h-0.5 w-3 rounded-full bg-trace-subagent-foreground/75"
                />
                <T>Phase</T>
              </span>
              <span className="inline-flex items-center gap-1">
                <span
                  aria-hidden
                  className="inline-block h-0 w-3 border-t border-dashed border-warning-foreground"
                />
                <T>File flow</T>
              </span>
              <span className="hidden text-muted-foreground/75 @[440px]:inline">
                <T>Click node to inspect steps</T>
              </span>
            </div>
          ) : activeTab === "timeline" ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
              <span className="inline-flex items-center gap-1">
                <AlertCircleIcon aria-hidden className="size-2.5 text-destructive" />
                <T>Failure</T>
              </span>
              <span className="inline-flex items-center gap-1">
                <span
                  aria-hidden
                  className="inline-block size-2 rounded-xs border border-trace-search-foreground bg-trace-search/15"
                />
                <T>No match</T>
              </span>
              <span className="inline-flex items-center gap-1">
                <ClockIcon aria-hidden className="size-2.5" />
                <T>&gt;30m idle</T>
              </span>
            </div>
          ) : (
            <span />
          )}
          {summary.truncated || summary.hasTruncatedItems ? (
            <span className="font-medium text-warning-foreground">
              <T>Bounded view</T>
            </span>
          ) : null}
        </footer>
      ) : null}
    </div>
  );
}
