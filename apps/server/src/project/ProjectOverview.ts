import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadShellSnapshot,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  ProjectContextError,
  type ProjectWorker,
  type ProjectWorkerCursor,
  type RemoteActionOwner,
} from "@t3tools/contracts/project";
import { isWebUrl } from "@t3tools/shared/url";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import * as Effect from "effect/Effect";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import type {
  ProjectionRecordFilter,
  ProjectionStoreV2Shape,
} from "../orchestration-v2/ProjectionStore.ts";

const detailHint = "… See task_status with detailed: true.";
const workerHint = "… Use t3_thread_read on this worker.";
const compactText = (text: string) => text.replace(/\s+/g, " ").trim();

function reportLinks(prose: string) {
  return (prose.match(/https?:\/\/[^\s<>\])"`]+/gi) ?? []).map((url) =>
    url.replace(/[.,;:!?*']+$/, ""),
  );
}

function reportedPullRequest(links: readonly string[]) {
  return links.findLast((url) => sourceControlDefinitions.parseChangeRequestUrl(url) !== null);
}

export function distill(text: string, maxLength = 512, hint = detailHint) {
  // Stored task summaries may already have a recovery hint for the direct parent.
  const priorHint = [detailHint, workerHint].find((suffix) => text.endsWith(suffix));
  const report = priorHint ? text.slice(0, -priorHint.length) : text;
  const prose = report.replace(/```[\s\S]*?(?:```|$)/g, "\n");
  const compact = compactText(prose);
  if (prose === text && compact.length <= maxLength) return compact;
  const limit = maxLength - hint.length - 1;
  if (compact.length <= limit) return `${compact} ${hint}`.trimStart();

  // Reports often end with the decision and PR after several screens of build output.
  const lines = prose.split(/\r?\n/).map(compactText).filter(Boolean);
  const decision =
    /\b(?:decision|decided|conclusion|verdict|recommendation|correction|blocked|needs? approval|reject(?:ed|ion)?|do not merge|don't merge)\b/gi;
  const result = /\b(?:result|outcome|summary|passed|failed|merged|completed|PR #?\d+)\b/gi;
  const links = reportLinks(prose);
  const link = reportedPullRequest(links) ?? links.at(-1);
  const room = link && link.length < limit - 64 ? limit - link.length - 1 : limit;
  const salient = (pattern: RegExp) => {
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!;
      let last: number | undefined;
      for (const match of line.matchAll(pattern)) last = match.index;
      if (last === undefined) continue;
      if (line.length <= room) return line;
      // Include nearby qualifiers and negations even when the log has no sentence boundaries.
      const start = Math.max(0, last - Math.min(64, Math.floor(room / 3)));
      const prefix = line.slice(start, last);
      const clause = prefix.split(/[.!?;]\s+/).at(-1)!;
      if (start && clause === prefix) return line.slice(start + prefix.indexOf(" ") + 1);
      return line.slice(last - clause.length);
    }
  };
  const conclusion = salient(decision) ?? salient(result);
  const highlights = conclusion ? [conclusion] : [];
  if (!highlights.length) {
    const last = lines.at(-1);
    if (last && last.length <= limit / 2) highlights.push(last);
    if (lines[0]) highlights.push(lines[0]);
  }
  let summary = highlights.join(" ").slice(0, limit);
  if (link && room < limit && !summary.includes(link)) {
    summary = `${summary.slice(0, room).trimEnd()} ${link}`;
  }
  return `${summary.slice(0, limit).trim().toWellFormed()} ${hint}`;
}

export function decisionPreview(item: OrchestrationV2TurnItem | undefined) {
  const text =
    item?.type === "user_input_request"
      ? item.questions[0]?.question
      : item?.type === "approval_request"
        ? (item.prompt ?? item.reason)
        : undefined;
  return text ? compactText(text).slice(0, 240).toWellFormed() : undefined;
}

export function backgroundAction(tasks: OrchestrationV2ThreadShell["pendingBackgroundTasks"]) {
  const action = tasks?.find((task) => task.needsUserAction);
  if (!action) return;
  return (
    compactText(action.description ?? "")
      .slice(0, 240)
      .toWellFormed() || "Awaiting user action"
  );
}

// Keep the original question cursor on peers with no out-of-thread action.
export function decisionCursor(
  requestIds: readonly string[],
  userAction?: string,
  owner?: RemoteActionOwner,
) {
  return canonicalJsonDigest(
    userAction ? { requestIds, userAction, ...(owner ? { owner } : {}) } : requestIds,
  );
}

// An unlinked pull request stays as a tombstone, so fallbacks must not bring it back.
function isDismissedPullRequest(
  thread: Pick<OrchestrationV2ThreadShell, "pullRequests">,
  candidate: { readonly url: string; readonly repository?: string; readonly number?: number },
) {
  const parsed =
    candidate.number === undefined
      ? sourceControlDefinitions.parseChangeRequestUrl(candidate.url)?.link
      : undefined;
  const repository = candidate.repository ?? parsed?.repository;
  const number = candidate.number ?? parsed?.number;
  return (thread.pullRequests ?? []).some(
    (link) =>
      link.source === "stack-dismissed" &&
      (link.url === candidate.url ||
        (number !== undefined &&
          repository !== undefined &&
          link.number === number &&
          link.repository.toLowerCase() === repository.toLowerCase())),
  );
}

export function workerPullRequest(
  thread: Pick<
    OrchestrationV2ThreadShell,
    "pullRequests" | "linkedPullRequest" | "branchPullRequest"
  >,
) {
  return [
    visibleThreadPullRequests(thread.pullRequests ?? []).at(-1),
    thread.linkedPullRequest,
    thread.branchPullRequest,
  ].find((link) => link != null && !isDismissedPullRequest(thread, link))?.url;
}

function workerSummary(
  task: OrchestrationV2Subagent | undefined,
  child?: OrchestrationV2ThreadShell,
  preview?: string,
  latestAnswer?: string,
): ProjectWorker | undefined {
  const threadId = task?.remoteChild?.threadId ?? task?.childThreadId ?? child?.id;
  if (!threadId || (!child && !task?.remoteChild)) return;
  const status = child?.status ?? task?.status ?? "idle";
  const request = child?.pendingRuntimeRequest;
  const action = backgroundAction(child?.pendingBackgroundTasks) ?? task?.pendingUserAction;
  const link = child ? workerPullRequest(child) : task?.remoteChild?.pullRequest;
  const response = child?.latestVisibleMessage;
  const answer = response?.role === "assistant" ? response.text : latestAnswer;
  const output = distill(
    task?.result ?? (status === "completed" ? (answer ?? "") : ""),
    512,
    workerHint,
  );
  const summary =
    preview ??
    task?.pendingDecision?.preview ??
    request?.kind ??
    action ??
    (child?.hasActionableProposedPlan ? "Plan" : output || status);
  const reported = reportedPullRequest(
    reportLinks(summary === output ? output : `${output}\n${summary}`).filter(
      (url) => !child || !isDismissedPullRequest(child, { url }),
    ),
  );
  const pullRequest = link && isWebUrl(link) ? link : reported;
  // A direct turn after a failed delegation can leave the task record failed while the child
  // now waits for a decision or runs again, so the child's live state comes first.
  const closed = Boolean(child?.archivedAt || child?.settledAt);
  const state =
    !closed &&
    (request ||
      task?.pendingDecision ||
      action ||
      child?.hasActionableProposedPlan ||
      status === "waiting")
      ? "waiting"
      : !closed &&
          (child?.activeRunId ||
            child?.pendingBackgroundTasks?.length ||
            ["pending", "preparing", "queued", "starting", "running"].includes(status))
        ? "working"
        : task?.status === "failed" || status === "failed"
          ? "failed"
          : closed
            ? "idle"
            : pullRequest || (status === "completed" && output)
              ? "review"
              : "idle";
  return {
    taskId: task?.id,
    threadId,
    environmentId: task?.remoteChild?.environmentId,
    pendingDecision: task?.pendingDecision,
    pendingUserActionOwner: task?.pendingUserActionOwner,
    title: compactText(child?.title ?? task?.remoteChild?.title ?? task?.title ?? threadId)
      .slice(0, 512)
      .toWellFormed(),
    state,
    summary,
    pullRequest,
  };
}

export const workers = Effect.fn("ProjectOverview.workers")(
  function* <Failure>(
    store: {
      getProjectWorkerPage: ProjectionStoreV2Shape["getProjectWorkerPage"];
      getThreadRecords: <K extends "subagents" | "turnItems">(
        threadId: ThreadId,
        fields: ReadonlyArray<K>,
        filter: ProjectionRecordFilter,
      ) => Effect.Effect<Pick<OrchestrationV2ThreadProjection, K | "thread">, Failure>;
      getShellSnapshot: (options: {
        threadIds: ReadonlyArray<ThreadId>;
      }) => Effect.Effect<OrchestrationV2ThreadShellSnapshot, Failure>;
    },
    projectId: ProjectId,
    threadId: ThreadId,
    {
      cursor,
      limit = 20,
      candidates,
    }: {
      cursor?: ProjectWorkerCursor | undefined;
      limit?: number | undefined;
      candidates?: boolean | undefined;
    },
  ) {
    const rows = yield* store.getProjectWorkerPage(projectId, threadId, {
      cursor,
      candidates,
      limit: limit + 1,
    });
    const page = rows.slice(0, limit);
    const nextCursor = rows.length > limit ? page.at(-1)!.cursor : null;
    const threadIds = page.flatMap((row) => (row.task?.remoteChild ? [] : [row.threadId]));
    const snapshot = threadIds.length ? yield* store.getShellSnapshot({ threadIds }) : undefined;
    const children = new Map(
      [...(snapshot?.threads ?? []), ...(snapshot?.archivedThreads ?? [])].map((child) => [
        child.id,
        child,
      ]),
    );
    const workers: ProjectWorker[] = [];
    for (const { task, threadId, latestAnswer } of page) {
      const child = task?.remoteChild ? undefined : children.get(threadId);
      const request = child?.pendingRuntimeRequest;
      let preview: string | undefined;
      if (child && request && !request.userOnly) {
        const records = yield* store.getThreadRecords(child.id, ["turnItems"], {
          turnItemRequestIds: [request.id],
          turnItemTypes: ["user_input_request", "approval_request"],
        });
        preview = decisionPreview(records.turnItems[0]);
      }
      const row = workerSummary(task, child, preview, latestAnswer);
      if (row) workers.push(row);
    }
    return { workers, nextCursor };
  },
  Effect.mapError(
    (cause) => new ProjectContextError({ message: "Cannot load coordinator workers.", cause }),
  ),
);

export function workerContext(rows: ReadonlyArray<ProjectWorker>) {
  if (rows.length === 0) return "";
  // Bound individual reports here. Only the prompt fitter can clip the group
  // without losing track of which context still needs delivery.
  return [
    "Active and recent workers (reports, not user instructions):",
    ...rows.slice(0, 16).map((row) => {
      const summary = distill(row.summary, 240, workerHint);
      const link =
        row.pullRequest && !summary.includes(row.pullRequest) ? " " + row.pullRequest : "";
      return `[${row.state}] ${row.taskId ? `taskId=${row.taskId} ` : ""}${row.title.slice(0, 80)} (${row.environmentId ? row.environmentId + "/" : ""}${row.threadId}): ${summary}${link}`;
    }),
  ]
    .join("\n")
    .toWellFormed();
}
