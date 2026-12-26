import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import type { ProviderThreadId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { SwarmTeam } from "@t3tools/contracts/composerContext";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import { continuationChainRunIds } from "@t3tools/shared/orchestrationV2ManualContinuation";
import * as DateTime from "effect/DateTime";

type Status = OrchestrationV2Subagent["status"];
type Item = ThreadStructure["turnItems"][number];
type Swarm = NonNullable<OrchestrationV2Subagent["swarm"]>;
type Agent = Pick<OrchestrationV2Subagent, "id" | "childThreadId" | "driver" | "origin" | "swarm"> &
  Partial<Pick<OrchestrationV2Subagent, "title" | "progress">>;
export type HiveGroup = (Agent & { childThreadId: ThreadId; swarm: Swarm })[];

export function hiveTarget(selection: ModelSelection) {
  const effort = ["reasoningEffort", "effort", "thinking", "variant"]
    .map((key) => getModelSelectionStringOptionValue(selection, key))
    .find(Boolean);
  return [selection.instanceId, selection.model, effort].filter(Boolean).join(" · ");
}

// IdAllocator wraps the MCP command in encodeURIComponent. The namespace and
// request key are already encoded inside it. Never join by title or position.
function hiveRequestKey(taskId: string) {
  const prefix = "node:delegated-task:";
  if (!taskId.startsWith(prefix)) return;
  try {
    const command = decodeURIComponent(taskId.slice(prefix.length));
    const match = /^command:mcp:[^:]+:(?:delegate-task|remote-delegate):([^:]+)$/.exec(command);
    return match?.[1] ? decodeURIComponent(match[1]) : undefined;
  } catch {
    return;
  }
}

// Count reported tasks across the lead's continuation chain, never requested seats or selections.
export function swarmRunSummary(
  tasks: readonly OrchestrationV2Subagent[],
  runIds: RunId | ReadonlySet<RunId>,
) {
  const counts = new Map<Status, number>();
  let latest: OrchestrationV2Subagent | undefined;
  for (const task of tasks) {
    if (
      typeof runIds === "string"
        ? task.runId !== runIds
        : task.runId === null || !runIds.has(task.runId)
    )
      continue;
    const status = task.parked ? "waiting" : task.status;
    counts.set(status, (counts.get(status) ?? 0) + 1);
    if (
      (task.progress?.trim() || task.title?.trim() || task.workerRole) &&
      (!latest || DateTime.toEpochMillis(task.updatedAt) > DateTime.toEpochMillis(latest.updatedAt))
    )
      latest = task;
  }
  return { counts, latest };
}

export function hiveTeamRows(
  team: SwarmTeam,
  runId: RunId,
  projection: ThreadStructure,
  tasks: readonly OrchestrationV2Subagent[],
) {
  const chainRunIds = continuationChainRunIds(runId, projection.runs);
  const workers = new Map(
    projection.thread.workflowState?.workers
      .filter((worker) => worker.ownerRunId != null && chainRunIds.has(worker.ownerRunId))
      .map((worker) => [worker.workerId, worker]),
  );
  const items = new Map(
    projection.turnItems.flatMap((item) =>
      item.type === "subagent" && item.runId !== null && chainRunIds.has(item.runId)
        ? [[item.subagentId, item] as const]
        : [],
    ),
  );
  const byKey = new Map(team.helpers.map((helper) => [helper.id, helper]));
  const observed = tasks
    .filter((task) => task.runId !== null && chainRunIds.has(task.runId))
    .map((task) => {
      const key = task.origin === "app_owned" ? hiveRequestKey(task.id) : undefined;
      return {
        task,
        worker: workers.get(task.id),
        item: items.get(task.id),
        helper: key ? byKey.get(key) : undefined,
      };
    });
  const matched = new Set(observed.map((row) => row.helper?.id));
  return {
    observed,
    missing: team.helpers.filter((helper) => !matched.has(helper.id)),
  };
}

export interface HiveMember {
  id: string;
  name: string;
  role: string;
  threadId: ThreadId;
  task?: string | undefined;
  model?: string | undefined;
}

type DelegateReport = "progress" | "result" | "failure";

export interface HiveEvent {
  id: string;
  at: number;
  change:
    | { kind: "status"; members: HiveMember[]; status: Status | null }
    | {
        kind: "post";
        from: HiveMember | null;
        mentions: string[];
        channel: string;
        text: string;
        report?: DelegateReport;
      }
    | { kind: "tool"; from: HiveMember | null; title: string; waiting: boolean };
}

export interface HiveBoardPost {
  report?: DelegateReport;
  id: string;
  seq: number;
  at: number;
  from: HiveMember | null;
  mentions: string[];
  channel: string;
  text: string;
}

export interface HiveMemberSnapshot extends HiveMember {
  status: Status | null;
  activity?: string | undefined;
  lastPostSeq?: number | undefined;
  lastPostText?: string | undefined;
  lastActiveAt?: number | undefined;
}

export interface SwarmPlanThread {
  id: string;
  title: string;
  goal: string;
  tasks: string[];
}

export interface SwarmPlan {
  title?: string | undefined;
  goalTitle?: string | undefined;
  goalLine?: string | undefined;
  tasks: Record<string, string>;
  threads: SwarmPlanThread[];
}

export interface SwarmWorkstreamGroup {
  id: string;
  title: string;
  goal: string;
  members: HiveMemberSnapshot[];
  doneCount: number;
  totalCount: number;
  status: "moving" | "not_started" | "done";
  nowActivity?: string | undefined;
}

export interface SwarmOverviewModel {
  isStarting: boolean;
  title?: string | undefined;
  goalTitle?: string | undefined;
  goalLine?: string | undefined;
  running: HiveMemberSnapshot[];
  standingBy: HiveMemberSnapshot[];
  done: HiveMemberSnapshot[];
  doneCount: number;
  totalCount: number;
  openThreadsCount: number;
  threads: SwarmWorkstreamGroup[];
  coordinatorLastPost: HiveBoardPost | null;
  durationMs: number;
}

export function isNativeSwarmMember(agent: Agent): agent is HiveGroup[number] {
  return (
    agent.origin === "provider_native" &&
    agent.driver === "antigravity" &&
    !!agent.swarm &&
    !!agent.childThreadId
  );
}

export function swarmGroups(agents: readonly Agent[]) {
  const groups = new Map<ProviderThreadId, HiveGroup>();
  for (const agent of agents) {
    if (!isNativeSwarmMember(agent)) continue;
    const key = agent.swarm.coordinator;
    const group = groups.get(key) ?? [];
    group.push(agent);
    groups.set(key, group);
  }
  return groups;
}

export const normalizeMemberHandle = (name: string) => name.trim().replace(/^@/, "").toLowerCase();
const handle = normalizeMemberHandle;

export function isSettledStatus(status: Status | null | undefined): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

export function isWorkingStatus(status: Status | null | undefined): boolean {
  return status === "running";
}

export function workerDisplayTitle(title: string | undefined | null, threadId: ThreadId) {
  const text = title?.trim();
  return text &&
    text !== threadId &&
    !/^(?:thread|node|command)(?::|%3a)|^[\da-f]{8}-[\da-f-]{27}$/i.test(text)
    ? text
    : undefined;
}

export function extractSwarmPlan(
  parentItems: readonly Item[],
  coordinatorThreadId?: ProviderThreadId,
): SwarmPlan {
  let title: string | undefined;
  let goalTitle: string | undefined;
  let goalLine: string | undefined;
  const tasks: Record<string, string> = {};
  let threads: SwarmPlanThread[] = [];

  for (const item of parentItems) {
    if (item.type !== "dynamic_tool") continue;
    if (
      coordinatorThreadId &&
      item.providerThreadId &&
      item.providerThreadId !== coordinatorThreadId
    ) {
      continue;
    }
    const input =
      item.input && typeof item.input === "object" ? (item.input as Record<string, unknown>) : null;
    if (!input) continue;

    // Extract title from swarm{action: "title", title: "..."}
    if (item.toolName === "swarm" || item.swarmTool?.name === "swarm") {
      if (input.action === "title" && typeof input.title === "string" && input.title.trim()) {
        title = input.title.trim();
      }
    }

    // Extract plan.json written via write_file
    const pathValue =
      typeof input.Path === "string"
        ? input.Path
        : typeof input.path === "string"
          ? input.path
          : null;
    const contentValue =
      typeof input.Content === "string"
        ? input.Content
        : typeof input.content === "string"
          ? input.content
          : null;
    if (pathValue && /[\\/]swarm[\\/]plan\.json$/i.test(pathValue) && contentValue) {
      try {
        const parsed = JSON.parse(contentValue) as {
          goal?: { title?: unknown; line?: unknown };
          tasks?: Record<string, unknown>;
          threads?: Array<{ id?: unknown; title?: unknown; goal?: unknown; tasks?: unknown }>;
        };
        if (parsed.goal) {
          if (typeof parsed.goal.title === "string" && parsed.goal.title.trim()) {
            goalTitle = parsed.goal.title.trim();
          }
          if (typeof parsed.goal.line === "string" && parsed.goal.line.trim()) {
            goalLine = parsed.goal.line.trim();
          }
        }
        if (parsed.tasks && typeof parsed.tasks === "object") {
          for (const [k, v] of Object.entries(parsed.tasks)) {
            if (typeof v === "string" && v.trim()) {
              tasks[handle(k)] = v.trim();
            }
          }
        }
        if (Array.isArray(parsed.threads)) {
          threads = parsed.threads
            .filter(
              (t): t is { id: string; title: string; goal?: string; tasks: string[] } =>
                typeof t?.id === "string" &&
                typeof t?.title === "string" &&
                Array.isArray(t?.tasks),
            )
            .map((t) => ({
              id: t.id,
              title: t.title.trim(),
              goal: typeof t.goal === "string" ? t.goal.trim() : "",
              tasks: t.tasks
                .filter((x): x is string => typeof x === "string")
                .map((x) => handle(x)),
            }));
        }
      } catch {
        // Ignore malformed intermediate plan.json payloads.
      }
    }
  }

  return { title, goalTitle, goalLine, tasks, threads };
}

export function workerHiveEvents(
  agents: readonly (Agent &
    Pick<
      OrchestrationV2Subagent,
      "status" | "startedAt" | "updatedAt" | "completedAt" | "result" | "prompt"
    >)[],
  workerTitle: (id: ThreadId) => string | undefined,
  agentLabel: string,
) {
  const events: HiveEvent[] = [];
  const numbers = new Map<ThreadId, number>();
  for (const agent of agents) {
    if (!agent.childThreadId || isNativeSwarmMember(agent)) continue;
    const number = numbers.get(agent.childThreadId) ?? numbers.size + 1;
    numbers.set(agent.childThreadId, number);
    const title = workerTitle(agent.childThreadId)?.trim();
    const prompt = agent.prompt.trim();
    const name =
      workerDisplayTitle(title === prompt ? null : title, agent.childThreadId) ??
      workerDisplayTitle(agent.title?.trim() === prompt ? null : agent.title, agent.childThreadId);
    const reportText = (value: string | null | undefined) => {
      const text = value?.trim();
      return text && text !== prompt && text !== title && text !== agent.title?.trim()
        ? text
        : null;
    };
    const progress = reportText(agent.progress);
    const result = reportText(agent.result);
    const members: HiveMember[] = [
      {
        id: agent.childThreadId,
        threadId: agent.childThreadId,
        name: name ?? `${agentLabel} ${number}`,
        role: "",
        task: progress ?? name,
      },
    ];
    const at = DateTime.toEpochMillis(agent.completedAt ?? agent.updatedAt);
    if (
      agent.startedAt &&
      agent.status !== "pending" &&
      DateTime.toEpochMillis(agent.startedAt) < at
    ) {
      events.push({
        id: agent.id + "/start",
        at: DateTime.toEpochMillis(agent.startedAt),
        change: { kind: "status", members, status: "running" },
      });
    }
    events.push({ id: agent.id, at, change: { kind: "status", members, status: agent.status } });
    const post = (report: DelegateReport, text: string, observedAt: number) => {
      events.push({
        id: agent.id + (report === "progress" ? "/progress" : "/result"),
        at: observedAt,
        change: { kind: "post", report, from: members[0]!, mentions: [], channel: report, text },
      });
    };
    if (progress && progress !== result)
      post("progress", progress, DateTime.toEpochMillis(agent.updatedAt));
    if (result) post(agent.status === "failed" ? "failure" : "result", result, at);
  }
  return events.sort((a, b) => a.at - b.at);
}

export function verifier(member: HiveMember | null) {
  return (
    !!member &&
    (handle(member.role) === "verifier" || /^verifier(?:-\d+)?$/.test(handle(member.name)))
  );
}

export function hiveEvents(
  group: HiveGroup,
  parent: readonly Item[],
  children: ReadonlyMap<ThreadId, readonly Item[]>,
) {
  const events: HiveEvent[] = [];
  function tools(items: readonly Item[], members: HiveMember[] | null) {
    for (const item of items) {
      if (item.type !== "dynamic_tool" || !item.swarmTool) continue;
      if (members === null && item.providerThreadId !== group[0]?.swarm.coordinator) continue;
      const { name, member } = item.swarmTool;
      const from =
        members?.length === 1
          ? members[0]
          : members?.find((m) => member === m.name || member === `${m.name} (${m.role})`);
      // A batch can share one T3 timeline. Never attribute its anonymous posts to the first worker.
      if (members && !from) continue;
      const input = item.input && typeof item.input === "object" ? item.input : {};
      const at =
        item.swarmTool.at ??
        DateTime.toEpochMillis(item.completedAt ?? item.startedAt ?? item.updatedAt);
      const base = { id: item.id, at };
      if (name === "post_message") {
        if (
          item.status !== "completed" ||
          !("text" in input) ||
          typeof input.text !== "string" ||
          !input.text.trim()
        )
          continue;
        const mentions = [
          ...new Set(
            Array.from(input.text.matchAll(/(?:^|[^\w@])@([\w-]+)/g), (m) => handle(m[1]!)),
          ),
        ];
        const channel =
          "channel" in input && typeof input.channel === "string" ? input.channel : "main";
        events.push({
          ...base,
          change: { kind: "post", from: from ?? null, mentions, channel, text: input.text },
        });
      } else {
        if (
          name === "swarm_wait" &&
          item.startedAt &&
          item.status !== "running" &&
          DateTime.toEpochMillis(item.startedAt) < at
        ) {
          events.push({
            id: item.id + "/start",
            at: DateTime.toEpochMillis(item.startedAt),
            change: { kind: "tool", from: from ?? null, title: item.title ?? name, waiting: true },
          });
        }
        events.push({
          ...base,
          change: {
            kind: "tool",
            from: from ?? null,
            title: item.title ?? name,
            waiting: name === "swarm_wait" && item.status === "running",
          },
        });
      }
    }
  }
  tools(parent, null);
  for (const agent of group) {
    const members: HiveMember[] = agent.swarm.members.map((m, index) => ({
      ...m,
      id: `${agent.id}/${index}`,
      threadId: agent.childThreadId,
      task: agent.progress?.trim() || workerDisplayTitle(agent.title, agent.childThreadId),
    }));
    for (const [index, change] of agent.swarm.transitions.entries()) {
      events.push({
        at: change.at,
        id: `${agent.id}/${change.at}/${index}`,
        change: { kind: "status", members, status: members.length === 1 ? change.status : null },
      });
    }
    tools(children.get(agent.childThreadId) ?? [], members);
  }
  // Equal timestamps retain the provider's order within each source.
  return events.sort((a, b) => a.at - b.at);
}

export type HiveReplay = { events: readonly HiveEvent[]; position: number } | null;
export function hiveFrame(live: readonly HiveEvent[], replay: HiveReplay) {
  const timeline = replay?.events ?? live;
  const position = replay?.position ?? timeline.length;
  const members = new Map<string, HiveMemberSnapshot>();
  const board: HiveBoardPost[] = [];
  for (let i = 0; i < position; i++) {
    const entry = timeline[i];
    const change = entry?.change;
    if (!change || !entry) break;
    if (change.kind === "status") {
      for (const m of change.members) {
        const prev = members.get(m.id);
        members.set(m.id, {
          ...prev,
          ...m,
          status: change.status,
          lastActiveAt: entry.at,
        });
      }
    } else {
      if (change.kind === "post") {
        const seq = board.length + 1;
        board.push({ ...change, id: entry.id, seq, at: entry.at });
        if (change.from) {
          const prev = members.get(change.from.id);
          members.set(change.from.id, {
            ...prev,
            ...change.from,
            status: change.report ? (prev?.status ?? null) : "running",
            lastPostSeq: seq,
            lastPostText: change.text,
            lastActiveAt: entry.at,
          });
        }
      } else if (change.from) {
        const prev = members.get(change.from.id);
        members.set(change.from.id, {
          ...prev,
          ...change.from,
          status: change.waiting ? "waiting" : "running",
          activity: change.title,
          lastActiveAt: entry.at,
        });
      }
    }
  }
  return {
    timeline,
    position,
    members: [...members.values()],
    board,
    selected: timeline[position - 1],
  };
}

export function buildSwarmOverviewModel(
  frame: ReturnType<typeof hiveFrame>,
  plan?: SwarmPlan | null,
  fallbackLabels?: {
    executionTitle?: string;
    executionGoal?: string;
    verificationTitle?: string;
    verificationGoal?: string;
    activeTitle?: string;
    doneTitle?: string;
  },
): SwarmOverviewModel {
  const enrichedMembers: HiveMemberSnapshot[] = frame.members.map((member) => {
    const planTask = plan?.tasks[handle(member.name)];
    return {
      ...member,
      task: planTask ?? member.task,
    };
  });

  const done = enrichedMembers.filter((m) => isSettledStatus(m.status));
  const running = enrichedMembers.filter((m) => isWorkingStatus(m.status));
  const standingBy = enrichedMembers.filter(
    (m) => !isSettledStatus(m.status) && !isWorkingStatus(m.status),
  );
  const doneCount = done.filter((m) => m.status === "completed").length;
  const totalCount = enrichedMembers.length;

  const threads: SwarmWorkstreamGroup[] = [];
  if (plan?.threads.length) {
    const assigned = new Set<string>();
    for (const thread of plan.threads) {
      const taskSet = new Set(thread.tasks.map(handle));
      const matched = enrichedMembers.filter((m) => {
        const h = handle(m.name);
        if (taskSet.has(h)) {
          assigned.add(m.id);
          return true;
        }
        return false;
      });
      const groupDone = matched.filter((m) => m.status === "completed").length;
      const groupActive = matched.some((m) => isWorkingStatus(m.status));
      const groupTotal = Math.max(matched.length, thread.tasks.length);
      const status: SwarmWorkstreamGroup["status"] =
        groupTotal > 0 && groupDone >= groupTotal
          ? "done"
          : groupActive || groupDone > 0
            ? "moving"
            : "not_started";
      const activeMember = matched.find((m) => isWorkingStatus(m.status));
      threads.push({
        id: thread.id,
        title: thread.title,
        goal: thread.goal,
        members: matched,
        doneCount: groupDone,
        totalCount: groupTotal,
        status,
        nowActivity: activeMember?.activity ?? activeMember?.task,
      });
    }
    const unassigned = enrichedMembers.filter((m) => !assigned.has(m.id));
    if (unassigned.length > 0) {
      const groupDone = unassigned.filter((m) => m.status === "completed").length;
      const groupActive = unassigned.some((m) => isWorkingStatus(m.status));
      threads.push({
        id: "other",
        title: fallbackLabels?.executionTitle ?? "",
        goal: fallbackLabels?.executionGoal ?? "",
        members: unassigned,
        doneCount: groupDone,
        totalCount: unassigned.length,
        status:
          groupDone === unassigned.length
            ? "done"
            : groupActive || groupDone > 0
              ? "moving"
              : "not_started",
        nowActivity: unassigned.find((m) => isWorkingStatus(m.status))?.activity,
      });
    }
  } else if (enrichedMembers.length > 0) {
    // Fallback grouping when no plan.json is present: separate verifiers from execution workers if both exist,
    // otherwise group into Active vs Finished.
    const verifiers = enrichedMembers.filter((m) => verifier(m));
    const builders = enrichedMembers.filter((m) => !verifier(m));
    if (verifiers.length > 0 && builders.length > 0) {
      const buildDone = builders.filter((m) => m.status === "completed").length;
      const buildActive = builders.some((m) => isWorkingStatus(m.status));
      threads.push({
        id: "execution",
        title: fallbackLabels?.executionTitle ?? "",
        goal: fallbackLabels?.executionGoal ?? "",
        members: builders,
        doneCount: buildDone,
        totalCount: builders.length,
        status:
          buildDone === builders.length
            ? "done"
            : buildActive || buildDone > 0
              ? "moving"
              : "not_started",
        nowActivity: builders.find((m) => isWorkingStatus(m.status))?.activity ?? builders[0]?.task,
      });

      const verifyDone = verifiers.filter((m) => m.status === "completed").length;
      const verifyActive = verifiers.some((m) => isWorkingStatus(m.status));
      threads.push({
        id: "verification",
        title: fallbackLabels?.verificationTitle ?? "",
        goal: fallbackLabels?.verificationGoal ?? "",
        members: verifiers,
        doneCount: verifyDone,
        totalCount: verifiers.length,
        status:
          verifyDone === verifiers.length
            ? "done"
            : verifyActive || verifyDone > 0
              ? "moving"
              : "not_started",
        nowActivity:
          verifiers.find((m) => isWorkingStatus(m.status))?.activity ?? verifiers[0]?.task,
      });
    } else {
      const activeRows = enrichedMembers.filter((m) => !isSettledStatus(m.status));
      const finishedRows = done;
      if (activeRows.length > 0 || finishedRows.length === 0) {
        threads.push({
          id: "active",
          title: fallbackLabels?.activeTitle ?? "",
          goal: fallbackLabels?.executionGoal ?? "",
          members: activeRows,
          doneCount: 0,
          totalCount: activeRows.length,
          status: activeRows.some((m) => isWorkingStatus(m.status)) ? "moving" : "not_started",
          nowActivity:
            activeRows.find((m) => isWorkingStatus(m.status))?.activity ?? activeRows[0]?.task,
        });
      }
      if (finishedRows.length > 0) {
        threads.push({
          id: "finished",
          title: fallbackLabels?.doneTitle ?? "",
          goal: "",
          members: finishedRows,
          doneCount: finishedRows.filter((m) => m.status === "completed").length,
          totalCount: finishedRows.length,
          status: "done",
        });
      }
    }
  }

  const coordinatorLastPost =
    frame.board.findLast((p) => p.from === null) ?? frame.board.at(-1) ?? null;

  const firstAt = frame.timeline[0]?.at ?? 0;
  const lastAt = frame.timeline[Math.max(0, frame.position - 1)]?.at ?? firstAt;
  const durationMs = Math.max(0, lastAt - firstAt);

  const isStarting =
    frame.timeline.length === 0 ||
    (frame.board.length === 0 &&
      running.length === 0 &&
      done.length === 0 &&
      !plan?.goalTitle &&
      !plan?.threads.length);

  return {
    isStarting,
    title: plan?.title,
    goalTitle: plan?.goalTitle ?? plan?.title,
    goalLine: plan?.goalLine,
    running,
    standingBy,
    done,
    doneCount,
    totalCount,
    openThreadsCount: threads.filter((t) => t.status !== "done").length,
    threads,
    coordinatorLastPost,
    durationMs,
  };
}
