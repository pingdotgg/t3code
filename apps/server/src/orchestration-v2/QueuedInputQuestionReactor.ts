import type { RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  liveQuestionRequestIds,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

/** The agent reads this in place of an answer, so it must never pass for one. */
export const UNANSWERED_QUESTION =
  "The user has not answered yet. Other messages are waiting for this thread, so the question no longer holds this turn. It stays open, and any answer will arrive later as a new message. Do not assume an answer and do not ask again. Continue only with work that does not depend on it, or end your turn.";

const releasableSessionId = ({ responseCapability }: OrchestrationV2RuntimeRequest) =>
  responseCapability.type === "live" && responseCapability.releasable === true
    ? responseCapability.providerSessionId
    : undefined;

const isReleasable = (request: OrchestrationV2RuntimeRequest | undefined) =>
  request?.status === "pending" && releasableSessionId(request) !== undefined;

/**
 * A live question keeps its turn running until someone answers, and everything queued behind the
 * turn waits with it. Once only input nobody typed here waits, such as another thread's message or
 * a scheduled run, the question becomes a message-mode question, as after a restart: its card stays
 * open, its answer arrives as a message, and the turn can end.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;

    const logFailure = (threadId: ThreadId) =>
      Effect.catchCause((cause) =>
        Effect.logWarning("releasing a question that holds queued input failed", {
          threadId,
          cause,
        }),
      );

    // Run under the thread lock, so an answer or a stop lands first or sees the message-mode question.
    // Untraced: `releaseQuestions` owns the span.
    const releaseQuestion = Effect.fnUntraced(function* (
      threadId: ThreadId,
      request: OrchestrationV2RuntimeRequest,
    ) {
      const providerSessionId = releasableSessionId(request);
      if (providerSessionId === undefined) return;
      const session = yield* sessions.get(providerSessionId);
      if (Option.isNone(session)) return;
      const { node } = yield* projections.getRuntimeResponseContext(threadId, request.id);
      const converted = yield* eventSink.write({
        // Claude can withdraw the question without the thread lock, and a withdrawn one stays closed.
        onlyIf: projections
          .getRuntimeRequest(threadId, request.id)
          .pipe(Effect.map(isReleasable), Effect.orDie),
        events: [
          {
            id: yield* idAllocator.allocate.event({ threadId }),
            type: "runtime-request.updated",
            threadId,
            ...(node?.runId == null ? {} : { runId: node.runId }),
            nodeId: request.nodeId,
            occurredAt: yield* DateTime.now,
            payload: { ...request, responseCapability: { type: "message" } },
          },
        ],
      });
      if (converted.length === 0) return;
      yield* session.value.respondToRuntimeRequest({
        requestId: request.id,
        feedback: UNANSWERED_QUESTION,
      });
    });

    // Untraced: `releaseQuestions` owns the span.
    const questionsToRelease = Effect.fnUntraced(function* (threadId: ThreadId) {
      const records = yield* projections.getThreadRecords(
        threadId,
        ["runs", "runtimeRequests", "providerTurns"],
        {
          runStatuses: ["queued"],
          runtimeRequestStatuses: ["pending"],
          runningProviderTurnsOnly: true,
        },
      );
      const live = new Set(liveQuestionRequestIds(records));
      const questions = records.runtimeRequests.filter(
        (request) => live.has(request.id) && isReleasable(request),
      );
      const waiting = records.runs.filter((run) => run.queueHeld !== true);
      if (questions.length === 0 || waiting.length === 0) return [];
      const messages = yield* projections.getMessagesById(
        threadId,
        waiting.map((run) => run.userMessageId),
      );
      // A person queues a follow-up to run after the work they are asked about, so it waits for
      // their answer, wherever it stands in the queue. An agent's answer to an earlier question is
      // stamped as the user's too, but only a person's names the client it came from.
      return [...messages.values()].some(
        (message) =>
          message.createdBy === "user" &&
          message.creationSource !== "server" &&
          message.scheduledTaskId === undefined,
      )
        ? []
        : questions;
    });

    const releaseQuestions = Effect.fn("QueuedInputQuestionReactor.releaseQuestions")(function* (
      threadId: ThreadId,
    ) {
      // Commands on the thread wait for its lock, so take it only when there is a question to release.
      if ((yield* questionsToRelease(threadId)).length === 0) return;
      yield* threadCommands.withLock(
        threadId,
        Effect.gen(function* () {
          for (const request of yield* questionsToRelease(threadId)) {
            // Each on its own: one that fails must not leave another waiting.
            yield* releaseQuestion(threadId, request).pipe(logFailure(threadId));
          }
        }),
      );
    });

    // Known from the events alone, so queueing a message reads nothing unless a question is open.
    // Complete without a seed: a live question never outlives the server process that asked it.
    const openQuestions = new Map<ThreadId, Set<RuntimeRequestId>>();
    const mayRelease = (event: OrchestrationV2DomainEvent) => {
      // Any run change counts: a removed follow-up can leave only messages that release the question.
      if (event.type === "run.created" || event.type === "run.updated") {
        return openQuestions.has(event.threadId);
      }
      if (event.type !== "runtime-request.updated") return false;
      const open = openQuestions.get(event.threadId) ?? new Set();
      if (isReleasable(event.payload)) {
        openQuestions.set(event.threadId, open.add(event.payload.id));
        return true;
      }
      open.delete(event.payload.id);
      if (open.size === 0) openQuestions.delete(event.threadId);
      return false;
    };

    const releases = yield* KeyedLock.makeRunner<ThreadId>();
    yield* forkParked(
      Stream.runForEach(orchestrator.streamReactorEvents("lifecycle"), (event) =>
        mayRelease(event)
          ? releases.run(
              event.threadId,
              releaseQuestions(event.threadId).pipe(logFailure(event.threadId)),
            )
          : Effect.void,
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("queued input question event stream failed", { cause }),
        ),
      ),
    );
  }),
);
