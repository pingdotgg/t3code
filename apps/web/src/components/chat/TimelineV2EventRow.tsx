import { WorkLogBlock, WorkLogRow } from "./WorkLog";
import { T, useGT } from "gt-react";
import { lazy, type ReactNode, Suspense, use } from "react";
import { ChevronDownIcon, ChevronUpIcon, CircleAlertIcon } from "lucide-react";
import { RenderErrorBoundary } from "../RenderErrorBoundary";
import { Button } from "../ui/button";
import { V2LifecycleRow } from "./V2LifecycleRow";
import { FeedbackRequestCard } from "./FeedbackRequestCard";
import { HandoffRequestCard } from "./HandoffRequestCard";
import { TimelineRowCtx, type TimelineRow } from "./timelineRowContext";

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
  const gt = useGT();
  const { item, visibility } = row.projectedItem;
  const retryRunId =
    visibility === "local" &&
    item.type === "run_interrupt_result" &&
    item.runId !== null &&
    ctx.retryableWorkspacePreparationRunIds.has(item.runId)
      ? item.runId
      : null;
  if (item.type === "subagent") {
    const disclosure = row.agentDisclosure;
    const Chevron = disclosure?.expanded ? ChevronUpIcon : ChevronDownIcon;
    return (
      <WorkLogBlock continues={row.continuesWorkLog}>
        {(row.subagents ?? [row.projectedItem]).map(({ item: child }) => (
          <V2LifecycleRow
            key={child.id}
            environmentId={ctx.activeThreadEnvironmentId}
            item={child}
            runs={ctx.runs}
            onOpenThread={ctx.onOpenThread}
          />
        ))}
        {disclosure ? (
          <button
            type="button"
            aria-expanded={disclosure.expanded}
            data-scroll-anchor-ignore
            onClick={() => ctx.onToggleWorkGroup(disclosure.groupId, row.id)}
            className="ms-7 flex min-h-6 cursor-pointer select-none items-center gap-1 rounded-md px-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
          >
            {disclosure.expanded ? gt`Show less` : gt`Show ${{ count: disclosure.count }} more`}
            <Chevron aria-hidden className="size-3.5 shrink-0" />
          </button>
        ) : null}
      </WorkLogBlock>
    );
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
  const lifecycleRow = (
    <V2LifecycleRow
      environmentId={ctx.activeThreadEnvironmentId}
      item={item}
      resourceSummary={row.resourceSummary}
      stoppedBy={row.stoppedBy}
      runs={ctx.runs}
      onOpenThread={ctx.onOpenThread}
      onRetryWorkspacePreparation={
        retryRunId === null ? undefined : () => ctx.onRetryWorkspacePreparation?.(retryRunId)
      }
    />
  );
  return item.type === "run_interrupt_result" ? (
    <WorkLogBlock continues={row.continuesWorkLog}>{lifecycleRow}</WorkLogBlock>
  ) : (
    lifecycleRow
  );
}
