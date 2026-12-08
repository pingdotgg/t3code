import type {
  EnvironmentThreadShell,
  EnvironmentProject,
} from "@t3tools/client-runtime/state/shell";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import type { WorkstreamThread, WorkstreamDigest, WorkstreamEvidence } from "@t3tools/contracts";
import { threadKey } from "@t3tools/client-runtime/mtalk/workstreams";

export function workstreamThread(
  t: EnvironmentThreadShell,
  projects: readonly EnvironmentProject[],
  evidence: readonly WorkstreamEvidence[],
  digests: readonly WorkstreamDigest[],
  now: number,
  hidden: ReadonlySet<string>,
  shells: readonly EnvironmentThreadShell[],
): WorkstreamThread {
  const ref = { environmentId: t.environmentId, threadId: t.id };
  const e = evidence.find((e) => threadKey(e) === threadKey(ref));
  const movedFrom = shells.find(
    (source) =>
      source.handoff?.state === "departed" &&
      source.handoff.environmentId === t.environmentId &&
      source.handoff.threadId === t.id,
  );
  let launch = movedFrom
    ? { environmentId: movedFrom.environmentId, threadId: movedFrom.id }
    : e?.launchedBy;
  const visited = new Set<string>();
  while (launch && !visited.has(threadKey(launch))) {
    visited.add(threadKey(launch));
    const sender = shells.find(
      (s) => s.environmentId === launch?.environmentId && s.id === launch.threadId,
    );
    if (
      !sender?.lineage.parentThreadId ||
      (sender.lineage.relationshipToParent !== "subagent" && !sender.lineage.sideChat)
    )
      break;
    launch = { environmentId: sender.environmentId, threadId: sender.lineage.parentThreadId };
  }
  const d = digests.find((d) => threadKey(d) === threadKey(ref));
  const project = projects.find((p) => p.environmentId === t.environmentId && p.id === t.projectId);
  const waiting =
    t.source.pendingRuntimeRequest?.kind === "auth_refresh" ||
    t.hasPendingUserInput ||
    t.hasPendingApprovals ||
    t.hasActionableProposedPlan ||
    !!t.pendingSubagentRequest ||
    !!t.pendingGuestMessageCount;
  const working = isThreadWorking(t);
  return {
    ...ref,
    title: t.title,
    project: project?.title ?? "",
    repository: project?.repositoryIdentity?.canonicalKey ?? "",
    defaultBranch: e?.defaultBranch ?? null,
    branch: t.branch,
    worktreePath: t.worktreePath,
    tags: t.source.tags ?? [],
    personal: project?.isScratch === true,
    excluded:
      !!t.archivedAt ||
      !!t.deletedAt ||
      (t.lineage.parentThreadId !== null && t.lineage.relationshipToParent !== "fork") ||
      !!t.delegatedFrom ||
      !!t.workflowRun ||
      t.lineage.sideChat === true ||
      t.handoff?.state === "departed" ||
      hidden.has(`${t.environmentId}\u0000${t.id}`),
    movedAway:
      t.handoff?.state === "departed" &&
      !t.archivedAt &&
      !t.deletedAt &&
      !hidden.has(`${t.environmentId}\u0000${t.id}`),
    scheduled: e?.scheduled ?? false,
    settledAt: t.settledAt,
    updatedAt: t.updatedAt,
    snoozed: effectiveSnoozed(t, { now: new Date(now).toISOString() }),
    waiting,
    reply:
      !t.settledAt &&
      !working &&
      !!t.latestRun?.completedAt &&
      Date.parse(t.latestRun.completedAt) > Date.parse(t.lastVisitedAt ?? t.createdAt),
    working,
    failed:
      t.runtime?.lastError != null ||
      t.latestRun?.status === "failed" ||
      t.source.lastErrorClass === "usage_limit",
    interrupted: t.latestRun?.status === "interrupted",
    ...(t.source.pendingRuntimeRequest
      ? { pendingRequestId: t.source.pendingRuntimeRequest.id }
      : {}),
    plan: t.hasActionableProposedPlan || t.interactionMode === "plan",
    pullRequests: t.pullRequests,
    ...(launch ? { launchedBy: launch } : {}),
    ...(e?.stepHint ? { stepHint: e.stepHint } : {}),
    messageCount: d?.messageCount ?? 0,
    latestMessageId: d?.latestMessageId ?? "",
    finished: d?.finished ?? t.latestRun?.status === "completed",
  };
}
