import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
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
} from "./captain.ts";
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
  event.payload.captainThread.said === undefined;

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
  }
>()("t3/orchestration-v2/CaptainReplyReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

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
      // A later one has its own timer. An earlier one left the wake to this move, undone since.
      const last = moves.at(-1);
      if (last === undefined) return;
      if (DateTime.isGreaterThan(last.updatedAt, event.payload.updatedAt)) return;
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
          DateTime.isGreaterThanOrEqualTo(run.completedAt, last.updatedAt),
      );
      if (stopped && !active) return;
      // A thread that left matters now only to a captain that may be about to use it.
      if (!active && !moves.some(({ captainThread }) => captainThread.taken)) {
        return;
      }
      yield* engine.dispatch(
        captainMovedMessage({
          commandId: CommandId.make(`server:captain-moved:${last.id}`),
          threadId,
          messageId: MessageId.make(`message:captain-moved:${last.id}`),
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
          isUntoldMove(event) ? Effect.forkScoped(handleMove(event)) : Effect.void,
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("captain move event stream failed", { cause }),
          ),
        ),
      );
    },
  );

  return { start, handle, handleMove } satisfies CaptainReplyReactor["Service"];
});

export const layer = Layer.effect(CaptainReplyReactor, make);
