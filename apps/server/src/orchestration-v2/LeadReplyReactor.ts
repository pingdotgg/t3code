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
  leadMovedMessage,
  leadUnansweredMessage,
  hasUnansweredUserMessage,
  readUntoldMoves,
} from "./lead.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/** Threads moved together arrive as separate moves, and one wake covers them. */
const MOVE_SETTLE = "1 second";

/** A move its lead has not heard of, or one undone before it did. */
const isUntoldMove = (
  event: OrchestrationV2DomainEvent,
): event is Extract<OrchestrationV2DomainEvent, { readonly type: "turn-item.updated" }> =>
  event.type === "turn-item.updated" &&
  event.payload.type === "system_notice" &&
  (event.payload.status === "completed" || event.payload.status === "cancelled") &&
  event.payload.leadThread?.told === false &&
  event.payload.leadThread.said === undefined;

/**
 * A lead's text is hidden, so a turn that ends without `message_user` leaves the user with
 * silence. This asks once for the missing answer. The reminder is not a user message, so a lead
 * that ignores it is not asked again, and clients then say that it did not reply.
 */
export class LeadReplyReactor extends Context.Service<
  LeadReplyReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    /** Wakes a lead that was given a thread, so the user hears what becomes of it. */
    readonly handleMove: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/LeadReplyReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  // Runs for every lifecycle event; most return before any read.
  const handle: LeadReplyReactor["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      if (event.type !== "run.updated") return;
      const { status } = event.payload;
      // A run a restart cancels goes on in the next one, and so does what it said.
      if (status !== "completed" && status !== "failed" && status !== "interrupted") return;
      const { threadId } = event;
      const runId = event.payload.id;
      const thread = yield* projections.getThread(threadId);
      if (thread.lead == null || thread.archivedAt !== null || thread.deletedAt !== null) return;
      if (status !== "completed") {
        if (thread.lead.status === undefined) return;
        yield* engine.dispatch({
          type: "lead_status.record",
          commandId: CommandId.make(`server:lead-status-ended:${runId}`),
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
        leadUnansweredMessage({
          commandId: CommandId.make(`server:lead-unanswered:${runId}`),
          threadId,
          messageId: MessageId.make(`message:lead-unanswered:${runId}`),
        }),
      );
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("following up on a lead's run failed", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  // Also untraced: it mostly sleeps, and the message it sends has its own span.
  const handleMove: LeadReplyReactor["Service"]["handleMove"] = Effect.fnUntraced(
    function* (event) {
      if (!isUntoldMove(event)) return;
      const { threadId } = event;
      yield* Effect.sleep(MOVE_SETTLE);
      const moves = (yield* readUntoldMoves(projections, threadId)).filter(
        ({ leadThread }) => leadThread.said === undefined,
      );
      // An undone or delivered move is gone from these, and the last of several speaks for them all.
      // When that one is undone, the one before it speaks: its own wake had left it to the last.
      const last = moves.at(-1);
      if (last === undefined) return;
      if (event.payload.status !== "cancelled" && last.id !== event.payload.id) return;
      const lead = yield* projections.getThreadRecords(threadId, ["runs"], {
        runStatuses: ["preparing", "starting", "running", "waiting"],
        includeLatestExecutedRun: true,
      });
      if (lead.thread.lead == null || lead.thread.archivedAt !== null) return;
      if (lead.thread.deletedAt !== null) return;
      const active = lead.runs.some((run) => run.completedAt === null);
      // Stop pressed since the move holds; the lead's next message brings the news.
      const stopped = lead.runs.some(
        (run) =>
          run.status === "interrupted" &&
          run.completedAt !== null &&
          DateTime.isGreaterThanOrEqualTo(run.completedAt, last.startedAt ?? last.updatedAt),
      );
      if (stopped && !active) return;
      // A thread that left matters now only to a lead that may be about to use it.
      if (!active && !moves.some(({ leadThread }) => leadThread.taken)) {
        return;
      }
      yield* engine.dispatch(
        leadMovedMessage({
          commandId: CommandId.make(`server:lead-moved:${last.id}`),
          threadId,
          messageId: MessageId.make(`message:lead-moved:${last.id}`),
        }),
      );
    },
    (effect, event) =>
      effect.pipe(
        // Its next message still brings the news.
        Effect.catchCause((cause) =>
          Effect.logWarning("waking a lead for a moved thread failed", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  const start: LeadReplyReactor["Service"]["start"] = Effect.fn("LeadReplyReactor.start")(
    function* () {
      yield* forkParked(
        Stream.runForEach(engine.streamReactorEvents("lifecycle"), handle).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("lead reply event stream failed", { cause }),
          ),
        ),
      );
      yield* forkParked(
        Stream.runForEach(engine.streamReactorEvents("withTurnItems"), (event) =>
          isUntoldMove(event) ? Effect.forkScoped(handleMove(event)) : Effect.void,
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("lead move event stream failed", { cause }),
          ),
        ),
      );
    },
  );

  return { start, handle, handleMove } satisfies LeadReplyReactor["Service"];
});

export const layer = Layer.effect(LeadReplyReactor, make);
