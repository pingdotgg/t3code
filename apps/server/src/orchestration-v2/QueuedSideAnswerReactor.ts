import type { OrchestrationV2DomainEvent } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";

/**
 * A message a person queues behind a running turn waits for that whole turn. Providers that can
 * reply beside a running turn answer it at once; the queued turn still runs as before.
 */
export class QueuedSideAnswerReactor extends Context.Service<
  QueuedSideAnswerReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (
      event: OrchestrationV2DomainEvent,
    ) => Effect.Effect<
      void,
      ProjectionStore.ProjectionStoreV2Error | ProviderSessionManager.ProviderSessionManagerV2Error
    >;
  }
>()("t3/orchestration-v2/QueuedSideAnswerReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;

  const handle: QueuedSideAnswerReactor["Service"]["handle"] = Effect.fnUntraced(function* (event) {
    if (event.type !== "run.created" || event.payload.status !== "queued") return;
    const queued = event.payload;
    const message = (yield* projections.getMessagesById(queued.threadId, [
      queued.userMessageId,
    ])).get(queued.userMessageId);
    if (
      message?.createdBy !== "user" ||
      (message.creationSource !== "web" && message.creationSource !== "mobile")
    ) {
      return;
    }
    const { run, providerThread, providerTurn } = yield* projections.getRunningTurnContext(
      queued.threadId,
    );
    if (
      run === undefined ||
      providerThread === undefined ||
      providerThread.providerSessionId === null ||
      providerTurn === undefined
    ) {
      return;
    }
    const session = yield* sessions.get(providerThread.providerSessionId);
    if (Option.isNone(session) || session.value.answerAside === undefined) return;
    yield* session.value.answerAside({
      threadId: queued.threadId,
      runId: run.id,
      providerThread,
      providerTurnId: providerTurn.id,
      message: {
        messageId: message.id,
        text: message.text,
        attachments: message.attachments,
        createdBy: message.createdBy,
        creationSource: message.creationSource,
      },
    });
  });

  const start: QueuedSideAnswerReactor["Service"]["start"] = Effect.fn(
    "QueuedSideAnswerReactor.start",
  )(function* () {
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) =>
        handle(event).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("answering a queued message beside the running turn failed", {
              threadId: event.threadId,
              cause,
            }),
          ),
        ),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("queued side answer event stream failed", { cause }),
        ),
      ),
    );
  });

  return { start, handle } satisfies QueuedSideAnswerReactor["Service"];
});

export const layer = Layer.effect(QueuedSideAnswerReactor, make);
