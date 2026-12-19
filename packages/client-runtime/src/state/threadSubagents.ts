import * as DateTime from "effect/DateTime";
import type { OrchestrationV2Subagent, OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import { copySorted } from "@t3tools/shared/Array";

import { isActiveSubagentStatus, isTerminalSubagentStatus } from "./subagentRuntime.ts";
import { selectLatestSubagentsByChildThread } from "./threadRelationships.ts";
import { resolveActiveThreadRun } from "./threadWorkflows.ts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

type Projection = OrchestrationV2ThreadProjection;
type Subagent = OrchestrationV2Subagent;
type RunId = Projection["runs"][number]["id"];

export interface ThreadTurnSubagents {
  readonly runId: RunId | null;
  readonly turnActive: boolean;
  /** No later turn has run since these agents' turn. */
  readonly latestTurn: boolean;
  readonly subagents: ReadonlyArray<Subagent>;
  readonly liveCount: number;
  readonly settledCount: number;
}

export interface SubagentPillSegment {
  readonly label: string;
  readonly accessibilityLabel: string;
}

function orderKey(subagent: Subagent): number {
  return DateTime.toEpochMillis(subagent.startedAt ?? subagent.updatedAt);
}

function deduplicateSubagentsByThread(subagents: ReadonlyArray<Subagent>): ReadonlyArray<Subagent> {
  const latestByChildThread = selectLatestSubagentsByChildThread(subagents);
  const latestByRemoteKey = new Map<string, Subagent>();
  const threadless: Subagent[] = [];
  for (const subagent of subagents) {
    if (subagent.childThreadId !== null) continue;
    if (subagent.remoteChild !== undefined) {
      const key = `${subagent.remoteChild.environmentId}:${subagent.remoteChild.threadId}`;
      const existing = latestByRemoteKey.get(key);
      if (existing === undefined || isPreferredRemoteSubagent(subagent, existing)) {
        latestByRemoteKey.set(key, subagent);
      }
      continue;
    }
    threadless.push(subagent);
  }
  return [...latestByChildThread.values(), ...latestByRemoteKey.values(), ...threadless];
}

export function deriveThreadTurnSubagents(
  projection: Pick<Projection, "runs" | "subagents">,
): ThreadTurnSubagents | null {
  const rolledBackRunIds = new Set(
    projection.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
  );
  const eligible = projection.subagents.filter(
    (subagent) => subagent.runId === null || !rolledBackRunIds.has(subagent.runId),
  );
  const [first] = eligible;
  if (first === undefined) return null;
  const activeRun = resolveActiveThreadRun(projection);
  const latestUpdated = eligible.reduce(
    (latest, subagent) =>
      DateTime.toEpochMillis(subagent.updatedAt) > DateTime.toEpochMillis(latest.updatedAt)
        ? subagent
        : latest,
    first,
  );
  // Ordinal, not array position: a reordered queue can leave the projection's runs out of order.
  // Queued and never-started runs have not replaced anything yet.
  const latestStartedRun = projection.runs.reduce<Projection["runs"][number] | null>(
    (latest, run) =>
      run.startedAt !== null &&
      !rolledBackRunIds.has(run.id) &&
      (latest === null || run.ordinal > latest.ordinal)
        ? run
        : latest,
    null,
  );
  const latestStartedRunHasAgents =
    latestStartedRun !== null &&
    eligible.some((subagent) => subagent.runId === latestStartedRun.id);
  const runId =
    activeRun?.id ?? (latestStartedRunHasAgents ? latestStartedRun.id : latestUpdated.runId);
  const subagents = copySorted(
    deduplicateSubagentsByThread(
      eligible.filter(
        (subagent) =>
          subagent.runId === runId ||
          isActiveSubagentStatus(subagent.status) ||
          subagent.workflow !== undefined,
      ),
    ),
    (left, right) => orderKey(left) - orderKey(right) || left.id.localeCompare(right.id),
  );
  if (subagents.length === 0) return null;

  let liveCount = 0;
  let settledCount = 0;
  for (const subagent of subagents) {
    if (isActiveSubagentStatus(subagent.status)) liveCount += 1;
    else if (isTerminalSubagentStatus(subagent.status)) settledCount += 1;
  }
  return {
    runId,
    turnActive: activeRun !== null,
    latestTurn: runId === null || latestStartedRun === null || runId === latestStartedRun.id,
    subagents,
    liveCount,
    settledCount,
  };
}

export function resolveSubagentPillSegment(
  turn: ThreadTurnSubagents | null,
  resolve: MFunctionType = mFallback,
): SubagentPillSegment | null {
  if (turn === null) return null;
  // Finished agents stay reachable until a later turn replaces them; workflows always stay reachable.
  if (
    !turn.turnActive &&
    !turn.latestTurn &&
    turn.liveCount === 0 &&
    !turn.subagents.some((subagent) => subagent.workflow !== undefined)
  ) {
    return null;
  }
  const total = turn.subagents.length;
  if (turn.liveCount > 0) {
    return {
      label: `${turn.liveCount}/${total}`,
      accessibilityLabel: resolve(
        msg(
          "{total, plural, one {{live} of {total} agent working} other {{live} of {total} agents working}}",
          {
            live: turn.liveCount,
            total,
          },
        ),
      ),
    };
  }
  return {
    label: resolve(msg("{count} done", { count: turn.settledCount })),
    accessibilityLabel: resolve(
      msg("{count, plural, one {{count} agent done} other {{count} agents done}}", {
        count: turn.settledCount,
      }),
    ),
  };
}

function remoteSubagentRank(status: Subagent["status"]): number {
  if (!isActiveSubagentStatus(status)) return 0;
  return status === "pending" ? 1 : 2;
}

/** Which of two tasks sent to the same linked-environment thread shows that thread's live state. */
export function isPreferredRemoteSubagent(candidate: Subagent, current: Subagent): boolean {
  const currentRank = remoteSubagentRank(current.status);
  const candidateRank = remoteSubagentRank(candidate.status);
  if (currentRank !== candidateRank) return candidateRank > currentRank;
  const candidateMs = orderKey(candidate);
  const currentMs = orderKey(current);
  if (candidateMs !== currentMs) return candidateMs > currentMs;
  const candidateUpdated = DateTime.toEpochMillis(candidate.updatedAt);
  const currentUpdated = DateTime.toEpochMillis(current.updatedAt);
  if (candidateUpdated !== currentUpdated) return candidateUpdated > currentUpdated;
  return candidate.id >= current.id;
}
