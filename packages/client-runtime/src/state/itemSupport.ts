import type { TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { ThreadStructure } from "./models.ts";

// Support never needs streamed text, so the structure that holds through it is enough.
type Projection = ThreadStructure;
type ProviderTurn = Projection["providerTurns"][number];

export interface V2ItemSupport {
  readonly item: Projection["turnItems"][number] | null;
  readonly run: Projection["runs"][number] | null;
  readonly attempts: ReadonlyArray<Projection["attempts"][number]>;
  readonly node: Projection["nodes"][number] | null;
  readonly providerSession: Projection["providerSessions"][number] | null;
  readonly providerThread: Projection["providerThreads"][number] | null;
  readonly providerTurn: ProviderTurn | null;
  /** For a reply whose model was reported, the turn on the same provider that reported one before it. */
  readonly previousReportedTurn: ProviderTurn | null;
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
  previousReportedTurn: null,
  runtimeRequest: null,
  checkpoint: null,
  subagent: null,
  contextHandoff: null,
  contextTransfer: null,
});

/** Only a settled provider reply can show a model in the timeline. */
export function isSettledReplyTurn(turn: ProviderTurn): boolean {
  return (
    turn.status !== "pending" &&
    turn.status !== "running" &&
    turn.contextDeferred !== true &&
    turn.turnTokenUsage?.localCommand !== true
  );
}

const previousTurnIndexes = new WeakMap<
  Projection["providerTurns"],
  {
    readonly runs: Projection["runs"];
    readonly attempts: Projection["attempts"];
    readonly visibleTurnItems: Projection["visibleTurnItems"];
    readonly previous: ReadonlyMap<ProviderTurn, ProviderTurn>;
  }
>();

/** Every visible reply asks, so the history is walked once per change and shared between them. */
function previousReportedTurns({ runs, attempts, providerTurns, visibleTurnItems }: Projection) {
  const cached = previousTurnIndexes.get(providerTurns);
  if (
    cached?.runs === runs &&
    cached.attempts === attempts &&
    cached.visibleTurnItems === visibleTurnItems
  ) {
    return cached.previous;
  }
  // A tool-only attempt can report a model without leaving a reply in the timeline.
  const replies = new Set<ProviderTurn["id"]>();
  for (const { item } of visibleTurnItems) {
    if (item.type === "assistant_message" && !item.streaming && item.providerTurnId !== null) {
      replies.add(item.providerTurnId);
    }
  }
  const runById = new Map(runs.map((run) => [run.id, run]));
  const byAttempt = new Map(
    runs.flatMap((run) =>
      run.activeAttemptId === null
        ? []
        : [
            [
              run.activeAttemptId,
              { run, attemptOrdinal: Number.MAX_SAFE_INTEGER, provider: run.providerInstanceId },
            ] as const,
          ],
    ),
  );
  // A steer can replace the active attempt while leaving its earlier replies visible.
  for (const attempt of attempts) {
    const run = runById.get(attempt.runId);
    if (run !== undefined) {
      byAttempt.set(attempt.id, {
        run,
        attemptOrdinal: attempt.attemptOrdinal,
        provider: attempt.providerInstanceId,
      });
    }
  }
  const reported = providerTurns
    .flatMap((turn) => {
      if (
        turn.model === undefined ||
        turn.runAttemptId === null ||
        !replies.has(turn.id) ||
        !isSettledReplyTurn(turn)
      ) {
        return [];
      }
      const owner = byAttempt.get(turn.runAttemptId);
      return owner === undefined || owner.run.status === "rolled_back" ? [] : [{ turn, owner }];
    })
    .sort(
      (left, right) =>
        left.owner.run.ordinal - right.owner.run.ordinal ||
        left.owner.attemptOrdinal - right.owner.attemptOrdinal ||
        left.turn.ordinal - right.turn.ordinal,
    );
  const previous = new Map<ProviderTurn, ProviderTurn>();
  const latest = new Map<string, ProviderTurn>();
  for (const { turn, owner } of reported) {
    const earlier = latest.get(owner.provider);
    if (earlier !== undefined) previous.set(turn, earlier);
    latest.set(owner.provider, turn);
  }
  previousTurnIndexes.set(providerTurns, { runs, attempts, visibleTurnItems, previous });
  return previous;
}

export function resolveV2ItemSupport(projection: Projection, itemId: TurnItemId): V2ItemSupport {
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
    previousReportedTurn:
      item.type === "assistant_message" && providerTurn?.model !== undefined
        ? (previousReportedTurns(projection).get(providerTurn) ?? null)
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

export function v2ItemSupportEqual(left: V2ItemSupport, right: V2ItemSupport): boolean {
  return (
    left.item === right.item &&
    left.run === right.run &&
    sameEntities(left.attempts, right.attempts) &&
    left.node === right.node &&
    left.providerSession === right.providerSession &&
    left.providerThread === right.providerThread &&
    left.providerTurn === right.providerTurn &&
    left.previousReportedTurn === right.previousReportedTurn &&
    left.runtimeRequest === right.runtimeRequest &&
    left.checkpoint === right.checkpoint &&
    left.subagent === right.subagent &&
    left.contextHandoff === right.contextHandoff &&
    left.contextTransfer === right.contextTransfer
  );
}
