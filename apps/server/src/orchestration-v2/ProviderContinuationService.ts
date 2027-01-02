import { CommandId, MessageId, type NodeId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import type {
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { backgroundWorkNotification } from "@t3tools/provider-core/server/notification";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { expandAssistantCitationsForProvider } from "@t3tools/shared/assistantCitations";
import { graphemePrefix } from "@t3tools/shared/graphemes";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as EffectOutbox from "./EffectOutbox.ts";
import type * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { delegatedCompletionText, isUndeliveredMailboxSteer } from "./NotificationMailbox.ts";
import { forkParked } from "../serverActivation.ts";

const CONTINUATION_MESSAGE_TEXT = "Background task completed.";
const UNREAD_REPORT_INLINE_BYTES = 16_000;

const collapseWhitespace = (text: string) => text.replace(/\s+/g, " ").trim();

function shortenToFit(text: string, reason = ""): string {
  const expanded = expandAssistantCitationsForProvider(text);
  if (expanded.length <= PROVIDER_SEND_TURN_MAX_INPUT_CHARS) return text;
  const note = `\n\n[Shortened from ${expanded.length.toLocaleString("en-US")} characters.${reason}]`;
  return `${graphemePrefix(expanded, PROVIDER_SEND_TURN_MAX_INPUT_CHARS - note.length)}${note}`;
}

function currentDelegatedCompletionDelivery(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs" | "providerTurns">,
  completion: NonNullable<
    ProviderContinuationRequests.ProviderContinuationRequest["delegatedCompletion"]
  >,
) {
  const sourceRun = projection.runs.find((candidate) => candidate.id === completion.parentRunId);
  const delivery = sourceRun?.delegatedCompletion?.delivery;
  const alreadyDispatched = projection.messages.some(
    (message) => message.id === completion.messageId,
  );
  if (
    sourceRun?.delegatedCompletion?.disposition !== "open" ||
    delivery === null ||
    delivery === undefined ||
    delivery.generation !== completion.generation ||
    delivery.messageId !== completion.messageId ||
    (alreadyDispatched && !isUndeliveredMailboxSteer(projection, completion.messageId))
  ) {
    return undefined;
  }
  return delivery;
}

function delegatedCompletionRetryKey(
  request: ProviderContinuationRequests.ProviderContinuationRequest,
  completion: NonNullable<
    ProviderContinuationRequests.ProviderContinuationRequest["delegatedCompletion"]
  >,
): string {
  return `${request.threadId}:${completion.parentRunId}:${completion.generation}:${completion.messageId}`;
}

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const ids = yield* IdAllocator.IdAllocatorV2;
    const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    // The attempts of a delivery are shared by every request for it.
    const retryAttempts = new Map<string, number>();
    const delayedRetryKeys = new Set<string>();
    const continuations = yield* KeyedLock.makeRunner<ThreadId>();

    const nextRetryDelay = (key: string) => {
      const attempt = retryAttempts.get(key) ?? 0;
      retryAttempts.set(key, attempt + 1);
      return Math.min(100 * 2 ** Math.min(attempt, 6), 5_000);
    };

    // Without its own clear, a request releases the adapter's wake latch with an empty dispatch.
    const clearWake = (request: ProviderContinuationRequests.ProviderContinuationRequest) =>
      Effect.asVoid(
        request.clearIfCurrent?.() ?? request.dispatchIfCurrent?.(Effect.void) ?? Effect.void,
      );

    const followRun = Effect.fn("ProviderContinuationService.followRun")(function* (
      request: ProviderContinuationRequests.ProviderContinuationRequest,
      messageId: MessageId,
      dispatched: Orchestrator.OrchestratorV2DispatchResult,
    ) {
      const created = dispatched.storedEvents.flatMap(({ event }) =>
        event.type === "run.created" && event.payload.userMessageId === messageId
          ? [event.payload]
          : [],
      )[0];
      if (created === undefined) return;
      const onRunEndedWithoutStarting = request.onRunEndedWithoutStarting;
      // It queues when the run before it has not closed yet. A held run waits for the user.
      const isOnItsWay = (run: OrchestrationV2Run) =>
        run.status === "queued" && run.queueHeld !== true;
      let latest = created;
      const track = () => (isOnItsWay(latest) ? requests.track?.(request.threadId) : undefined);
      let settle = track();
      if (settle === undefined && onRunEndedWithoutStarting === undefined) return;
      yield* threads
        .streamStoredEventsFrom({
          threadId: request.threadId,
          afterSequence: dispatched.sequence,
          eventType: "run.updated",
        })
        .pipe(
          Stream.filterMap(({ event }) =>
            event.type === "run.updated" ? Result.succeed(event.payload) : Result.failVoid,
          ),
          Stream.map((run) => {
            if (run.id === created.id) latest = run;
            // A run queued before it can start first, and a waiting tool can go on in that one.
            const changed = settle;
            settle = track();
            changed?.();
            return latest;
          }),
          Stream.filter((run) =>
            onRunEndedWithoutStarting === undefined
              ? !isOnItsWay(run)
              : ThreadManagementService.isTerminalRunStatus(run.status),
          ),
          Stream.runHead,
          // Cancelling or stopping a queued continuation ends it unstarted; only the request can release the adapter's wake latch.
          Effect.flatMap((ended) =>
            onRunEndedWithoutStarting !== undefined &&
            Option.isSome(ended) &&
            ended.value.startedAt === null
              ? onRunEndedWithoutStarting()
              : Effect.void,
          ),
          Effect.ensuring(Effect.sync(() => settle?.())),
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.provider-continuation.run-watch-failed", {
              threadId: request.threadId,
              providerThreadId: request.providerThreadId,
              cause,
            }),
          ),
          Effect.forkScoped,
        );
    });

    const readContinuation = Effect.fn("ProviderContinuationService.readContinuation")(function* (
      request: ProviderContinuationRequests.ProviderContinuationRequest,
    ) {
      const completion = request.delegatedCompletion;
      return yield* threads.getThreadRecords(
        request.threadId,
        ["messages", "runs", "providerTurns"],
        completion === undefined
          ? { messageIds: [], runIds: [], providerTurnIds: [] }
          : {
              messageIds: [completion.messageId],
              mailboxDelivery: completion,
            },
      );
    });

    // The ids name one completion, so the command receipt drops a repeat after another restart.
    const unreadReport = Effect.fn("ProviderContinuationService.unreadReport")(function* (
      { threadId, providerThreadId }: ProviderContinuationRequests.ProviderContinuationRequest,
      subagentId: NodeId,
    ) {
      const { subagents } = yield* threads.getThreadRecords(threadId, ["subagents"], {
        subagentIds: [subagentId],
      });
      const agent = subagents.find((candidate) => candidate.id === subagentId);
      if (
        agent?.status !== "completed" ||
        !agent.result?.trim() ||
        agent.completedAt === null ||
        agent.workflow !== undefined
      )
        return undefined;
      // A nested agent reports to the agent that started it.
      const parents = yield* threads.getThreadRecords(threadId, ["subagents"], {
        subagentIds: [agent.parentNodeId],
      });
      if (parents.subagents.some((parent) => parent.id === agent.parentNodeId)) return undefined;
      // Claude also completes an agent that only waits for its own background command, and wakes it
      // later. The command was then still listed when the agent completed.
      const { completedAt } = agent;
      const listed = yield* threads
        .streamStoredEventsFrom({
          threadId,
          throughSequence: yield* threads.getThreadEventSequence(threadId),
          eventType: "provider-thread.updated",
        })
        .pipe(
          Stream.filterMap(({ event }) =>
            event.type === "provider-thread.updated" &&
            event.payload.id === providerThreadId &&
            !DateTime.isGreaterThan(event.occurredAt, completedAt)
              ? Result.succeed(event.payload.pendingBackgroundTasks ?? [])
              : Result.failVoid,
          ),
          Stream.runLast,
        );
      const isWaiting = Option.getOrElse(listed, () => []).some(
        ({ parentTaskId }) =>
          parentTaskId !== undefined && parentTaskId === agent.nativeTaskRef?.nativeId,
      );
      if (isWaiting) return undefined;
      const title = collapseWhitespace(agent.title ?? "") || undefined;
      const result = collapseWhitespace(agent.result);
      // A crash can save the result before the agent's own thread has it.
      const isInThread =
        Buffer.byteLength(agent.result) > UNREAD_REPORT_INLINE_BYTES &&
        agent.childThreadId !== null &&
        (yield* threads.getThreadRecords(agent.childThreadId, ["turnItems"], {
          turnItemTypes: ["assistant_message"],
        })).turnItems.some(
          (item) => item.type === "assistant_message" && collapseWhitespace(item.text) === result,
        );
      const job = collapseWhitespace(agent.prompt || (agent.title ?? ""));
      const report = isInThread
        ? `Read its report with t3_thread_read {"threadId":"${agent.childThreadId}"}`
        : `Its report:\n${agent.result}`;
      return {
        messageId: MessageId.make(
          `message:unread-report:${subagentId}:${DateTime.toEpochMillis(agent.completedAt)}`,
        ),
        // The notice names no run, and a newer one can start just before a crash, unseen by T3.
        detail: shortenToFit(
          `[T3 Code: automated notice, not the user.] Background agent${title ? ` "${title}"` : ""} finished this job before the previous session ended: "${graphemePrefix(job, 200)}". If you gave it another job after that one, the notice that it didn't finish is about the newer job, and this is not its result. Otherwise ignore that notice, and do not resume or repeat the agent. ${report}`,
        ),
        notification: backgroundWorkNotification([
          {
            kind: "subagent",
            label: title,
            outcome: "completed",
            childThreadId: agent.childThreadId ?? undefined,
          },
        ]),
      };
    });

    const dispatchContinuation = Effect.fn("ProviderContinuationService.dispatchContinuation")(
      function* (offered: ProviderContinuationRequests.ProviderContinuationRequest) {
        const unread =
          offered.unreadReportOf === undefined
            ? undefined
            : yield* unreadReport(offered, offered.unreadReportOf);
        if (offered.unreadReportOf !== undefined && unread === undefined) return;
        const request = { ...offered, ...unread };
        // The interrupted turn is already cancelled, so a result sent now would start in its place.
        if (request.delegatedCompletion !== undefined) {
          yield* outbox.awaitRestartContinuations(request.threadId);
        }
        const projection = yield* readContinuation(request);
        // Nothing runs here again after a move; ThreadHandoff sends its delegated results on.
        if (projection.thread.handoff?.state === "departed") return yield* clearWake(request);
        if (projection.thread.archivedAt !== null || projection.thread.deletedAt !== null) {
          yield* Effect.logInfo("orchestration-v2.provider-continuation.thread-archived", {
            threadId: request.threadId,
            providerThreadId: request.providerThreadId,
          });
          if (request.delegatedCompletion !== undefined) {
            retryAttempts.delete(delegatedCompletionRetryKey(request, request.delegatedCompletion));
          }
          return yield* clearWake(request);
        }
        if (request.delegatedCompletion !== undefined) {
          const completion = request.delegatedCompletion;
          const retryKey = delegatedCompletionRetryKey(request, completion);
          const delivery = currentDelegatedCompletionDelivery(projection, completion);
          if (delivery === undefined) {
            retryAttempts.delete(retryKey);
            return;
          }
          if (delayedRetryKeys.has(retryKey)) return;
          const delayMs = request.delayMs;
          if (delayMs !== undefined && delayMs > 0) {
            delayedRetryKeys.add(retryKey);
            const { delayMs: _delay, ...readyRequest } = request;
            // dispatchContinuation re-checks the delivery when the request comes back.
            yield* Effect.sleep(`${delayMs} millis`).pipe(
              Effect.ensuring(Effect.sync(() => delayedRetryKeys.delete(retryKey))),
              Effect.andThen(requests.offer(readyRequest)),
              Effect.forkScoped,
            );
            return;
          }
          const commandId = yield* ids.allocate.command({
            fixtureName: "delegated-completion",
            commandName: "dispatch",
          });
          yield* threads
            .dispatch({
              type: "message.dispatch",
              commandId,
              threadId: request.threadId,
              messageId: delivery.messageId,
              text: delegatedCompletionText(delivery.taskIds),
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
              createdBy: "agent",
              creationSource: "server",
              delegatedCompletion: {
                parentRunId: request.delegatedCompletion.parentRunId,
                generation: delivery.generation,
                taskIds: delivery.taskIds,
              },
            })
            .pipe(
              Effect.catchTags({
                ThreadManagementProviderInstanceDisabledError: (error) =>
                  Effect.logInfo(
                    "orchestration-v2.provider-continuation.delegated-completion-disabled",
                    {
                      threadId: request.threadId,
                      projectId: error.projectId,
                      instanceId: error.instanceId,
                    },
                  ).pipe(
                    Effect.andThen(
                      Effect.forEach(
                        delivery.taskIds,
                        (taskId) =>
                          ids.allocate
                            .command({
                              fixtureName: "delegated-completion",
                              commandName: "dispose-disabled",
                            })
                            .pipe(
                              Effect.flatMap((disposeCommandId) =>
                                threads.dispatch({
                                  type: "delegated_task.completion-delivery.dispose",
                                  commandId: disposeCommandId,
                                  parentThreadId: request.threadId,
                                  taskId,
                                }),
                              ),
                            ),
                        { discard: true },
                      ),
                    ),
                    Effect.andThen(clearWake(request)),
                  ),
              }),
            );
          retryAttempts.delete(retryKey);
          return;
        }
        const messageId =
          request.messageId ??
          (yield* ids.allocate.message({
            threadId: request.threadId,
            ordinal: projection.messages.length + 1,
          }));
        const commandId = CommandId.make(`provider-continuation:${messageId}`);
        const detail = request.detail ?? CONTINUATION_MESSAGE_TEXT;
        const dispatch = threads
          .dispatch({
            type: "message.dispatch",
            commandId,
            threadId: request.threadId,
            messageId,
            // The provider already has a buffered wake's text, so the stored copy can be cut.
            text:
              request.delivery === "message_text"
                ? detail
                : shortenToFit(detail, " The agent received the full text."),
            notification: request.notification ?? {
              source: { kind: "background_task" },
              outcome: "updated",
              summary: "Background activity updated",
            },
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            // Only buffered wakes use creationSource "provider"; Claude would drain an empty buffer instead of prompting message_text.
            creationSource: request.delivery === "message_text" ? "server" : "provider",
          })
          .pipe(Effect.tap((dispatched) => followRun(request, messageId, dispatched)));
        yield* (request.dispatchIfCurrent ?? Effect.asSome)(dispatch).pipe(
          // Catch after dispatchIfCurrent so adapters see raw failures first; clearIfCurrent is idempotent and covers others.
          Effect.catchTags({
            ThreadManagementProviderInstanceDisabledError: (error) =>
              Effect.logInfo("orchestration-v2.provider-continuation.instance-disabled", {
                threadId: request.threadId,
                providerThreadId: request.providerThreadId,
                projectId: error.projectId,
                instanceId: error.instanceId,
              }).pipe(Effect.andThen(request.clearIfCurrent?.() ?? Effect.void)),
          }),
        );
      },
    );

    yield* requests.take.pipe(
      Effect.flatMap(({ request, release, settle }) =>
        dispatchContinuation(request).pipe(
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              yield* Effect.logWarning("orchestration-v2.provider-continuation.dispatch-failed", {
                threadId: request.threadId,
                providerThreadId: request.providerThreadId,
                cause,
              });
              if (request.delegatedCompletion !== undefined) {
                const completion = request.delegatedCompletion;
                const retryKey = delegatedCompletionRetryKey(request, completion);
                const retryDelay = nextRetryDelay(retryKey);
                yield* Effect.gen(function* () {
                  yield* Effect.sleep(`${retryDelay} millis`);
                  const projection = yield* readContinuation(request);
                  if (currentDelegatedCompletionDelivery(projection, completion) !== undefined) {
                    yield* requests.offer(request);
                  } else {
                    retryAttempts.delete(retryKey);
                  }
                }).pipe(
                  Effect.catchCause((retryCause) =>
                    Effect.logWarning("orchestration-v2.provider-continuation.retry-check-failed", {
                      threadId: request.threadId,
                      providerThreadId: request.providerThreadId,
                      cause: retryCause,
                    }).pipe(Effect.andThen(requests.offer(request))),
                  ),
                  Effect.forkScoped,
                );
              } else if (request.clearIfCurrent !== undefined) {
                yield* request.clearIfCurrent();
              }
            }),
          ),
          // A dispatch can wait on its parent's lock, so only its own thread's later requests queue behind it.
          (handled) =>
            continuations
              // It only starts here; the run exists once this effect ends.
              .run(request.threadId, handled.pipe(Effect.ensuring(Effect.sync(settle))))
              .pipe(Effect.ensuring(Effect.sync(release))),
        ),
      ),
      Effect.forever,
      // Startup recovery ends by cancelling every unsettled provider start, including a wake's.
      forkParked,
    );
  }),
);
