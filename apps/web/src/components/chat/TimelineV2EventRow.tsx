import { WorkLogBlock, WorkLogRow } from "./WorkLog";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useAtomValue } from "@effect/atom-react";
import { environmentThreadDetails } from "../../state/threads";
import {
  subagentGroupSummary,
  summarizeSubagentStatuses,
} from "@t3tools/client-runtime/state/subagent-display";
import { T, useGT, useMessages, plural, part } from "gt-react";
import { lazy, memo, type ReactNode, Suspense, use, useState } from "react";
import { ChevronDownIcon, CircleAlertIcon } from "lucide-react";
import { cn } from "~/lib/utils";
import { RenderErrorBoundary } from "../RenderErrorBoundary";
import { Button } from "../ui/button";
import { Collapsible, CollapsibleTrigger, CollapsiblePanel } from "../ui/collapsible";
import { EnvironmentSubagentAvatar, SubagentElapsed, V2LifecycleRow } from "./V2LifecycleRow";
import { FeedbackRequestCard } from "./FeedbackRequestCard";
import { HandoffRequestCard } from "./HandoffRequestCard";
import { TimelineRowCtx, type TimelineRow } from "./timelineRowContext";
import { subagentGroupTiming } from "./TimelineV2EventRow.logic";

// Few threads hold these requests, and their secret and machine pickers would load with every timeline.
const SecretRequestCard = lazy(() =>
  import("./SecretRequestCard").then((module) => ({ default: module.SecretRequestCard })),
);
const LinkRequestCard = lazy(() =>
  import("./LinkRequestCard").then((module) => ({ default: module.LinkRequestCard })),
);

// The agent waits on these rows, so a card chunk that still fails after the
// one-time reload stays in its row instead of taking the thread down with it.
function LazyRequestCard({ children }: { readonly children: ReactNode }) {
  const gt = useGT();
  return (
    <RenderErrorBoundary
      fallback={
        <WorkLogRow
          icon={<CircleAlertIcon className="size-3.5 text-icon-muted" aria-hidden />}
          label={gt`Something went wrong.`}
          trailing={
            <Button size="xs" variant="ghost" onClick={() => window.location.reload()}>
              <T>Reload app</T>
            </Button>
          }
        />
      }
    >
      <Suspense fallback={null}>{children}</Suspense>
    </RenderErrorBoundary>
  );
}

export function V2EventTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "event" }> }) {
  const ctx = use(TimelineRowCtx);
  const { item, visibility } = row.projectedItem;
  const retryRunId =
    visibility === "local" &&
    item.type === "run_interrupt_result" &&
    item.runId !== null &&
    ctx.retryableWorkspacePreparationRunIds.has(item.runId)
      ? item.runId
      : null;
  if (item.type === "subagent" && (row.subagents?.length ?? 1) > 1) {
    return <V2SubagentGroup key={row.id} row={row} />;
  }
  if (item.type === "secret_request") {
    return (
      <LazyRequestCard>
        <SecretRequestCard
          environmentId={ctx.activeThreadEnvironmentId}
          item={item}
          visibility={visibility}
        />
      </LazyRequestCard>
    );
  }
  if (item.type === "feedback_request") {
    return (
      <FeedbackRequestCard
        environmentId={ctx.activeThreadEnvironmentId}
        item={item}
        visibility={visibility}
      />
    );
  }
  if (item.type === "handoff_request") {
    return (
      <HandoffRequestCard
        environmentId={ctx.activeThreadEnvironmentId}
        item={item}
        visibility={visibility}
      />
    );
  }
  if (item.type === "link_request") {
    return (
      <LazyRequestCard>
        <LinkRequestCard
          environmentId={ctx.activeThreadEnvironmentId}
          item={item}
          visibility={visibility}
        />
      </LazyRequestCard>
    );
  }
  return (
    <V2LifecycleRow
      environmentId={ctx.activeThreadEnvironmentId}
      item={item}
      resourceSummary={row.resourceSummary}
      runs={ctx.runs}
      onOpenThread={ctx.onOpenThread}
      onRetryWorkspacePreparation={
        retryRunId === null ? undefined : () => ctx.onRetryWorkspacePreparation?.(retryRunId)
      }
    />
  );
}

const V2SubagentGroup = memo(function V2SubagentGroup({
  row,
}: {
  row: Extract<TimelineRow, { kind: "event" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const m = useMessages();
  const groupId = `subagent-group:${row.id}`;
  const [expanded, setExpanded] = useState(() =>
    ctx.workGroupViewState.expandedEntries.has(groupId),
  );
  const members = (row.subagents ?? [row.projectedItem]).flatMap(({ item }) =>
    item.type === "subagent" ? [item] : [],
  );
  const liveAgents = useAtomValue(
    environmentThreadDetails.threadAtom(
      scopeThreadRef(ctx.activeThreadEnvironmentId, row.projectedItem.item.threadId),
    ),
    (thread) => thread?.projection.subagents,
  );
  const agents = members.map((item) => {
    const live = liveAgents?.find((agent) => agent.id === item.subagentId);
    return {
      item,
      status: live?.status ?? item.status,
      startedAt: live?.startedAt ?? item.startedAt,
      completedAt: live?.completedAt ?? item.completedAt,
    };
  });
  const summary = subagentGroupSummary(agents, m);
  const label = gt`${plural(
    { count: members.length },
    {
      one: part`${{ count: members.length }} subagent`,
      other: part`${{ count: members.length }} subagents`,
    },
  )}`;
  const statusSummary = summarizeSubagentStatuses(
    agents.map(({ status }) => status),
    m,
  );
  const toggleExpanded = (open: boolean) => {
    ctx.onToggleWorkEntry(row.id);
    if (open) ctx.workGroupViewState.expandedEntries.add(groupId);
    else ctx.workGroupViewState.expandedEntries.delete(groupId);
    setExpanded(open);
  };
  return (
    <WorkLogBlock continues={row.continuesWorkLog}>
      <Collapsible open={expanded} onOpenChange={toggleExpanded} data-subagent-group>
        {/* pr-3.25 matches the panel border, padding, and row inset so the times line up. */}
        <CollapsibleTrigger
          aria-label={label}
          aria-description={statusSummary}
          className={cn(
            "flex w-full min-w-0 items-center gap-2.5 py-2 pr-3.25 text-left transition-opacity hover:opacity-100",
            expanded || summary.active
              ? "text-foreground opacity-100"
              : "text-muted-foreground opacity-55",
          )}
        >
          <span className="flex shrink-0 items-center -space-x-1.5" aria-hidden>
            {agents.slice(0, 3).map(({ item, status }) => (
              <EnvironmentSubagentAvatar
                key={item.id}
                environmentId={ctx.activeThreadEnvironmentId}
                providerInstanceId={item.providerInstanceId}
                driver={item.driver}
                remote={item.remoteChild}
                status={agents.length === 1 ? status : undefined}
              />
            ))}
            {agents.length > 3 ? (
              <span className="relative inline-flex size-6 items-center justify-center rounded-full bg-muted text-3xs font-medium text-muted-foreground ring-2 ring-background">
                +{agents.length - 3}
              </span>
            ) : null}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-xs font-semibold">{label}</span>
            <span
              className={cn(
                "block truncate text-3xs text-muted-foreground",
                summary.active ? "text-info" : summary.failed && "text-destructive",
              )}
            >
              {statusSummary}
            </span>
          </span>
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
            <SubagentElapsed agent={subagentGroupTiming(agents)} />
          </span>
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform",
              expanded && "rotate-180",
            )}
          />
        </CollapsibleTrigger>
        {/* Virtualized rows must settle before disclosure scroll anchoring resumes. */}
        <CollapsiblePanel animate={false}>
          {expanded ? (
            <div className="mt-1 mb-1 rounded-lg border border-border/60 bg-card/30 p-1">
              {members.map((item) => (
                <V2LifecycleRow
                  environmentId={ctx.activeThreadEnvironmentId}
                  key={item.id}
                  item={item}
                  runs={ctx.runs}
                  onOpenThread={ctx.onOpenThread}
                />
              ))}
            </div>
          ) : null}
        </CollapsiblePanel>
      </Collapsible>
    </WorkLogBlock>
  );
});
