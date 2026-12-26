import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Result from "effect/Result";

import { withoutGuestAttribution } from "./guestShareDecider.ts";

type QueueEvent = Omit<OrchestrationV2DomainEvent, "id">;

const runUpdated = (
  run: OrchestrationV2Run,
  payload: OrchestrationV2Run,
  now: DateTime.Utc,
): QueueEvent => ({
  type: "run.updated",
  threadId: run.threadId,
  runId: run.id,
  ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
  providerInstanceId: payload.providerInstanceId,
  occurredAt: now,
  payload,
});

// Stored queue positions only order runs within one of these lanes; nothing keeps them comparable
// across lanes, so each lane is ordered by itself.
const LANES = ["completion", "notification", "message"] as const;

function queueLane(
  message: Pick<OrchestrationV2ConversationMessage, "delegatedCompletion" | "notification">,
): (typeof LANES)[number] {
  if (message.delegatedCompletion !== undefined) return "completion";
  return message.notification === undefined ? "message" : "notification";
}

/** A delegated completion or wake notification: delivered in request order, never moved by hand. */
export function isAutomaticCompletionRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  run: OrchestrationV2Run,
): boolean {
  return projection.messages.some(
    (message) => message.id === run.userMessageId && queueLane(message) !== "message",
  );
}

export function queuedRunsInDeliveryOrder(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
): ReadonlyArray<OrchestrationV2Run> {
  const queued = projection.runs.filter((run) => run.status === "queued");
  if (queued.length < 2) return queued;

  const queuedIds = new Set(queued.map((run) => run.userMessageId));
  const laneByMessageId = new Map<MessageId, (typeof LANES)[number]>();
  for (const message of projection.messages) {
    if (queuedIds.has(message.id)) laneByMessageId.set(message.id, queueLane(message));
  }
  queued.sort(
    (left, right) =>
      (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal) ||
      left.ordinal - right.ordinal,
  );
  const laneOf = (run: OrchestrationV2Run) => laneByMessageId.get(run.userMessageId) ?? "message";
  if (queued.every((run) => laneOf(run) === "message")) return queued;
  const lanes = LANES.map((lane) => ({
    runs: queued.filter((run) => laneOf(run) === lane),
    index: 0,
  }));
  // Each lane keeps its queue order and the lanes interleave by request time, so no kind can
  // hold another back while more of it keeps arriving.
  const ordered: Array<OrchestrationV2Run> = [];
  for (;;) {
    let next:
      | { readonly lane: (typeof lanes)[number]; readonly run: OrchestrationV2Run }
      | undefined;
    for (const lane of lanes) {
      const run = lane.runs[lane.index];
      if (
        run !== undefined &&
        (next === undefined ||
          DateTime.toEpochMillis(run.requestedAt) < DateTime.toEpochMillis(next.run.requestedAt))
      ) {
        next = { lane, run };
      }
    }
    if (next === undefined) return ordered;
    ordered.push(next.run);
    next.lane.index += 1;
  }
}

export function queuedRunCancellationEvents(
  projection: Pick<OrchestrationV2ThreadProjection, "nodes" | "attempts">,
  run: OrchestrationV2Run,
  now: DateTime.Utc,
): ReadonlyArray<QueueEvent> {
  const rootNode = projection.nodes.find((node) => node.id === run.rootNodeId);
  const attempt = projection.attempts.find((candidate) => candidate.id === run.activeAttemptId);
  const events: Array<QueueEvent> = [
    {
      type: "run.updated",
      threadId: run.threadId,
      runId: run.id,
      ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...run, status: "cancelled", queuePosition: null, completedAt: now },
    },
  ];
  if (attempt !== undefined && rootNode !== undefined) {
    events.push({
      type: "run-attempt.updated",
      threadId: run.threadId,
      runId: run.id,
      nodeId: rootNode.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...attempt, status: "cancelled", completedAt: now },
    });
  }
  if (rootNode !== undefined) {
    events.push({
      type: "node.updated",
      threadId: run.threadId,
      runId: run.id,
      nodeId: rootNode.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...rootNode, status: "cancelled", completedAt: now },
    });
  }
  return events;
}

/**
 * apps/server dispatchQueuedRunReorder: the queue renumbered around `runId` moved before
 * `beforeRunId` (last when null), or why it cannot move. Automatic deliveries keep their place
 * ahead of the user's messages.
 */
export function queuedRunReorderEvents(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  input: { readonly runId: string; readonly beforeRunId: string | null },
  now: DateTime.Utc,
): Result.Result<ReadonlyArray<QueueEvent>, string> {
  const queuedRuns = queuedRunsInDeliveryOrder(projection);
  const moving = queuedRuns.find((run) => run.id === input.runId);
  if (moving === undefined) return Result.fail(`Run ${input.runId} is not queued.`);
  if (isAutomaticCompletionRun(projection, moving)) {
    return Result.fail("Automatic completion deliveries cannot be reordered.");
  }
  const automaticRuns = queuedRuns.filter((run) => isAutomaticCompletionRun(projection, run));
  if (input.beforeRunId !== null && automaticRuns.some((run) => run.id === input.beforeRunId)) {
    return Result.fail(
      "Queued messages cannot be reordered ahead of automatic completion delivery.",
    );
  }
  const withoutMoving = queuedRuns.filter(
    (run) => !isAutomaticCompletionRun(projection, run) && run.id !== input.runId,
  );
  const beforeIndex =
    input.beforeRunId === null
      ? withoutMoving.length
      : withoutMoving.findIndex((run) => run.id === input.beforeRunId);
  if (beforeIndex === -1) return Result.fail(`Queue target ${input.beforeRunId} is not queued.`);
  const reordered = [
    ...automaticRuns,
    ...withoutMoving.slice(0, beforeIndex),
    moving,
    ...withoutMoving.slice(beforeIndex),
  ];
  return Result.succeed(
    reordered.flatMap((run, index) =>
      run.queuePosition === index + 1
        ? []
        : [runUpdated(run, { ...run, queuePosition: index + 1 }, now)],
    ),
  );
}

/**
 * apps/server dispatchQueuedRunEdit: the run when the edit changed it, then the queued message and
 * its prompt, if it has one, with the edited text, attachments and context.
 */
export function queuedRunEditEvents(input: {
  readonly queuedRun: OrchestrationV2Run;
  /** The run as the edit leaves it; the same object when the edit left it alone. */
  readonly updatedRun: OrchestrationV2Run;
  readonly queuedMessage: OrchestrationV2ConversationMessage;
  readonly queuedTurnItem: OrchestrationV2TurnItem | undefined;
  readonly edit: {
    readonly text: string;
    readonly attachments?: OrchestrationV2ConversationMessage["attachments"] | undefined;
    readonly context?: OrchestrationV2ConversationMessage["context"] | undefined;
    /** The edit picked a model, so the message stops following the thread's. */
    readonly pinsModel: boolean;
  };
  readonly now: DateTime.Utc;
}): ReadonlyArray<QueueEvent> {
  const { queuedRun, updatedRun, queuedMessage, queuedTurnItem, edit, now } = input;
  const edited = {
    text: edit.text,
    ...(edit.attachments === undefined ? {} : { attachments: edit.attachments }),
    ...(edit.context ? { context: edit.context } : {}),
    updatedAt: now,
  };
  const base = {
    threadId: queuedRun.threadId,
    runId: queuedRun.id,
    ...(queuedRun.rootNodeId === null ? {} : { nodeId: queuedRun.rootNodeId }),
    providerInstanceId: queuedRun.providerInstanceId,
    occurredAt: now,
  };
  const { followsThreadSelection: _followsThreadSelection, ...pinnedMessage } = queuedMessage;
  const events: Array<QueueEvent> = [];
  if (updatedRun !== queuedRun) events.push(runUpdated(queuedRun, updatedRun, now));
  events.push({
    ...base,
    type: "message.updated",
    payload: withoutGuestAttribution({
      ...(edit.pinsModel ? pinnedMessage : queuedMessage),
      ...edited,
    }),
  });
  if (queuedTurnItem?.type === "user_message") {
    events.push({
      ...base,
      type: "turn-item.updated",
      payload: withoutGuestAttribution({ ...queuedTurnItem, ...edited }),
    });
  }
  return events;
}

/**
 * apps/server queued-run.start / queue.resume: every queued run is released, and a run picked to
 * send now goes first, ahead of the other user messages. With nothing queued, the thread's record
 * is touched so clients still see the resume land.
 */
export function queueReleaseEvents(input: {
  readonly threadId: ThreadId;
  readonly projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages">;
  readonly selectedRun: OrchestrationV2Run | undefined;
  readonly now: DateTime.Utc;
}): ReadonlyArray<QueueEvent> {
  const { projection, selectedRun, now } = input;
  const queued = projection.runs.filter((run) => run.status === "queued");
  if (queued.length === 0) {
    return [
      {
        type: "thread.metadata-updated",
        threadId: input.threadId,
        occurredAt: now,
        payload: projection.thread,
      },
    ];
  }
  // A turn-end capture can defer the start; the selected message stays next in line.
  const messageOrder =
    selectedRun === undefined
      ? []
      : [
          selectedRun,
          ...queuedRunsInDeliveryOrder(projection).filter(
            (run) => run.id !== selectedRun.id && !isAutomaticCompletionRun(projection, run),
          ),
        ];
  return queued.map((run) => {
    const position = messageOrder.indexOf(run);
    return {
      type: "run.updated",
      threadId: input.threadId,
      runId: run.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: {
        ...run,
        queueHeld: false,
        ...(position === -1 ? {} : { queuePosition: position + 1 }),
      },
    };
  });
}

/** apps/server: a new run's ordinal. Ordinals can skip values, as a queued run moves past newer ones. */
export const nextRunOrdinal = (runs: ReadonlyArray<Pick<OrchestrationV2Run, "ordinal">>): number =>
  runs.reduce((max, run) => Math.max(max, run.ordinal), 0) + 1;

/** apps/server: the queue slot a message joins, after every queued run's slot (or ordinal). */
export const nextQueuePosition = (
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "status" | "ordinal" | "queuePosition">>,
): number =>
  Math.max(
    0,
    ...runs
      .filter((candidate) => candidate.status === "queued")
      .map((candidate) => candidate.queuePosition ?? candidate.ordinal),
  ) + 1;
