import { type TimelineRow, TimelineRowCtx } from "./timelineRowContext";
import { WorkLogBlock } from "./WorkLog";
import { memo, use } from "react";
import { FeedbackRequestCard } from "./FeedbackRequestCard";
import { V2LifecycleRow } from "./V2LifecycleRow";
import { HandoffRequestCard } from "./HandoffRequestCard";
import { LinkRequestCard } from "./LinkRequestCard";
import { SecretRequestCard } from "./SecretRequestCard";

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
  if (item.type === "subagent") {
    return (
      <WorkLogBlock continues={row.continuesWorkLog} precedesPrompt={row.precedesPrompt}>
        <V2SubagentGroup key={`${ctx.routeThreadKey}:${row.id}`} row={row} />
      </WorkLogBlock>
    );
  }
  if (item.type === "run_interrupt_result") {
    return (
      <WorkLogBlock continues={row.continuesWorkLog} precedesPrompt={row.precedesPrompt}>
        <V2LifecycleRow
          environmentId={ctx.activeThreadEnvironmentId}
          item={item}
          onOpenThread={ctx.onOpenThread}
          onRetryWorkspacePreparation={
            retryRunId === null ? undefined : () => ctx.onRetryWorkspacePreparation?.(retryRunId)
          }
        />
      </WorkLogBlock>
    );
  }
  if (item.type === "secret_request") {
    return (
      <SecretRequestCard
        environmentId={ctx.activeThreadEnvironmentId}
        item={item}
        visibility={visibility}
      />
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
      <LinkRequestCard
        environmentId={ctx.activeThreadEnvironmentId}
        item={item}
        visibility={visibility}
      />
    );
  }
  const lifecycleRow = (
    <V2LifecycleRow
      environmentId={ctx.activeThreadEnvironmentId}
      item={item}
      resourceSummary={row.resourceSummary}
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

/** Subagents in a turn: one row each on the tool rows' rhythm, in the order they were started. */
export const V2SubagentGroup = memo(function V2SubagentGroup({
  row,
}: {
  row: Extract<TimelineRow, { kind: "event" }>;
}) {
  const ctx = use(TimelineRowCtx);
  return (
    <>
      {(row.subagents ?? [row.projectedItem]).map(({ item }) =>
        item.type === "subagent" ? (
          <V2LifecycleRow
            environmentId={ctx.activeThreadEnvironmentId}
            key={item.id}
            item={item}
            onOpenThread={ctx.onOpenThread}
          />
        ) : null,
      )}
    </>
  );
});
