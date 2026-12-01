import { CommandId, MessageId, ThreadId } from "@t3tools/contracts";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

/**
 * Fork: hands a bot thread's inbox to the run whose provider turn just started there, oldest
 * first, each as a steer from the thread that left it. A message no run can take stays for the
 * next one, and the ones behind it are still offered. A run can take a steer only once its
 * provider turn runs, so that is the trigger.
 */
export class ForkBotInboxReactor extends Context.Service<
  ForkBotInboxReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly drain: Effect.Effect<void>;
  }
>()("t3/orchestration-v2/ForkBotInboxReactor") {}

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagementService.ThreadManagementService;

  const deliver = Effect.fn("ForkBotInboxReactor.deliver")(
    function* (threadId: ThreadId) {
      const { thread } = yield* projections.getThreadRecords(threadId, []);
      if (!thread.botId || thread.archivedAt !== null) return;
      for (const message of thread.botInbox ?? []) {
        // Deterministic ids, so a replayed start cannot deliver a message twice.
        const steered = yield* threads
          .sendToThread({
            projectId: thread.projectId,
            commandId: CommandId.make(`server:fork-bot-inbox:${message.messageId}`),
            threadId,
            messageId: MessageId.make(message.messageId),
            ...(message.senderThreadId === undefined
              ? {}
              : { senderThreadId: ThreadId.make(message.senderThreadId) }),
            text: message.text,
            attachments: [],
            mode: "steer",
            createdBy: "agent",
            creationSource: "mcp",
          })
          .pipe(Effect.option);
        if (steered._tag === "None") continue;
        yield* orchestrator.dispatch({
          type: "thread.bot.inbox",
          commandId: CommandId.make(`server:fork-bot-inbox-delivered:${message.messageId}`),
          threadId,
          delivered: [message.messageId],
        });
      }
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("bot inbox delivery failed", {
              threadId,
              cause: Cause.pretty(cause),
            }),
        ),
      ),
  );

  const worker = yield* makeDrainableWorker(deliver);
  // A running turn updates often (token usage); look at its thread once.
  // ponytail: forgets the oldest turns past the cap, so a long-lived turn could look twice.
  const seenTurns = new Set<string>();
  const firstSeen = (turnId: string) => {
    if (seenTurns.has(turnId)) return false;
    seenTurns.add(turnId);
    if (seenTurns.size > 1_000) seenTurns.delete(seenTurns.values().next().value!);
    return true;
  };

  const start: ForkBotInboxReactor["Service"]["start"] = () =>
    forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        event.type === "provider-turn.updated" &&
        event.payload.status === "running" &&
        event.payload.runAttemptId !== null &&
        firstSeen(event.payload.id)
          ? worker.enqueue(event.threadId)
          : Effect.void,
      ).pipe(
        Effect.catchCause((cause) => Effect.logWarning("bot inbox event stream failed", { cause })),
      ),
    );

  return ForkBotInboxReactor.of({ start, drain: worker.drain });
});

export const layer = Layer.effect(ForkBotInboxReactor, make);
