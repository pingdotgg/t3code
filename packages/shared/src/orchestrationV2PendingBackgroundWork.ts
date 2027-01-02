import { type ThreadId, RunId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2SubagentWorkflow,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  isOrchestrationV2WorkActive,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as Predicate from "effect/Predicate";

import { resolveT3McpToolId } from "./t3McpToolPresentation.ts";

const BACKGROUND_TURN_ITEM_TYPES = new Set<OrchestrationV2TurnItem["type"]>([
  "command_execution",
  "dynamic_tool",
  "subagent",
]);

// Plans and text streams can stay open across tool calls without executing work.
const EXECUTION_TURN_ITEM_TYPES = new Set<OrchestrationV2TurnItem["type"]>([
  ...BACKGROUND_TURN_ITEM_TYPES,
  "file_change",
  "file_search",
  "web_search",
  "compaction",
]);

// waiting is completed work awaiting checkpoints. rolled_back passes rollbackEndedBackgroundWork first.
const SETTLED_FOR_BACKGROUND_WAIT_RUN_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "cancelled",
  "completed",
  "failed",
  "interrupted",
  "rolled_back",
  "waiting",
]);

export type PendingBackgroundWorkTask = OrchestrationV2PendingBackgroundTask;

export function turnItemUpdateCanEndBackgroundWork(
  item: Pick<OrchestrationV2TurnItem, "type" | "status">,
): boolean {
  return BACKGROUND_TURN_ITEM_TYPES.has(item.type) && !isOrchestrationV2WorkActive(item.status);
}

export function deriveBlockedOnThreadWait(input: {
  readonly activeRun: Pick<OrchestrationV2Run, "id" | "status"> | null;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): boolean {
  if (input.activeRun?.status !== "running") return false;
  let hasWait = false;
  for (const item of input.turnItems) {
    if (
      item.runId !== input.activeRun.id ||
      !EXECUTION_TURN_ITEM_TYPES.has(item.type) ||
      (item.status !== "running" && item.status !== "waiting") ||
      // App-owned rows track the child, including the child a blocking delegate is waiting for.
      (item.type === "subagent" && item.origin === "app_owned")
    ) {
      continue;
    }
    if (item.type !== "dynamic_tool") return false;
    const tool = resolveT3McpToolId(item.toolName);
    if (
      tool !== "t3_thread_wait" &&
      !(
        tool === "delegate_task" &&
        Predicate.isObject(item.input) &&
        Reflect.get(item.input, "mode") === "wait"
      )
    ) {
      return false;
    }
    hasWait = true;
  }
  return hasWait;
}

/** A provider instance's background subagent outlives its run and still calls tools. */
export function hasPendingBackgroundSubagent(
  tasks: ReadonlyArray<PendingBackgroundWorkTask> | undefined,
  providerInstanceId: OrchestrationV2ProviderThread["providerInstanceId"] | undefined,
): boolean {
  return (
    tasks?.some(
      (task) => task.kind === "subagent" && task.providerInstanceId === providerInstanceId,
    ) ?? false
  );
}

export function backgroundWorkHoldsCompletion(
  tasks: ReadonlyArray<Pick<PendingBackgroundWorkTask, "kind" | "awaited">>,
): boolean {
  return tasks.some(
    (task) => task.awaited === true || backgroundWorkKindHoldsCompletion(task.kind),
  );
}

/** The agent waits on work only a person can finish, such as a sign-in link, so the thread asks for input. */
export function backgroundWorkNeedsUserAction(
  tasks: ReadonlyArray<Pick<PendingBackgroundWorkTask, "needsUserAction">>,
): boolean {
  return tasks.some((task) => task.needsUserAction === true);
}

// Commands and monitors are as often a dev server or its watchdog as a wait, so they hold
// only when the agent marks them awaited.
function backgroundWorkKindHoldsCompletion(kind: PendingBackgroundWorkTask["kind"]): boolean {
  switch (kind) {
    case "command":
    case "monitor":
      return false;
    case "subagent":
    case "background_task":
      return true;
  }
}

const PULL_REQUEST_WATCH_TASK_ID = "pull-request-watch:";

export const isPullRequestWatchTask = (task: Pick<PendingBackgroundWorkTask, "taskId">) =>
  task.taskId.startsWith(PULL_REQUEST_WATCH_TASK_ID);

/**
 * A monitor wakes the agent once per line, so a progress wake run's completion waits for the
 * monitor to end. A pull request watch wakes only on news and holds while its checks run.
 */
export function monitorHoldsWakeCompletion(
  thread: Pick<OrchestrationV2ThreadShell, "latestRunBackgroundWake" | "pendingBackgroundTasks">,
): boolean {
  return (
    thread.latestRunBackgroundWake === true &&
    (thread.pendingBackgroundTasks ?? []).some(
      (task) => task.kind === "monitor" && !isPullRequestWatchTask(task),
    )
  );
}

type PendingBackgroundWorkRun = Pick<OrchestrationV2Run, "id" | "ordinal" | "status">;

type PendingBackgroundWorkPullRequest = Pick<
  ThreadPullRequestLink,
  "host" | "repository" | "number" | "url" | "source" | "watch"
> & {
  readonly snapshot: Pick<NonNullable<ThreadPullRequestLink["snapshot"]>, "state"> | null;
};

type PendingBackgroundWorkProviderThread = Pick<
  OrchestrationV2ProviderThread,
  "id" | "pendingBackgroundTasks" | "rollbackKeptBackgroundWork"
> &
  Partial<Pick<OrchestrationV2ProviderThread, "providerInstanceId" | "providerSessionId">>;

type PendingBackgroundWorkTurnItem = {
  readonly id: OrchestrationV2TurnItem["id"] | string;
  readonly type: OrchestrationV2TurnItem["type"];
  readonly status: OrchestrationV2TurnItem["status"];
  readonly title: string | null;
  /** Shell readers join the owner, even when its provider thread belongs to a child app thread. */
  readonly owningProviderInstanceId?: OrchestrationV2ProviderThread["providerInstanceId"];
  readonly runId?: OrchestrationV2Run["id"] | string | null;
  readonly providerThreadId?: OrchestrationV2TurnItem["providerThreadId"];
  readonly nativeItemRef?: {
    readonly nativeId: string | null;
  } | null;
  readonly input?: unknown;
  readonly monitor?: boolean | undefined;
  readonly prompt?: string | undefined;
  readonly childThreadId?: ThreadId | null;
  readonly remoteChild?: { readonly environmentId: string; readonly threadId: string } | undefined;
  readonly origin?: string;
  readonly subagentId?: string;
};

/** Follow-ups sent to one child thread, here or on a linked environment, are one agent. */
export function subagentChildKey(item: PendingBackgroundWorkTurnItem): string | null {
  if (item.childThreadId != null) return item.childThreadId;
  const remote = item.remoteChild;
  return remote === undefined ? null : `${remote.environmentId}:${remote.threadId}`;
}

function isPersistentDynamicToolInput(input: unknown): boolean {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return false;
  }
  return Reflect.get(input, "persistent") === true;
}

function descriptionFromTurnItem(item: PendingBackgroundWorkTurnItem): string | undefined {
  if (typeof item.title === "string" && item.title.trim().length > 0) {
    return item.title.trim();
  }
  if (item.type === "command_execution" && typeof item.input === "string") {
    const command = item.input.trim();
    return command.length > 0 ? command : undefined;
  }
  if (item.type === "dynamic_tool") {
    const toolName = Reflect.get(item, "toolName");
    if (typeof toolName === "string" && toolName.trim().length > 0) {
      return toolName.trim();
    }
  }
  if (item.type === "subagent" && typeof item.prompt === "string") {
    const prompt = item.prompt.trim();
    return prompt.length > 0 ? prompt : undefined;
  }
  return undefined;
}

function pendingTaskFromTurnItem(
  taskId: string,
  item: PendingBackgroundWorkTurnItem,
): PendingBackgroundWorkTask {
  const description = descriptionFromTurnItem(item);
  const named = {
    taskId,
    ...(item.runId == null ? {} : { runId: RunId.make(item.runId) }),
    ...(description === undefined ? {} : { description }),
    // Clients find the turn item by this key when the task id is not the item's.
    ...(taskId === (item.nativeItemRef?.nativeId || String(item.id))
      ? {}
      : { nativeItemId: String(item.id) }),
  };
  switch (item.type) {
    case "subagent":
      return {
        ...named,
        kind: "subagent",
        ...(item.owningProviderInstanceId === undefined
          ? {}
          : { providerInstanceId: item.owningProviderInstanceId }),
        ...(item.childThreadId == null ? {} : { childThreadId: item.childThreadId }),
      };
    case "command_execution":
      return { ...named, kind: item.monitor === true ? "monitor" : "command" };
    default:
      return { ...named, kind: "background_task" };
  }
}

function nativeTaskIdFromTurnItem(item: PendingBackgroundWorkTurnItem): string {
  // A delegated task is addressed by its task id, the one task_status and task_cancel take.
  if (item.type === "subagent" && item.origin === "app_owned" && item.subagentId) {
    return item.subagentId;
  }
  const nativeId = item.nativeItemRef?.nativeId;
  if (typeof nativeId === "string" && nativeId.length > 0) {
    return nativeId;
  }
  return String(item.id);
}

/** Items Stop ends, without the pending list's settled-run gate. */
export function pendingBackgroundTurnItems<Item extends PendingBackgroundWorkTurnItem>(input: {
  readonly turnItems: ReadonlyArray<Item>;
  readonly runs?: ReadonlyArray<PendingBackgroundWorkRun>;
}): ReadonlyArray<Item> {
  const rolledBackRunIds = new Set(
    (input.runs ?? []).filter((run) => run.status === "rolled_back").map((run) => String(run.id)),
  );
  return input.turnItems.filter(
    (item) =>
      BACKGROUND_TURN_ITEM_TYPES.has(item.type) &&
      isOrchestrationV2WorkActive(item.status) &&
      !(item.type === "dynamic_tool" && isPersistentDynamicToolInput(item.input)) &&
      (item.runId === undefined ||
        item.runId === null ||
        !rolledBackRunIds.has(String(item.runId))),
  );
}

/** The input of the command row that shows the server preparing a run's workspace. */
export const WORKSPACE_PREPARATION_INPUT = "Preparing workspace";

/**
 * Whether stopping this provider thread's turn would also end background work. Work in another
 * provider session, delegated tasks and workspace preparation survive.
 */
export function stoppingTurnEndsBackgroundWork(input: {
  readonly providerThreadId: OrchestrationV2Run["providerThreadId"];
  readonly providerThreads: ReadonlyArray<PendingBackgroundWorkProviderThread>;
  readonly turnItems: ReadonlyArray<PendingBackgroundWorkTurnItem>;
  readonly runs: ReadonlyArray<PendingBackgroundWorkRun>;
}): boolean {
  const providerThread = (id: PendingBackgroundWorkTurnItem["providerThreadId"]) =>
    input.providerThreads.find((thread) => thread.id === id);
  const stopped = providerThread(input.providerThreadId);
  return (
    (stopped?.pendingBackgroundTasks ?? []).length > 0 ||
    pendingBackgroundTurnItems(input).some((item) => {
      const sessionId = providerThread(item.providerThreadId)?.providerSessionId;
      if (sessionId != null && sessionId !== stopped?.providerSessionId) return false;
      return item.type === "subagent"
        ? item.origin !== "app_owned"
        : item.type !== "command_execution" || item.input !== WORKSPACE_PREPARATION_INPUT;
    })
  );
}

/** Rosters are not run-tied, so after a rollback only the provider can say its work still runs. */
function rollbackEndedBackgroundWork(input: {
  readonly latestRun?: PendingBackgroundWorkRun | null | undefined;
  readonly providerThreads: ReadonlyArray<PendingBackgroundWorkProviderThread>;
  readonly activeProviderThreadId?: string | null;
}): boolean {
  return (
    input.latestRun?.status === "rolled_back" &&
    input.providerThreads.find((thread) => thread.id === input.activeProviderThreadId)
      ?.rollbackKeptBackgroundWork !== true
  );
}

export function derivePendingBackgroundWork(input: {
  readonly latestRun: PendingBackgroundWorkRun | null | undefined;
  readonly providerThreads: ReadonlyArray<PendingBackgroundWorkProviderThread>;
  readonly turnItems: ReadonlyArray<PendingBackgroundWorkTurnItem>;
  readonly activeProviderThreadId?: string | null;
  readonly hasActiveRun?: boolean;
  /** Excludes rolled-back runs; optional only when the caller already filtered them, as SQL shell reads do. */
  readonly runs?: ReadonlyArray<PendingBackgroundWorkRun>;
  readonly pullRequests?: ReadonlyArray<PendingBackgroundWorkPullRequest> | undefined;
}): ReadonlyArray<PendingBackgroundWorkTask> {
  const hasActiveRun =
    input.hasActiveRun ??
    input.runs?.some(
      (run) => run.status === "preparing" || run.status === "starting" || run.status === "running",
    ) ??
    false;
  if (hasActiveRun) {
    return [];
  }
  // A rewind leaves the thread's pull request watches in place.
  if (input.latestRun == null || rollbackEndedBackgroundWork(input)) {
    return pullRequestWatchTasks(input.pullRequests);
  }
  if (!SETTLED_FOR_BACKGROUND_WAIT_RUN_STATUSES.has(input.latestRun.status)) {
    return [];
  }

  const byTaskId = new Map<string, PendingBackgroundWorkTask>();

  const providerThreads =
    input.activeProviderThreadId === undefined || input.activeProviderThreadId === null
      ? input.providerThreads
      : input.providerThreads.filter((thread) => thread.id === input.activeProviderThreadId);

  for (const providerThread of providerThreads) {
    for (const task of providerThread.pendingBackgroundTasks ?? []) {
      if (task.taskId.length === 0) {
        continue;
      }
      const existing = byTaskId.get(task.taskId);
      if (existing !== undefined) {
        if (
          existing.kind === "subagent" &&
          task.kind === "subagent" &&
          existing.childThreadId === undefined &&
          task.childThreadId != null
        ) {
          byTaskId.set(task.taskId, { ...existing, childThreadId: task.childThreadId });
        }
        continue;
      }
      const { description: rawDescription, ...named } = task;
      const description = rawDescription?.trim();
      byTaskId.set(task.taskId, {
        ...named,
        ...(task.kind === "subagent"
          ? { providerInstanceId: providerThread.providerInstanceId }
          : {}),
        ...(description === undefined || description.length === 0 ? {} : { description }),
      });
    }
  }

  const remoteChildKeyByTaskId = new Map<string, string>();
  for (const item of pendingBackgroundTurnItems(input)) {
    const taskId = nativeTaskIdFromTurnItem(item);
    const existing = byTaskId.get(taskId);
    if (existing !== undefined) {
      if (
        existing.kind === "subagent" &&
        item.type === "subagent" &&
        existing.childThreadId === undefined &&
        !remoteChildKeyByTaskId.has(taskId)
      ) {
        if (item.childThreadId != null) {
          byTaskId.set(taskId, { ...existing, childThreadId: item.childThreadId });
        } else {
          const childKey = subagentChildKey(item);
          if (childKey !== null) {
            remoteChildKeyByTaskId.set(taskId, childKey);
          }
        }
      }
      continue;
    }

    byTaskId.set(taskId, pendingTaskFromTurnItem(taskId, item));
    const childKey = item.type === "subagent" ? subagentChildKey(item) : null;
    if (childKey !== null && item.childThreadId == null) {
      remoteChildKeyByTaskId.set(taskId, childKey);
    }
  }

  for (const task of pullRequestWatchTasks(input.pullRequests)) byTaskId.set(task.taskId, task);

  // Follow-up tasks can share a child thread; the pending list counts agents, not messages.
  const childKeys = new Set<string>();
  return Array.from(byTaskId.values()).filter((task) => {
    if (task.kind !== "subagent") return true;
    const childKey = task.childThreadId ?? remoteChildKeyByTaskId.get(task.taskId);
    if (childKey === undefined) return true;
    if (childKeys.has(childKey)) return false;
    childKeys.add(childKey);
    return true;
  });
}

/** The agents inside each workflow, by the workflow's subagent id. */
export type WorkflowAgentCounts = ReadonlyMap<
  string,
  { readonly live: number; readonly total: number }
>;

/** `live` applies while the workflow runs; between phases the workflow itself is the one agent. */
function countWorkflowAgents(workflow: Pick<OrchestrationV2SubagentWorkflow, "agents">) {
  const unfinished = workflow.agents.filter(
    (agent) => agent.state === "queued" || (agent.state === "running" && agent.stopped !== true),
  );
  return { live: Math.max(1, unfinished.length), total: Math.max(1, workflow.agents.length) };
}

export function deriveWorkflowAgentCounts(
  subagents: ReadonlyArray<Pick<OrchestrationV2Subagent, "id" | "workflow">>,
): WorkflowAgentCounts {
  const counts = new Map<string, ReturnType<typeof countWorkflowAgents>>();
  for (const { id, workflow } of subagents) {
    if (workflow !== undefined) counts.set(id, countWorkflowAgents(workflow));
  }
  return counts;
}

/** Active subagents currently running on a thread, whether or not the parent run is still active. */
export function deriveRunningSubagentCount(input: {
  readonly latestRun?: PendingBackgroundWorkRun | null | undefined;
  readonly providerThreads: ReadonlyArray<PendingBackgroundWorkProviderThread>;
  readonly turnItems: ReadonlyArray<PendingBackgroundWorkTurnItem>;
  readonly activeProviderThreadId?: string | null;
  /** Excludes rolled-back runs; optional only when the caller already filtered them, as SQL shell reads do. */
  readonly runs?: ReadonlyArray<PendingBackgroundWorkRun>;
  /** A running workflow counts as its unfinished agents. */
  readonly workflowAgents?: ReadonlyMap<string, { readonly live: number }>;
}): number {
  if (rollbackEndedBackgroundWork(input)) {
    return 0;
  }

  const byTaskId = new Map<string, string | null>();
  const liveByTaskId = new Map<string, number>();
  const providerThreads =
    input.activeProviderThreadId === undefined || input.activeProviderThreadId === null
      ? input.providerThreads
      : input.providerThreads.filter((thread) => thread.id === input.activeProviderThreadId);

  for (const providerThread of providerThreads) {
    for (const task of providerThread.pendingBackgroundTasks ?? []) {
      if (task.kind !== "subagent" || task.taskId.length === 0) {
        continue;
      }
      const existing = byTaskId.get(task.taskId);
      if (existing === undefined) {
        byTaskId.set(task.taskId, task.childThreadId ?? null);
      } else if (existing === null && task.childThreadId != null) {
        byTaskId.set(task.taskId, task.childThreadId);
      }
    }
  }

  for (const item of pendingBackgroundTurnItems(input)) {
    if (item.type !== "subagent") {
      continue;
    }
    const taskId = nativeTaskIdFromTurnItem(item);
    const existing = byTaskId.get(taskId);
    const childKey = subagentChildKey(item);
    const live = item.subagentId && input.workflowAgents?.get(item.subagentId)?.live;
    if (live) liveByTaskId.set(taskId, live);
    if (existing === undefined || (existing === null && childKey !== null)) {
      byTaskId.set(taskId, childKey);
    }
  }

  const liveByAgent = new Map<string, number>();
  for (const [taskId, childKey] of byTaskId) {
    const agent = childKey === null ? `task:${taskId}` : `child:${childKey}`;
    liveByAgent.set(agent, Math.max(liveByAgent.get(agent) ?? 1, liveByTaskId.get(taskId) ?? 1));
  }
  let count = 0;
  for (const live of liveByAgent.values()) count += live;
  return count;
}

export function pullRequestWatchTaskId(
  link: Pick<ThreadPullRequestLink, "host" | "repository" | "number">,
) {
  return `${PULL_REQUEST_WATCH_TASK_ID}${link.host.toLowerCase()}/${link.repository.toLowerCase()}#${link.number}`;
}

/** Whether a pull request watch still holds its thread. */
export const awaitsPullRequest = (
  pullRequests: ReadonlyArray<PendingBackgroundWorkPullRequest> | undefined,
): boolean => pullRequestWatchTasks(pullRequests).some((task) => task.awaited === true);

function pullRequestWatchTasks(
  pullRequests: ReadonlyArray<PendingBackgroundWorkPullRequest> | undefined,
): Array<PendingBackgroundWorkTask> {
  return (pullRequests ?? []).flatMap((link) =>
    link.watch === undefined || link.source === "stack-dismissed"
      ? []
      : [
          {
            // Links store their normalized identity, and this id only has to be unique within the
            // thread, so it reads those fields instead of parsing the URL.
            taskId: pullRequestWatchTaskId(link),
            description: `Watching pull request #${link.number}`,
            kind: "monitor" as const,
            // Once every check finished, a person moves the PR next: the watch stays on but holds
            // nothing, unless the agent said it acts on the PR itself. A merged PR's watch holds
            // until its read wakes the agent, so settling on merge waits.
            ...(link.watch.checksPending === false &&
            link.watch.until !== "merged" &&
            link.snapshot?.state !== "merged"
              ? {}
              : { awaited: true as const }),
          },
        ],
  );
}
