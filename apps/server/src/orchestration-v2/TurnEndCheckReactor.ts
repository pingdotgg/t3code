import {
  CommandId,
  isListedThreadLineage,
  MessageId,
  type OrchestrationV2DomainEvent,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as KeyedLock from "@t3tools/shared/KeyedLock";

import { forkParked } from "../serverActivation.ts";
import { announcedWork } from "./announcedWork.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const PUSH_MESSAGE_PREFIX = "message:turn-end-check:";

export class TurnEndCheckReactor extends Context.Service<
  TurnEndCheckReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/TurnEndCheckReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  // Provider-neutral: every provider's turn ends in run.updated, so one check covers them all.
  const handle: TurnEndCheckReactor["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      if (event.type !== "run.updated" || event.payload.status !== "completed") return;
      const run = event.payload;
      if (run.delegatedTaskId !== undefined || run.outputSchema !== undefined) return;
      // Asks once: the turn that answers a push is let end.
      if (run.userMessageId?.startsWith(PUSH_MESSAGE_PREFIX)) return;
      const records = yield* projections.getThreadRecords(event.threadId, ["messages", "runs"], {
        messageRoles: ["assistant"],
        messageRunIds: [run.id],
      });
      const thread = records.thread;
      if (thread.archivedAt !== null || thread.deletedAt !== null) return;
      if (!isListedThreadLineage(thread.lineage) || thread.lineage.parentThreadId !== null) return;
      // A message already waiting starts the next turn anyway.
      if (records.runs.some((candidate) => candidate.status === "queued")) return;
      const final = records.messages.filter((message) => !message.streaming).at(-1);
      if (final === undefined) return;
      const sentence = announcedWork(final.text);
      if (sentence === null) return;
      const key = `${event.threadId}:${run.id}`;
      yield* engine.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:turn-end-check:${key}`),
        threadId: event.threadId,
        messageId: MessageId.make(`${PUSH_MESSAGE_PREFIX}${key}`),
        text: `[T3 Code turn check, not the user] Your last message announces work and ends the turn: "${sentence.slice(0, 200)}". Start that work now. If it truly needs the user's decision first (a product or UX choice, something outward-facing or irreversible), end with that one question in full instead of announcing.`,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("turn end check failed", { threadId: event.threadId, cause }),
        ),
      ),
  );

  const start: TurnEndCheckReactor["Service"]["start"] = Effect.fn("TurnEndCheckReactor.start")(
    function* () {
      const threadReactions = yield* KeyedLock.makeRunner<ThreadId>();
      yield* forkParked(
        Stream.runForEach(engine.streamDomainEvents, (event) =>
          event.type === "run.updated" && event.payload.status === "completed"
            ? threadReactions.run(event.threadId, handle(event))
            : Effect.void,
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("turn end check event stream failed", { cause }),
          ),
        ),
      );
    },
  );

  return { start, handle } satisfies TurnEndCheckReactor["Service"];
});

export const layer = Layer.effect(TurnEndCheckReactor, make);
