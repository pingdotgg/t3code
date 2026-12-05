import {
  CommandId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type ThreadId,
} from "@t3tools/contracts";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import { isForkAgentSentMessage } from "./ForkBotsShell.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/** The user started this run themselves: not a schedule, and not another thread's agent. */
export function isUserStartedRun(
  message: Pick<
    OrchestrationV2ConversationMessage,
    "createdBy" | "scheduledTaskId" | "senderThreadId" | "linkedSender"
  >,
) {
  return (
    message.createdBy === "user" &&
    message.scheduledTaskId === undefined &&
    !isForkAgentSentMessage(message)
  );
}

/**
 * Fork: records the reply to each run the user started on a bot thread, so the row can show
 * "Replied" until they visit, even after later runs another bot started there.
 */
export class ForkBotReplyReactor extends Context.Service<
  ForkBotReplyReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly drain: Effect.Effect<void>;
  }
>()("t3/orchestration-v2/ForkBotReplyReactor") {}

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;

  const record = Effect.fn("ForkBotReplyReactor.record")(
    function* (input: { readonly threadId: ThreadId; readonly run: OrchestrationV2Run }) {
      const { run } = input;
      if (run.completedAt === null) return;
      const { thread, messages } = yield* projections.getThreadRecords(
        input.threadId,
        ["messages"],
        {
          messageIds: [run.userMessageId],
        },
      );
      if (!thread.botId) return;
      const opening = messages.find((message) => message.id === run.userMessageId);
      if (opening === undefined || !isUserStartedRun(opening)) return;
      const [last] = yield* sql<{ readonly messageId: string }>`
        SELECT message_id AS "messageId"
        FROM orchestration_v2_projection_messages
        WHERE thread_id = ${input.threadId} AND run_id = ${run.id} AND role = 'assistant'
        ORDER BY created_at DESC
        LIMIT 1
      `;
      yield* orchestrator.dispatch({
        type: "thread.bot.reply",
        // Deterministic, so a replayed completion records the reply once.
        commandId: CommandId.make(`server:fork-bot-reply:${run.id}`),
        threadId: input.threadId,
        reply: {
          runId: run.id,
          messageId: last?.messageId ?? null,
          completedAt: DateTime.formatIso(run.completedAt),
        },
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("bots: could not record a reply", {
              threadId: input.threadId,
              runId: input.run.id,
              cause: Cause.pretty(cause),
            }),
        ),
      ),
  );

  const worker = yield* makeDrainableWorker(record);

  const start: ForkBotReplyReactor["Service"]["start"] = () =>
    forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        event.type === "run.updated" && event.payload.status === "completed"
          ? worker.enqueue({ threadId: event.threadId, run: event.payload })
          : Effect.void,
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("bots: reply event stream failed", { cause }),
        ),
      ),
    );

  return ForkBotReplyReactor.of({ start, drain: worker.drain });
});

export const layer = Layer.effect(ForkBotReplyReactor, make);
