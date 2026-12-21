import type {
  BotSyncedCodingAgent,
  NodeId,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
  ScopedProjectRef,
  ScopedThreadRef,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import type { M } from "gt-i18n";

import { scopeProjectRef, scopeThreadRef } from "../environment/index.ts";
import type { PairedBotWorkSources } from "./bot.ts";
import {
  botTaskAgent,
  botThreadAgent,
  isBotLaunchedThread,
  isBotRemoteDelegatedThread,
  selectOfflineSyncedAgents,
  type BotAgentGroup,
  type BotQuestion,
  type BotQuestionGroups,
} from "./botWork.ts";
import { threadKey } from "./entities.ts";
import { resolveThreadWorkingStartedAt, type EnvironmentThreadShell } from "./models.ts";
import {
  deriveThreadSubagentsOverview,
  type ThreadSubagentOverviewRow,
} from "./threadSubagents.ts";
import { subagentRequest } from "./threads.ts";

export type BotWorkAgent =
  | {
      readonly kind: "thread";
      readonly key: string;
      readonly group: BotAgentGroup;
      readonly at: number;
      readonly settledAt: number | null;
      readonly settledAtIso: string | null;
      readonly projectRef: ScopedProjectRef;
      readonly shell: EnvironmentThreadShell;
    }
  | {
      readonly kind: "task";
      readonly key: string;
      readonly group: BotAgentGroup;
      readonly at: number;
      readonly settledAt: number | null;
      readonly settledAtIso: string | null;
      readonly projectRef: ScopedProjectRef | null;
      readonly workingStartedAt: string | null;
      readonly remoteTitle: string | null;
      readonly sourceBotRef: ScopedThreadRef;
      readonly row: ThreadSubagentOverviewRow;
    }
  | {
      readonly kind: "synced";
      readonly key: string;
      readonly group: BotAgentGroup;
      readonly at: number;
      readonly settledAt: number | null;
      readonly settledAtIso: string | null;
      readonly machineLabel: string | null;
      readonly capturedAt: string;
      readonly agent: BotSyncedCodingAgent;
    };

export interface BotWorkTaskLookup {
  readonly row: ThreadSubagentOverviewRow;
  readonly botRef: ScopedThreadRef;
}

export interface DerivedBotWorkAgents {
  readonly agents: ReadonlyArray<BotWorkAgent>;
  readonly threadsById: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly tasksById: ReadonlyMap<string, BotWorkTaskLookup>;
}

const parsedTimeOf = (value: string | null | undefined): number | null => {
  if (value == null) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
};

const timeOf = (value: string | null | undefined) => parsedTimeOf(value) ?? 0;

const isoOf = (value: DateTime.Utc | null) => (value === null ? null : DateTime.formatIso(value));

/**
 * Derives the unified Coding tab agent list (local tasks, peer delegations, bot-launched and
 * remote-delegated threads, and offline synced peer snapshots), newest first, along with id lookups.
 */
export function deriveBotWorkAgents(input: {
  readonly botRef: ScopedThreadRef;
  readonly shells: ReadonlyArray<EnvironmentThreadShell>;
  readonly projection: Pick<OrchestrationV2ThreadProjection, "runs" | "subagents"> | null;
  readonly subagentShells: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly reopenedRemoteTasks: ReadonlySet<NodeId>;
  readonly childShellsComplete?: boolean | undefined;
  readonly pairedWork: PairedBotWorkSources;
  readonly resolve?: M | undefined;
}): DerivedBotWorkAgents {
  const { botRef, shells, pairedWork } = input;
  const { peers, botGroupIds, peerDelegations, connectedEnvironmentIds, peerWorkSnapshots } =
    pairedWork;
  const pairedBotKeys = new Set(peers.map((peer) => threadKey(peer)));
  const snapshotSources = new Set(
    peerWorkSnapshots.map((snapshot) => snapshot.sourceEnvironmentId),
  );

  const threadsById = new Map<string, EnvironmentThreadShell>();
  const shellsByScopedKey = new Map<string, EnvironmentThreadShell>();
  for (const shell of shells) {
    if (!threadsById.has(shell.id)) threadsById.set(shell.id, shell);
    shellsByScopedKey.set(
      threadKey({ environmentId: shell.environmentId, threadId: shell.id }),
      shell,
    );
  }

  const agents: BotWorkAgent[] = [];
  const tasksById = new Map<string, BotWorkTaskLookup>();
  const coveredThreadKeys = new Set<string>();
  const liveThreadKeys = new Set<string>();
  const liveSubagentIds = new Set<string>();

  const addTaskRows = (
    sourceBotRef: ScopedThreadRef,
    rows: ReadonlyArray<ThreadSubagentOverviewRow>,
  ) => {
    for (const row of rows) {
      if (row.depth !== 0) continue;
      if (row.subagent !== null) {
        liveSubagentIds.add(row.subagent.id);
        if (!tasksById.has(row.subagent.id)) {
          tasksById.set(row.subagent.id, { row, botRef: sourceBotRef });
        }
      }
      if (row.childThreadId !== null) {
        if (!tasksById.has(row.childThreadId)) {
          tasksById.set(row.childThreadId, { row, botRef: sourceBotRef });
        }
        const localKey = threadKey({
          environmentId: sourceBotRef.environmentId,
          threadId: row.childThreadId,
        });
        coveredThreadKeys.add(localKey);
        liveThreadKeys.add(localKey);
      }
      const remote = row.subagent?.remoteChild;
      if (remote !== undefined) {
        const remoteKey = threadKey(remote);
        coveredThreadKeys.add(remoteKey);
        liveThreadKeys.add(remoteKey);
      }
      const remoteShell =
        remote === undefined ? undefined : shellsByScopedKey.get(threadKey(remote));
      const localChildShell =
        row.childThreadId === null
          ? undefined
          : shellsByScopedKey.get(
              threadKey({ environmentId: sourceBotRef.environmentId, threadId: row.childThreadId }),
            );
      const taskShell = row.childShell ?? remoteShell?.source ?? null;
      const asks = row.childShell !== null && subagentRequest(row.childShell) !== null;
      const taskAgent = botTaskAgent({
        active: row.active,
        asksUser: asks,
        settledOverride: taskShell?.settledOverride,
        settledAt: isoOf(taskShell?.settledAt ?? null),
      });
      const workingStartedAt = row.active
        ? (isoOf(row.startedAt) ??
          (remoteShell ? resolveThreadWorkingStartedAt(remoteShell) : null) ??
          isoOf(row.updatedAt))
        : null;
      const projectRef =
        remoteShell !== undefined
          ? scopeProjectRef(remoteShell.environmentId, remoteShell.projectId)
          : localChildShell !== undefined
            ? scopeProjectRef(localChildShell.environmentId, localChildShell.projectId)
            : row.childShell !== null
              ? scopeProjectRef(sourceBotRef.environmentId, row.childShell.projectId)
              : null;
      agents.push({
        kind: "task",
        key: `task:${sourceBotRef.environmentId}:${row.key}`,
        group: taskAgent.group,
        at: timeOf(
          taskAgent.group === "settled"
            ? (taskAgent.settledAt ?? isoOf(row.completedAt ?? row.updatedAt))
            : row.active
              ? workingStartedAt
              : isoOf(row.completedAt ?? row.updatedAt),
        ),
        settledAt: parsedTimeOf(taskAgent.settledAt),
        settledAtIso: taskAgent.settledAt,
        projectRef,
        workingStartedAt,
        remoteTitle: remoteShell?.title ?? null,
        sourceBotRef,
        row,
      });
    }
  };

  const currentOverview = deriveThreadSubagentsOverview({
    currentThreadId: botRef.threadId,
    projection: input.projection,
    shells: input.subagentShells,
    reopenedRemoteTaskIds: input.reopenedRemoteTasks,
    ...(input.childShellsComplete === undefined
      ? {}
      : { childShellsComplete: input.childShellsComplete }),
    ...(input.resolve === undefined ? {} : { resolve: input.resolve }),
  });
  addTaskRows(botRef, currentOverview.rows);

  for (const { peer, shells: peerShells } of peerDelegations) {
    if (peerShells.length === 0) continue;
    if (
      !connectedEnvironmentIds.has(peer.environmentId) &&
      snapshotSources.has(peer.environmentId)
    ) {
      continue;
    }
    const peerOverview = deriveThreadSubagentsOverview({
      currentThreadId: peer.threadId,
      projection: null,
      shells: peerShells,
      ...(input.resolve === undefined ? {} : { resolve: input.resolve }),
    });
    addTaskRows(scopeThreadRef(peer.environmentId, peer.threadId), peerOverview.rows);
  }

  for (const shell of shells) {
    const scopedKey = threadKey({ environmentId: shell.environmentId, threadId: shell.id });
    if (coveredThreadKeys.has(scopedKey)) continue;
    if (
      shell.connectionPhase !== "connected" &&
      !connectedEnvironmentIds.has(shell.environmentId) &&
      snapshotSources.has(shell.environmentId)
    ) {
      continue;
    }
    const isLaunched = isBotLaunchedThread(shell.source, botGroupIds);
    const isRemoteDelegated =
      !isLaunched && isBotRemoteDelegatedThread(shell.source, pairedBotKeys);
    if (!isLaunched && !isRemoteDelegated) continue;
    liveThreadKeys.add(scopedKey);
    const { group } = botThreadAgent(shell);
    const settledAtIso = group === "settled" ? shell.settledAt : null;
    agents.push({
      kind: "thread",
      key: `thread:${shell.environmentId}:${shell.id}`,
      group,
      at: timeOf(
        group === "running"
          ? (resolveThreadWorkingStartedAt(shell) ?? shell.updatedAt)
          : group === "settled"
            ? (shell.settledAt ?? shell.latestRun?.completedAt ?? shell.updatedAt)
            : (shell.latestRun?.completedAt ?? shell.updatedAt),
      ),
      settledAt: parsedTimeOf(settledAtIso),
      settledAtIso,
      projectRef: scopeProjectRef(shell.environmentId, shell.projectId),
      shell,
    });
  }

  const offlineSynced = selectOfflineSyncedAgents({
    snapshots: peerWorkSnapshots,
    connectedEnvironmentIds,
    liveThreadKeys,
    liveSubagentIds,
  });
  for (const entry of offlineSynced) {
    const { agent } = entry;
    const settledAtIso = agent.group === "settled" ? agent.settledAt : null;
    agents.push({
      kind: "synced",
      key: `synced:${entry.sourceEnvironmentId}:${agent.key}`,
      group: agent.group,
      at: timeOf(agent.group === "settled" ? (settledAtIso ?? agent.activityAt) : agent.activityAt),
      settledAt: parsedTimeOf(settledAtIso),
      settledAtIso,
      machineLabel: agent.machineLabel ?? entry.sourceMachineLabel,
      capturedAt: entry.capturedAt,
      agent,
    });
  }

  agents.sort((left, right) => right.at - left.at);
  return { agents, threadsById, tasksById };
}

function compareQuestionId(left: BotQuestion["id"], right: BotQuestion["id"]): number {
  const leftNumber = Number(left);
  const rightNumber = Number(right);
  if (Number.isFinite(leftNumber) && Number.isFinite(rightNumber) && leftNumber !== rightNumber) {
    return leftNumber - rightNumber;
  }
  const leftKey = String(left);
  const rightKey = String(right);
  return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
}

/**
 * Orders open and closed questions chronologically for inline timeline cards, breaking same-timestamp
 * ties by question id. Uses `.sort()` on a fresh array so Hermes stays compatible.
 */
export function orderBotQuestionsForTimeline(
  groups: BotQuestionGroups,
): ReadonlyArray<BotQuestion> {
  return [...groups.pending, ...groups.closed].sort((left, right) => {
    const leftTime = Date.parse(left.askedAt);
    const rightTime = Date.parse(right.askedAt);
    if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) {
      return leftTime - rightTime;
    }
    return compareQuestionId(left.id, right.id);
  });
}
