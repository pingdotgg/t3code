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
import { T, useGT, useMessages, Var } from "gt-react";
import { ChartNoAxesGanttIcon, LayersIcon, RefreshCwIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { Spinner } from "~/components/ui/spinner";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { useDiffPanelStore } from "~/diffPanelStore";
import { useRightPanelStore } from "~/rightPanelStore";
import { useQuietThreadProjection, useServerConfigs } from "~/state/entities";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import { buildThreadRouteParams } from "~/threadRoutes";
import { revealTimelineItem } from "./timelineItemReveal";
import { TraceFilesView } from "./trace/TraceFilesView";
import { TraceHeaderTiles } from "./trace/TraceHeaderTiles";
import { TraceSwimlaneView } from "./trace/TraceSwimlaneView";
import { TraceToolsView } from "./trace/TraceToolsView";

type TraceSubTab = "timeline" | "files" | "tools";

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
  const [nowMs, setNowMs] = useState(() => Date.now());

  const traceQuery = useEnvironmentQuery(
    orchestrationEnvironment.threadTrace({
      environmentId,
      input: { threadId },
    }),
    messages,
  );
  const liveProjection = useQuietThreadProjection(threadRef)?.projection ?? null;

  // Refresh trace once when a child subagent transitions to a settled state so child thread items appear.
  const settledSubagentsKey = (liveProjection?.subagents ?? [])
    .filter(
      (sub) =>
        sub.childThreadId !== null &&
        sub.status !== "running" &&
        sub.status !== "pending" &&
        sub.status !== "waiting",
    )
    .map((sub) => `${sub.id}:${sub.status}`)
    .join(",");

  const lastSettledKeyRef = useRef(settledSubagentsKey);
  const refreshTrace = traceQuery.refresh;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches newly settled child subagent traces once when a child transitions to terminal status
  useEffect(() => {
    if (settledSubagentsKey === lastSettledKeyRef.current) return;
    lastSettledKeyRef.current = settledSubagentsKey;
    if (settledSubagentsKey.length > 0) refreshTrace();
  }, [settledSubagentsKey, refreshTrace]);

  const effectiveTrace = mergeLiveProjectionIntoTrace(traceQuery.data, liveProjection, nowMs);
  const summary =
    effectiveTrace !== null
      ? aggregateThreadTrace(effectiveTrace, {
          nowMs,
          foldBursts,
          workspaceRoot,
          collapsedAgentIds,
          actionFilter,
          resolve: messages,
        })
      : null;

  const isActive = summary?.isActive === true;
  // Calm 1s wall-clock update ONLY while a run is active AND the panel is visible; zero timers when settled.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- updates elapsed wall time and quiet/stalled state at 1Hz only while a run is actively executing and visible
  useEffect(() => {
    if (!isActive || !visible) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [isActive, visible]);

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
      return (
        <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
          <Spinner size="sm" />
          <p className="text-xs text-muted-foreground">
            <T>Loading trace…</T>
          </p>
        </div>
      );
    }
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
        <ChartNoAxesGanttIcon aria-hidden className="size-6 text-muted-foreground/60" />
        <p className="text-sm font-medium text-foreground">
          {traceQuery.error !== null ? (
            <T>Could not load thread trace</T>
          ) : (
            <T>No trace activity yet</T>
          )}
        </p>
        {traceQuery.error !== null ? (
          <Button size="xs" variant="outline" onClick={() => traceQuery.refresh()}>
            <T>Retry</T>
          </Button>
        ) : null}
      </div>
    );
  }

  return (
    <div data-testid="thread-trace-panel" className="@container flex h-full min-h-0 flex-col">
      {/* Top toolbar: sub-tabs + fold bursts + refresh */}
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
            <T>Timeline</T>
          </Toggle>
          <Toggle value="files">
            {summary.files.length > 0 ? (
              <T>
                Files (<Var>{summary.files.length}</Var>)
              </T>
            ) : (
              <T>Files</T>
            )}
          </Toggle>
          <Toggle value="tools">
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
                  <T>Fold bursts</T>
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
                  setNowMs(Date.now());
                  traceQuery.refresh();
                }}
              >
                <RefreshCwIcon aria-hidden />
              </Button>
            }
            label={gt`Refresh trace`}
          />
        </div>
      </div>

      {/* Header tiles (wall-time breakdown bar + counts + tokens) */}
      <TraceHeaderTiles summary={summary} />

      {/* Active sub-tab body */}
      {activeTab === "timeline" ? (
        <TraceSwimlaneView
          summary={summary}
          actionFilter={actionFilter}
          onActionFilterChange={setActionFilter}
          onToggleCollapse={toggleCollapseAgent}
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
        <TraceToolsView summary={summary} onSelectFailedItem={handleSelectFailedItem} />
      )}

      {/* Compact legend & status footer */}
      <footer className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border/60 px-3 py-1 text-3xs text-muted-foreground">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
          <span className="inline-flex items-center gap-1">
            <span aria-hidden className="font-bold text-destructive">
              ×
            </span>
            <T>Failure</T>
          </span>
          <span className="inline-flex items-center gap-1">
            <span
              aria-hidden
              className="inline-block size-2 rounded-xs border border-trace-search-foreground bg-trace-search/15"
            />
            <T>No match</T>
          </span>
          <span className="inline-flex items-center gap-1 font-mono">
            <span aria-hidden>┊…┊</span>
            <span className="font-sans">
              <T>&gt;30m idle</T>
            </span>
          </span>
        </div>
        {summary.truncated || summary.hasTruncatedItems ? (
          <span className="text-warning-foreground">
            <T>Bounded view</T>
          </span>
        ) : null}
      </footer>
    </div>
  );
}
