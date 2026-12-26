import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import type { OrchestrationV2ThreadShell, ThreadId } from "@t3tools/contracts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

export type AgentRole =
  | "orchestrator"
  | "worker"
  | "reviewer"
  | "tester"
  | "researcher"
  | "designer"
  | "planner";

// `delegate_task` writes the role the caller asked for into the first line of the child's prompt.
const DELEGATED_ROLE = /^Act as the (\w+) sub-agent for this task\.\s*/;

const DELEGATED_ROLES: Readonly<Record<string, AgentRole>> = {
  implementation: "worker",
  research: "researcher",
  review: "reviewer",
  design: "designer",
  test: "tester",
};

const TITLE_ROLES: ReadonlyArray<readonly [AgentRole, RegExp]> = [
  ["worker", /\b(?:implement|fix|repair|build|refactor|(?:add|write|update|create)\b)/i],
  ["reviewer", /\b(?:review|audit|critic|verdict)/i],
  ["tester", /\b(?:tests?|testing|tester|qa|regressions?|verify|verification)\b/i],
  ["researcher", /\b(?:research|scout|explor|investigat|analy[sz]|(?:find|search)\b)/i],
  ["designer", /\bdesign/i],
  ["planner", /\b(?:plan|planner|planning|architect\w*)\b/i],
];

/** The caller's role, else orchestrator, else the text model's pick, else the title's first role. */
export function resolveAgentRole(input: {
  readonly prompt: string;
  readonly title: string;
  readonly spawnedAgents: boolean;
  readonly generated?: AgentRole | undefined;
}): AgentRole {
  const delegated = DELEGATED_ROLES[DELEGATED_ROLE.exec(input.prompt)?.[1] ?? ""];
  if (delegated) return delegated;
  if (input.spawnedAgents) return "orchestrator";
  if (input.generated) return input.generated;
  let role: AgentRole = "worker";
  let first = Number.POSITIVE_INFINITY;
  for (const [candidate, pattern] of TITLE_ROLES) {
    const index = input.title.search(pattern);
    if (index !== -1 && index < first) {
      role = candidate;
      first = index;
    }
  }
  return role;
}

export function agentTaskText(titleOrPrompt: string): string {
  return formatSubagentDisplayTitle(titleOrPrompt.replace(DELEGATED_ROLE, ""));
}

/** Drops a trailing "(Opus)" the card already shows as its model; other parentheses stay. */
export function stripModelTag(task: string, modelLabel: string, modelSlug: string | null): string {
  const tag = /\s*\(([^()]+)\)$/.exec(task);
  if (!tag) return task;
  const name = tag[1]!.trim().toLowerCase();
  const named = `${modelLabel} ${modelSlug ?? ""}`.toLowerCase().split(/[\s/:-]+/);
  return name.split(/[\s-]+/).every((word) => named.includes(word))
    ? task.slice(0, tag.index)
    : task;
}

export function isAgentFinished(agent: {
  readonly status: string;
  readonly completedAt: unknown;
}): boolean {
  // Resumable agents go idle when they finish; only their completion time says so.
  return agent.status === "completed" || (agent.status === "idle" && agent.completedAt !== null);
}

export type SettledGroup = "finished" | "failed";

/** The toggle a settled agent waits behind; null keeps its card in the tree. */
export function settledGroup(agent: {
  readonly status: string;
  readonly completedAt: unknown;
}): SettledGroup | null {
  if (agent.status === "failed") return "failed";
  return isAgentFinished(agent) ? "finished" : null;
}

/** Alive but not working: on background work, subagents included, or on another thread. */
export function isThreadWaiting(
  thread: Pick<
    OrchestrationV2ThreadShell,
    "status" | "activityRunStatus" | "blockedOnThreadWait" | "pendingBackgroundTasks"
  >,
): boolean {
  if (thread.status === "failed") return false;
  return (
    thread.activityRunStatus === "waiting" ||
    (thread.activityRunStatus === "running" && thread.blockedOnThreadWait === true) ||
    backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? [])
  );
}

/**
 * Threads whose card stays out of "Finished" and "Failed": the viewed one, running or waiting ones, and
 * every ancestor of those, so the tree never tucks them away with a settled parent.
 */
export function selectAgentTreeKept(
  viewedThreadId: ThreadId,
  threads: ReadonlyArray<
    Pick<
      OrchestrationV2ThreadShell,
      | "id"
      | "lineage"
      | "status"
      | "activityRunStatus"
      | "blockedOnThreadWait"
      | "pendingBackgroundTasks"
    >
  >,
): ReadonlyArray<ThreadId> {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const kept = new Set<ThreadId>();
  const keep = (threadId: ThreadId | null | undefined) => {
    while (threadId && !kept.has(threadId)) {
      kept.add(threadId);
      const lineage = byId.get(threadId)?.lineage;
      threadId = lineage?.relationshipToParent === "subagent" ? lineage.parentThreadId : null;
    }
  };
  keep(viewedThreadId);
  for (const thread of threads) {
    const { id, status, activityRunStatus } = thread;
    const live = activityRunStatus != null || status === "queued";
    if (live || isThreadWaiting(thread)) keep(id);
  }
  return [...kept];
}
