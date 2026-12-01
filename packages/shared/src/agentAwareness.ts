import {
  isListedThreadLineage,
  type EnvironmentId,
  isProviderNativeSubagentThread,
  type OrchestrationV2ThreadShell,
  type Project,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  backgroundWorkHoldsCompletion,
  monitorHoldsWakeCompletion,
} from "./orchestrationV2PendingBackgroundWork.ts";

export type AgentAwarenessPhase =
  | "starting"
  | "running"
  | "waiting_for_approval"
  | "waiting_for_input"
  | "completed"
  | "failed"
  | "stale";

export interface SubagentRequestAwareness {
  readonly requestId: RuntimeRequestId;
  /** The child's own update time, which moves whenever its request changes. */
  readonly updatedAt: DateTime.Utc;
  /** A card only the user can answer, rather than an approval. */
  readonly waitsForInput?: boolean;
}

/**
 * Turn items that can start or end a subagent's user-only wait: its secret or link card,
 * or a user message that moves past a link card. Filters that drop subagent transcript
 * updates must keep these, or the parent's "Input needed" never appears or never clears.
 */
export const turnItemCanChangeUserWait = (item: { readonly type: string }) =>
  item.type === "secret_request" || item.type === "link_request" || item.type === "user_message";

/** What a thread's own pending request needs from the user. A credential refresh needs nothing. */
export function pendingRequestKindForUser(
  thread: Pick<OrchestrationV2ThreadShell, "pendingRuntimeRequest">,
  descendantRequest?: RolledUpRequest,
): "approval" | "user_input" | null {
  const kind = thread.pendingRuntimeRequest?.kind;
  if (kind !== undefined && kind !== "auth_refresh") {
    return kind === "user_input" ? "user_input" : "approval";
  }
  return descendantRequest === undefined
    ? null
    : descendantRequest === "approval"
      ? "approval"
      : "user_input";
}

/**
 * Provider-native subagents ask on their parent. The coordinator answers child questions,
 * but not a card only the user can answer, such as a secret.
 */
export function subagentAwaitsUser(
  thread: Pick<
    OrchestrationV2ThreadShell,
    "activityRunStatus" | "creationSource" | "lineage" | "pendingRuntimeRequest"
  >,
): boolean {
  const kind = thread.pendingRuntimeRequest?.kind;
  return (
    kind !== undefined &&
    kind !== "auth_refresh" &&
    (kind !== "user_input" || thread.pendingRuntimeRequest?.userOnly === true) &&
    thread.lineage.relationshipToParent === "subagent" &&
    !isProviderNativeSubagentThread(thread) &&
    // The activity run stays set when a follow-up is queued behind a blocked run.
    thread.activityRunStatus != null
  );
}

export interface AgentAwarenessState {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectTitle: string;
  readonly threadTitle: string;
  readonly phase: AgentAwarenessPhase;
  readonly headline: string;
  readonly detail?: string;
  readonly modelTitle: string;
  readonly updatedAt: string;
  readonly deepLink: string;
}

function buildAgentAwarenessDeepLink(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}): string {
  return `/threads/${encodeURIComponent(input.environmentId)}/${encodeURIComponent(input.threadId)}`;
}

export interface ProjectThreadAwarenessV2Input {
  readonly environmentId: EnvironmentId;
  readonly project: Pick<Project, "title">;
  readonly thread: Pick<
    OrchestrationV2ThreadShell,
    | "activityRunStatus"
    | "id"
    | "lineage"
    | "latestRunBackgroundWake"
    | "latestRunStopRequested"
    | "modelSelection"
    | "pendingBackgroundTasks"
    | "pendingRuntimeRequest"
    | "settledOverride"
    | "status"
    | "title"
    | "updatedAt"
  >;
  /** What a live subagent below this thread is waiting on the user for. */
  readonly pendingSubagentRequest?: SubagentRequestAwareness | null;
}

export function projectThreadAwarenessV2(
  input: ProjectThreadAwarenessV2Input,
): AgentAwarenessState | null {
  const { environmentId, project, thread } = input;
  if (!isListedThreadLineage(thread.lineage)) return null;
  const subagentRequest = input.pendingSubagentRequest ?? null;
  const phase = resolveThreadAwarenessPhaseV2(thread, subagentRequest);
  if (phase === null) {
    return null;
  }
  if (phase === "completed" && thread.latestRunStopRequested === true) return null;
  // Resolve the phase first so live or waiting work stays visible after settlement.
  const runStatus = thread.activityRunStatus ?? thread.status;
  if (
    thread.settledOverride === "settled" &&
    (phase === "completed" ||
      phase === "failed" ||
      (phase === "running" && runStatus === "completed")) &&
    !backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? [])
  ) {
    return null;
  }
  const detail =
    phase === "completed"
      ? "Review the completed task."
      : phase === "failed"
        ? "The agent run failed."
        : undefined;
  return {
    environmentId,
    threadId: thread.id,
    projectTitle: project.title,
    threadTitle: thread.title,
    phase,
    headline: headlineForPhase(phase),
    ...(detail === undefined ? {} : { detail }),
    modelTitle: thread.modelSelection.model,
    // A child's request leaves the parent's own timestamp alone. Alerts are
    // keyed by phase and time, so a second wait needs the child's time.
    updatedAt: DateTime.formatIso(
      subagentRequest === null
        ? thread.updatedAt
        : DateTime.max(thread.updatedAt, subagentRequest.updatedAt),
    ),
    deepLink: buildAgentAwarenessDeepLink({ environmentId, threadId: thread.id }),
  };
}

function resolveThreadAwarenessPhaseV2(
  thread: ProjectThreadAwarenessV2Input["thread"],
  subagentRequest: SubagentRequestAwareness | null,
): AgentAwarenessPhase | null {
  const requestKind = pendingRequestKindForUser(thread);
  if (requestKind !== null) {
    return requestKind === "user_input" ? "waiting_for_input" : "waiting_for_approval";
  }
  // The parent can finish its own turn while a delegated child keeps working,
  // so a child's request outranks the parent's run status.
  if (subagentRequest !== null) {
    return subagentRequest.waitsForInput === true ? "waiting_for_input" : "waiting_for_approval";
  }
  switch (thread.activityRunStatus ?? thread.status) {
    case "preparing":
    case "starting":
      return "starting";
    case "running":
    case "waiting":
      return "running";
    case "completed":
      return backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []) ||
        monitorHoldsWakeCompletion(thread)
        ? "running"
        : "completed";
    case "failed":
      return "failed";
    case "idle":
    case "queued":
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      return null;
  }
}

function headlineForPhase(phase: AgentAwarenessPhase): string {
  switch (phase) {
    case "starting":
      return "Starting agent";
    case "running":
      return "Agent is working";
    case "waiting_for_approval":
      return "Approval needed";
    case "waiting_for_input":
      return "Waiting for input";
    case "completed":
      return "Agent finished";
    case "failed":
      return "Agent failed";
    case "stale":
      return "Update delayed";
  }
}

const EMPTY_SUBAGENT_REQUESTS: ReadonlyMap<ThreadId, never> = new Map<ThreadId, never>();

// An async question outlives the subagent's run, but once that run ends the
// parent is no longer waiting on the answer, so it stops counting as input.
// The activity run stays set when a follow-up is queued behind a blocked run;
// older servers omit it, so fall back to the latest run's status.
const isChildRunLive = (
  thread: Pick<OrchestrationV2ThreadShell, "activityRunStatus" | "status">,
) =>
  thread.activityRunStatus !== undefined
    ? thread.activityRunStatus !== null
    : thread.status === "preparing" ||
      thread.status === "starting" ||
      thread.status === "running" ||
      thread.status === "waiting";

/** Provider-native
    subagents ask on their parent, so they are skipped. */
export function subagentRequest(
  thread: OrchestrationV2ThreadShell,
): "approval" | "user_input" | null {
  const kind = thread.pendingRuntimeRequest?.kind;
  if (
    kind === undefined ||
    kind === "auth_refresh" ||
    (thread.lineage.relationshipToParent !== "subagent" && thread.delegatedFrom === undefined) ||
    isProviderNativeSubagentThread(thread) ||
    !isChildRunLive(thread)
  ) {
    return null;
  }
  return kind === "user_input" ? "user_input" : "approval";
}

/** A user-only card keeps its mark through roll-ups; clients see it as user_input. */
export type RolledUpRequest = "approval" | "user_input" | "user_only_input";

export const rolledUpRequest = (
  thread: OrchestrationV2ThreadShell,
  request: "approval" | "user_input" | null,
): RolledUpRequest | null =>
  request === "user_input" && thread.pendingRuntimeRequest?.userOnly === true
    ? "user_only_input"
    : request;

/** A side chat asks its user directly, so questions roll up to the parent as well as approvals. */
export function sideChatRequest(
  thread: OrchestrationV2ThreadShell,
): "approval" | "user_input" | null {
  const kind = thread.pendingRuntimeRequest?.kind;
  if (kind === undefined || kind === "auth_refresh" || thread.lineage.sideChat !== true) {
    return null;
  }
  return kind === "user_input" ? "user_input" : "approval";
}

/**
 * The threads to flag for a subagent's live approval, up its subagent chain and through a side
 * chat to its parent. `delegated` are tasks delegated to linked environments, with what each one,
 * or its own subagents, asks. `ancestry` lends lineage to intermediates absent from `threads`.
 */
export function pendingSubagentRequestsByThread(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  delegated: ReadonlyArray<{
    readonly parentThreadId: ThreadId;
    readonly request: RolledUpRequest;
  }> = [],
  ancestry: ReadonlyArray<Pick<OrchestrationV2ThreadShell, "id" | "lineage">> = [],
): ReadonlyMap<ThreadId, RolledUpRequest> {
  const requests = new Map<ThreadId, RolledUpRequest>();
  let byId: ReadonlyMap<ThreadId, Pick<OrchestrationV2ThreadShell, "lineage">> | undefined;
  const flag = (firstParentId: ThreadId | null, request: RolledUpRequest, seen: Set<ThreadId>) => {
    // The coordinator answers child questions; approvals and user-only cards need the user.
    if (request === "user_input") return;
    byId ??= new Map([...ancestry, ...threads].map((thread) => [thread.id, thread] as const));
    let parentId = firstParentId;
    while (parentId !== null && !seen.has(parentId)) {
      seen.add(parentId);
      if (requests.get(parentId) !== "approval") requests.set(parentId, request);
      const parent = byId.get(parentId);
      parentId =
        parent?.lineage.relationshipToParent === "subagent" || parent?.lineage.sideChat === true
          ? parent.lineage.parentThreadId
          : null;
    }
  };
  for (const child of threads) {
    const parentId = child.lineage.parentThreadId;
    if (child.lineage.sideChat === true) {
      const request = sideChatRequest(child);
      if (parentId !== null && request !== null && requests.get(parentId) !== "approval") {
        requests.set(parentId, request);
      }
      continue;
    }
    if (child.lineage.relationshipToParent !== "subagent") continue;
    const request = rolledUpRequest(child, subagentRequest(child));
    if (request !== null) flag(parentId, request, new Set([child.id]));
  }
  for (const task of delegated) flag(task.parentThreadId, task.request, new Set());
  return requests.size === 0 ? EMPTY_SUBAGENT_REQUESTS : requests;
}

/** Select only descendants whose requests can propagate to a listed row. */
export function threadRequestDescendants<
  T extends Pick<OrchestrationV2ThreadShell, "id" | "lineage">,
>(threads: ReadonlyArray<T>, parents: ReadonlyArray<{ readonly id: ThreadId }>): ReadonlyArray<T> {
  const children = new Map<ThreadId, T[]>();
  for (const thread of threads) {
    const { parentThreadId, relationshipToParent, sideChat } = thread.lineage;
    if (parentThreadId === null || (relationshipToParent !== "subagent" && sideChat !== true))
      continue;
    const siblings = children.get(parentThreadId) ?? [];
    siblings.push(thread);
    children.set(parentThreadId, siblings);
  }
  const seen = new Set(parents.map(({ id }) => id));
  const queue = [...seen];
  const descendants: T[] = [];
  for (let index = 0; index < queue.length; index++) {
    for (const child of children.get(queue[index]!) ?? []) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      queue.push(child.id);
      descendants.push(child);
    }
  }
  return descendants;
}
