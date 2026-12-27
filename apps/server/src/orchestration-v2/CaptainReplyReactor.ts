import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import { captainUnansweredMessage, hasUnansweredUserMessage } from "./captain.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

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

  const start: CaptainReplyReactor["Service"]["start"] = Effect.fn("CaptainReplyReactor.start")(
    function* () {
      yield* forkParked(
        Stream.runForEach(engine.streamReactorEvents("lifecycle"), handle).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("captain reply event stream failed", { cause }),
          ),
        ),
      );
    },
  );

  return { start, handle } satisfies CaptainReplyReactor["Service"];
});

export const layer = Layer.effect(CaptainReplyReactor, make);
