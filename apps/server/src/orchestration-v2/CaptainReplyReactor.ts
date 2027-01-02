import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { backgroundWorkNeedsUserAction } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import {
  captainMovedMessage,
  captainUnansweredMessage,
  hasUnansweredUserMessage,
  readUntoldMoves,
  untellMoves,
} from "./captain.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/** Threads moved together arrive as separate moves, and one wake covers them. */
const MOVE_SETTLE = "1 second";

const isUntoldMove = (
  event: OrchestrationV2DomainEvent,
): event is Extract<OrchestrationV2DomainEvent, { readonly type: "turn-item.updated" }> =>
  event.type === "turn-item.updated" &&
  event.payload.type === "system_notice" &&
  event.payload.status === "completed" &&
  event.payload.captainThread?.told === false &&
  // Set on news an unread steer carried. That waits for the next message, as after Stop.
  event.payload.captainThread.toldBy === undefined &&
  event.payload.captainThread.said === undefined;

const isUnread = ({ status }: OrchestrationV2TurnItem) =>
  status === "cancelled" || status === "interrupted";

/** The item of a steer that may have told a captain of its threads and gone unread. */
const toldByItemId = (event: OrchestrationV2DomainEvent) => {
  if (event.type !== "turn-item.updated") return undefined;
  const item = event.payload;
  if (item.type === "user_message" || item.type === "notification") {
    return isUnread(item) ? item.id : undefined;
  }
  return item.type === "system_notice" && item.captainThread?.told === true
    ? item.captainThread.toldBy
    : undefined;
};

/** Cards that wait for the user. A captain's chat also shows the ones of the threads it runs. */
const ASKS_USER: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "approval_request",
  "feedback_request",
  "handoff_request",
  "link_request",
  "secret_request",
  "user_input_request",
]);

const asksUser = (item: OrchestrationV2TurnItem) =>
  item.status === "waiting" && ASKS_USER.has(item.type);

/** A wait only the user can end, such as a sign-in. The captain's chat shows a card for it. */
const awaitsUserAction = (event: OrchestrationV2DomainEvent) =>
  event.type === "provider-thread.updated" &&
  backgroundWorkNeedsUserAction(event.payload.pendingBackgroundTasks ?? []);

const isNews = (event: OrchestrationV2DomainEvent) =>
  awaitsUserAction(event) ||
  (event.type === "turn-item.updated" &&
    (asksUser(event.payload) ||
      (event.payload.type === "dynamic_tool" &&
        event.payload.status === "completed" &&
        sentMessageFromToolItem(event.payload) !== undefined)));

/**
 * A captain's text is hidden, so a turn that ends without `message_user` leaves the user with
 * silence. This asks once for the missing answer. The reminder is not a user message, so a captain
 * that ignores it is not asked again, and clients then say that it did not reply.
 */
export class CaptainReplyReactor extends Context.Service<
  CaptainReplyReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    /** Wakes a captain that was given a thread, so the user hears what becomes of it. */
    readonly handleMove: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    /** Keeps what a steer told a captain as news when the agent never read that steer. */
    readonly handleUnread: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    /** Reopens a settled captain once it, or a thread it runs, has something for the user. */
    readonly handleNews: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/CaptainReplyReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;

  // Runs for every lifecycle event; most return before any read.
  const handle: CaptainReplyReactor["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      if (event.type !== "run.updated") return;
      const { status } = event.payload;
      // A run a restart cancels goes on in the next one, and so does what it said.
      if (status !== "completed" && status !== "failed" && status !== "interrupted") return;
      const { threadId } = event;
      const runId = event.payload.id;
      const thread = yield* projections.getThread(threadId);
      if (thread.captain == null || thread.archivedAt !== null || thread.deletedAt !== null) return;
      if (status !== "completed") {
        if (thread.captain.status === undefined) return;
        yield* engine.dispatch({
          type: "captain_status.record",
          commandId: CommandId.make(`server:captain-status-ended:${runId}`),
          threadId,
          runId,
          status: null,
        });
        return;
      }
      // What a run cut short was asked is still to be answered in the one that goes on for it.
      const runIds = [runId];
      let source = event.payload.restartContinuationOfRunId;
      while (source !== undefined && !runIds.includes(source)) {
        runIds.push(source);
        const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
          runIds: [source],
        });
        source = runs[0]?.restartContinuationOfRunId;
      }
      const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
        turnItemRunIds: runIds,
        turnItemTypes: ["user_message", "dynamic_tool"],
      });
      if (!hasUnansweredUserMessage(turnItems)) return;
      yield* engine.dispatch(
        captainUnansweredMessage({
          commandId: CommandId.make(`server:captain-unanswered:${runId}`),
          threadId,
          messageId: MessageId.make(`message:captain-unanswered:${runId}`),
        }),
      );
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("following up on a captain's run failed", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  // Also untraced: it mostly sleeps, and the message it sends has its own span.
  const handleMove: CaptainReplyReactor["Service"]["handleMove"] = Effect.fnUntraced(
    function* (event) {
      if (!isUntoldMove(event)) return;
      const { threadId } = event;
      yield* Effect.sleep(MOVE_SETTLE);
      const moves = (yield* readUntoldMoves(projections, threadId)).filter(
        ({ captainThread }) => captainThread.said === undefined,
      );
      // An undone or delivered move is gone from these, and the last of several speaks for them all.
      if (moves.at(-1)?.id !== event.payload.id) return;
      const captain = yield* projections.getThreadRecords(threadId, ["runs"], {
        runStatuses: ["preparing", "starting", "running", "waiting"],
        includeLatestExecutedRun: true,
      });
      if (captain.thread.captain == null || captain.thread.archivedAt !== null) return;
      if (captain.thread.deletedAt !== null) return;
      const active = captain.runs.some((run) => run.completedAt === null);
      // Stop pressed since the move holds; the captain's next message brings the news.
      const stopped = captain.runs.some(
        (run) =>
          run.status === "interrupted" &&
          run.completedAt !== null &&
          DateTime.isGreaterThanOrEqualTo(run.completedAt, event.occurredAt),
      );
      if (stopped && !active) return;
      // A thread that left matters now only to a captain that may be about to use it.
      if (!active && !moves.some(({ captainThread }) => captainThread.taken)) {
        return;
      }
      yield* engine.dispatch(
        captainMovedMessage({
          commandId: CommandId.make(`server:captain-moved:${event.payload.id}`),
          threadId,
          messageId: MessageId.make(`message:captain-moved:${event.payload.id}`),
        }),
      );
    },
    (effect, event) =>
      effect.pipe(
        // Its next message still brings the news.
        Effect.catchCause((cause) =>
          Effect.logWarning("waking a captain for a moved thread failed", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  // A steer can end unread before or after the write that says it told the captain, so both
  // events come here, and the later one finds the other stored.
  const handleUnread: CaptainReplyReactor["Service"]["handleUnread"] = Effect.fnUntraced(
    function* (event) {
      const itemId = toldByItemId(event);
      if (itemId === undefined) return;
      const { threadId } = event;
      if (event.type === "turn-item.updated" && event.payload.type === "system_notice") {
        const message = yield* projections.getTurnItem({ threadId, itemId });
        if (message === null || !isUnread(message)) return;
      }
      const events = yield* untellMoves(projections, threadId, itemId);
      if (events.length > 0) yield* eventSink.write({ events });
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("keeping a captain's unread news failed", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  // Untraced as well: it reads for few events, and the reopening has its own span.
  const handleNews: CaptainReplyReactor["Service"]["handleNews"] = Effect.fnUntraced(
    function* (event) {
      if (!isNews(event)) return;
      // Only the captain's own messages are for the user, but the cards of its threads are too.
      const asks = event.type !== "turn-item.updated" || asksUser(event.payload);
      let thread = yield* projections.getThread(event.threadId);
      const visited = new Set([thread.id]);
      while (
        asks &&
        thread.captain == null &&
        thread.lineage.relationshipToParent === "subagent" &&
        thread.lineage.parentThreadId !== null &&
        !visited.has(thread.lineage.parentThreadId)
      ) {
        thread = yield* projections.getThread(thread.lineage.parentThreadId);
        visited.add(thread.id);
      }
      if (thread.captain == null || thread.settledOverride !== "settled") return;
      if (thread.archivedAt !== null || thread.deletedAt !== null) return;
      // What the user had seen when they settled it does not bring it back.
      let at = event.occurredAt;
      if (event.type === "turn-item.updated") {
        at = event.payload.completedAt ?? event.payload.startedAt ?? at;
      } else {
        // Rosters are resent, so only the stored one knows when the wait began.
        const { providerThreads } = yield* projections.getThreadRecords(event.threadId, [
          "providerThreads",
        ]);
        const marks = providerThreads
          .flatMap((providerThread) => providerThread.pendingBackgroundTasks ?? [])
          .flatMap((task) =>
            task.needsUserAction === true && task.needsUserActionAt !== undefined
              ? [Date.parse(task.needsUserActionAt)]
              : [],
          );
        if (marks.length === 0) return;
        at = DateTime.makeUnsafe(Math.max(...marks));
      }
      if (thread.settledAt !== null && DateTime.isLessThan(at, thread.settledAt)) return;
      yield* engine.dispatch({
        type: "thread.unsettle",
        commandId: CommandId.make(`server:captain-news:${event.id}`),
        threadId: thread.id,
        reason: "user",
      });
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("reopening a settled captain failed", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  const start: CaptainReplyReactor["Service"]["start"] = Effect.fn("CaptainReplyReactor.start")(
    function* () {
      yield* forkParked(
        Stream.runForEach(engine.streamReactorEvents("lifecycle"), handle).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("captain reply event stream failed", { cause }),
          ),
        ),
      );
      yield* forkParked(
        Stream.runForEach(engine.streamReactorEvents("withTurnItems"), (event) =>
          isUntoldMove(event)
            ? Effect.forkScoped(handleMove(event))
            : toldByItemId(event) !== undefined
              ? // In turn, so the second of a pair sees what the first wrote.
                handleUnread(event)
              : isNews(event)
                ? Effect.forkScoped(handleNews(event))
                : Effect.void,
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("captain move event stream failed", { cause }),
          ),
        ),
      );
    },
  );

  return {
    start,
    handle,
    handleMove,
    handleUnread,
    handleNews,
  } satisfies CaptainReplyReactor["Service"];
});

export const layer = Layer.effect(CaptainReplyReactor, make);
