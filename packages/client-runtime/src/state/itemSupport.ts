import type { TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { ThreadHistoryMeta } from "./threadHistoryMerge.ts";
import type { ThreadStructure } from "./models.ts";

// Support never needs streamed text, so the structure that holds through it is enough.
type Projection = ThreadStructure;
type ProviderTurn = Projection["providerTurns"][number];

type Report = NonNullable<Projection["visibleTurnItems"][number]["replyReport"]>;
type Reply = { report: Report; previous: Report | null; incomplete: boolean };

export interface V2ItemSupport {
  readonly item: Projection["turnItems"][number] | null;
  readonly run: Projection["runs"][number] | null;
  readonly attempts: ReadonlyArray<Projection["attempts"][number]>;
  readonly node: Projection["nodes"][number] | null;
  readonly providerSession: Projection["providerSessions"][number] | null;
  readonly providerThread: Projection["providerThreads"][number] | null;
  readonly providerTurn: ProviderTurn | null;
  readonly reply: Reply | null;
  readonly runtimeRequest: Projection["runtimeRequests"][number] | null;
  readonly checkpoint: Projection["checkpoints"][number] | null;
  readonly subagent: Projection["subagents"][number] | null;
  readonly contextHandoff: Projection["contextHandoffs"][number] | null;
  readonly contextTransfer: Projection["contextTransfers"][number] | null;
}

export const EMPTY_V2_ITEM_SUPPORT: V2ItemSupport = Object.freeze({
  item: null,
  run: null,
  attempts: Object.freeze([]),
  node: null,
  providerSession: null,
  providerThread: null,
  providerTurn: null,
  reply: null,
  runtimeRequest: null,
  checkpoint: null,
  subagent: null,
  contextHandoff: null,
  contextTransfer: null,
});

/** Only a settled provider reply can show a model in the timeline. */
function isSettledReplyTurn(turn: ProviderTurn): boolean {
  return (
    turn.status !== "pending" &&
    turn.status !== "running" &&
    turn.contextDeferred !== true &&
    turn.turnTokenUsage?.localCommand !== true
  );
}

const replyIndexes = new WeakMap<
  Projection["visibleTurnItems"],
  {
    readonly runs: Projection["runs"];
    readonly attempts: Projection["attempts"];
    readonly turns: Projection["providerTurns"];
    readonly gaps: ThreadHistoryMeta["gaps"];
    readonly partial: boolean;
    readonly replies: Map<TurnItemId, Reply>;
  }
>();

/** The visible sequence spans forks and pages. An unloaded gap breaks the comparison chain. */
function replyIndex(
  { runs, attempts, providerTurns, visibleTurnItems }: Projection,
  history?: ThreadHistoryMeta,
) {
  const cached = replyIndexes.get(visibleTurnItems);
  const gaps = history?.gaps;
  const partial = history?.hasMoreHistory === true;
  if (
    cached?.runs === runs &&
    cached.attempts === attempts &&
    cached.turns === providerTurns &&
    cached.gaps === gaps &&
    cached.partial === partial
  )
    return cached.replies;
  const seams = new Set(gaps?.map((gap) => gap.seamItemId));
  const byRun = new Map(runs.map((run) => [run.id, run]));
  const byAttempt = new Map(attempts.map((attempt) => [attempt.id, attempt]));
  const byTurn = new Map(providerTurns.map((turn) => [turn.id, turn]));
  const replies = new Map<TurnItemId, Reply>();
  const latest = new Map<string, Report>();
  const byReplyTurn = new Map<ProviderTurn["id"], Reply>();
  let incomplete = partial;
  for (const { item, replyReport, sourceItemId } of visibleTurnItems) {
    if (seams.has(sourceItemId)) {
      latest.clear();
      byReplyTurn.clear();
      incomplete = true;
    }
    if (item.type !== "assistant_message" || item.streaming || item.providerTurnId === null)
      continue;
    // Several assistant messages can belong to the same provider turn.
    const known = byReplyTurn.get(item.providerTurnId);
    if (known) {
      replies.set(sourceItemId, known);
      continue;
    }
    const run = item.runId && byRun.get(item.runId);
    const turn = byTurn.get(item.providerTurnId);
    let report = replyReport;
    if (turn && run) {
      if (!isSettledReplyTurn(turn) || run.status === "rolled_back") continue;
      const attempt = turn.runAttemptId && byAttempt.get(turn.runAttemptId);
      const selection =
        turn.runAttemptId === null || turn.runAttemptId === run.activeAttemptId
          ? run.modelSelection
          : attempt?.supersededModelSelection;
      report = {
        instanceId: attempt?.providerInstanceId ?? run.providerInstanceId,
        ...(selection && { selection }),
        ...(turn.model && { model: turn.model }),
        ...(turn.effort && { effort: turn.effort }),
      };
    }
    if (!report) continue;
    const previous = latest.get(report.instanceId) ?? null;
    const reply = { report, previous, incomplete: incomplete && !previous };
    byReplyTurn.set(item.providerTurnId, reply);
    replies.set(sourceItemId, reply);
    if (report.model) latest.set(report.instanceId, report);
  }
  replyIndexes.set(visibleTurnItems, {
    runs,
    attempts,
    turns: providerTurns,
    gaps,
    partial,
    replies,
  });
  return replies;
}

export function resolveV2ItemSupport(
  projection: Projection,
  itemId: TurnItemId,
  history?: ThreadHistoryMeta,
): V2ItemSupport {
  const item =
    projection.turnItems.find((candidate) => candidate.id === itemId) ??
    projection.visibleTurnItems.find((candidate) => candidate.sourceItemId === itemId)?.item ??
    null;
  if (item === null) return EMPTY_V2_ITEM_SUPPORT;

  const run =
    item.runId === null
      ? null
      : (projection.runs.find((candidate) => candidate.id === item.runId) ?? null);
  const attempts =
    item.runId === null
      ? EMPTY_V2_ITEM_SUPPORT.attempts
      : projection.attempts.filter((candidate) => candidate.runId === item.runId);
  const node =
    item.nodeId === null
      ? null
      : (projection.nodes.find((candidate) => candidate.id === item.nodeId) ?? null);
  const providerThread =
    item.providerThreadId === null || item.providerThreadId === undefined
      ? null
      : (projection.providerThreads.find((candidate) => candidate.id === item.providerThreadId) ??
        null);
  const providerSession =
    providerThread?.providerSessionId == null
      ? null
      : (projection.providerSessions.find(
          (candidate) => candidate.id === providerThread.providerSessionId,
        ) ?? null);
  const providerTurn =
    item.providerTurnId === null
      ? null
      : (projection.providerTurns.find((candidate) => candidate.id === item.providerTurnId) ??
        null);
  const requestId =
    item.type === "approval_request" || item.type === "user_input_request"
      ? item.requestId
      : node?.runtimeRequestId;
  const runtimeRequest =
    requestId == null
      ? null
      : (projection.runtimeRequests.find((candidate) => candidate.id === requestId) ?? null);
  const checkpoint =
    item.type === "checkpoint"
      ? (projection.checkpoints.find((candidate) => candidate.id === item.checkpointId) ?? null)
      : null;
  const subagent =
    item.type === "subagent"
      ? (projection.subagents.find((candidate) => candidate.id === item.subagentId) ?? null)
      : null;
  const contextHandoff =
    item.type === "handoff"
      ? (projection.contextHandoffs.find((candidate) => candidate.id === item.contextHandoffId) ??
        null)
      : null;
  const contextTransfer =
    contextHandoff?.transferId == null
      ? null
      : (projection.contextTransfers.find(
          (candidate) => candidate.id === contextHandoff.transferId,
        ) ?? null);

  return {
    item,
    run,
    attempts,
    node,
    providerSession,
    providerThread,
    providerTurn,
    reply:
      item.type === "assistant_message"
        ? (replyIndex(projection, history).get(itemId) ?? null)
        : null,
    runtimeRequest,
    checkpoint,
    subagent,
    contextHandoff,
    contextTransfer,
  };
}

function sameEntities<A>(left: ReadonlyArray<A>, right: ReadonlyArray<A>): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function sameReport(a: Report | undefined, b: Report | undefined) {
  return (
    a === b ||
    (a?.instanceId === b?.instanceId &&
      a?.model === b?.model &&
      a?.effort === b?.effort &&
      a?.selection === b?.selection)
  );
}

export function v2ItemSupportEqual(left: V2ItemSupport, right: V2ItemSupport): boolean {
  return (
    left.item === right.item &&
    left.run === right.run &&
    sameEntities(left.attempts, right.attempts) &&
    left.node === right.node &&
    left.providerSession === right.providerSession &&
    left.providerThread === right.providerThread &&
    left.providerTurn === right.providerTurn &&
    left.reply?.incomplete === right.reply?.incomplete &&
    sameReport(left.reply?.report, right.reply?.report) &&
    sameReport(left.reply?.previous ?? undefined, right.reply?.previous ?? undefined) &&
    left.runtimeRequest === right.runtimeRequest &&
    left.checkpoint === right.checkpoint &&
    left.subagent === right.subagent &&
    left.contextHandoff === right.contextHandoff &&
    left.contextTransfer === right.contextTransfer
  );
}
