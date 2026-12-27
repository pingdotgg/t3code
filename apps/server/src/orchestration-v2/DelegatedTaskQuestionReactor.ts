import {
  CommandId,
  MessageId,
  type NodeId,
  type RunId,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { reportLabel } from "@t3tools/provider-core/server/notification";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { formatThreadLink } from "@t3tools/shared/threadLinks";

import { forkParked } from "../serverActivation.ts";
import { isDelegatedTaskRequest, needsParentNotice } from "./delegatedTaskRequest.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  delegatedTaskRuns,
  isQuietFollowup,
  parentJoinedFollowup,
} from "./RestartBackgroundNote.ts";
import { isTerminalRunStatus } from "./ThreadManagementService.ts";

export class DelegatedTaskQuestionReactor extends Context.Service<
  DelegatedTaskQuestionReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/DelegatedTaskQuestionReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  const requestOwner = Effect.fnUntraced(function* (
    child: Pick<OrchestrationV2ThreadProjection["thread"], "id" | "forkedFrom">,
    request: OrchestrationV2RuntimeRequest,
    hint?: RunId,
  ) {
    const approval = request.kind !== "user_input";
    let runId: RunId | null | undefined = hint;
    if (approval) {
      const {
        nodes: [node],
      } = yield* projections.getThreadRecords(child.id, ["nodes"], { nodeIds: [request.nodeId] });
      // An approval can precede its node. The event can carry the active turn's run
      // even for background work, which the blocking wait cannot report.
      runId = node ? node.runId : request.providerTurnId === null ? null : hint;
    }
    let {
      runs: [run],
    } = yield* projections.getThreadRecords(
      child.id,
      ["runs"],
      runId == null ? { latestRunLimit: 1 } : { runIds: [runId] },
    );
    if (!approval && !run && runId != null) {
      run = (yield* projections.getThreadRecords(child.id, ["runs"], { latestRunLimit: 1 }))
        .runs[0];
    }
    const original = child.forkedFrom?.type === "node" ? child.forkedFrom.nodeId : undefined;
    if (approval && !run) return;
    // A nested task's completion wake is untagged; it continues the task of the run that spawned it.
    let owningRun = run;
    while (owningRun !== undefined && owningRun.delegatedTaskId === undefined) {
      const {
        messages: [message],
      } = yield* projections.getThreadRecords(child.id, ["messages"], {
        messageIds: [owningRun.userMessageId],
      });
      const spawningRunId = message?.delegatedCompletion?.parentRunId;
      if (spawningRunId === undefined) break;
      owningRun = (yield* projections.getThreadRecords(child.id, ["runs"], {
        runIds: [spawningRunId],
      })).runs[0];
    }
    const taskId = owningRun?.delegatedTaskId ?? original;
    return {
      taskId,
      // Another turn can queue on the same task while this event is in flight.
      // A follow-up can claim a background approval only if the request came
      // strictly after that task began. Older requests can survive a handoff.
      belongsTo: (task: OrchestrationV2Subagent) =>
        task.id === taskId &&
        (!approval ||
          runId != null ||
          taskId === original ||
          (task.startedAt !== null && DateTime.isGreaterThan(request.createdAt, task.startedAt))),
      // The wait reports approvals only on the task's tagged runs or the child's first run.
      reportedByWait:
        !approval ||
        (runId != null &&
          run !== undefined &&
          (run.delegatedTaskId !== undefined || run.ordinal === 1) &&
          !isTerminalRunStatus(run.status)),
    };
  });

  const wakeParent = Effect.fnUntraced(function* (
    task: OrchestrationV2Subagent,
    request: OrchestrationV2RuntimeRequest,
  ) {
    if (task.childThreadId === null) return;
    const key = `${task.threadId}:${request.id}`;
    const label = reportLabel(task.title?.trim() || task.prompt);
    const approval = request.kind !== "user_input";
    const situation =
      request.responseCapability.type === "message"
        ? `Delegated task ${task.id} asked a question and is still working.`
        : `Delegated task ${task.id} is blocked on a question and cannot continue until it is answered.`;
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:delegated-task-question:${key}`),
      threadId: task.threadId,
      messageId: MessageId.make(`message:delegated-task-question:${key}`),
      text: approval
        ? `Delegated task ${task.id} is waiting for approval in ${formatThreadLink({ environmentId: null, threadId: task.childThreadId })}. Only the user can approve or decline this request in T3 Code.`
        : `${situation} Read it with t3_pending_request action read, threadId ${task.childThreadId}, and requestId ${request.id}. Answer it with action respond when the answer follows from the task or the user's instructions; otherwise ask the user, then answer it. If it is no longer pending, it was answered or dismissed.`,
      notification: {
        source: { kind: "delegated_task", taskIds: [task.id], childThreadId: task.childThreadId },
        outcome: "updated",
        summary: `Delegated task${label === undefined ? "" : ` "${label}"`} ${approval ? "needs approval" : "has a question"}`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const cancelQueuedWakes = Effect.fnUntraced(function* (
    parentThreadId: ThreadId,
    target: { readonly requestId: RuntimeRequestId } | { readonly taskId: NodeId },
  ) {
    const parent = yield* projections.getThreadRecords(parentThreadId, ["runs"], {
      runStatuses: ["queued"],
    });
    const prefix = `message:delegated-task-question:${parentThreadId}:`;
    const wakes = parent.runs.filter((run) => run.userMessageId.startsWith(prefix));
    if (wakes.length === 0) return;
    // An approval can belong to a background job without a run. The notification
    // records its task even then, including when the child thread has since been reused.
    const messages =
      "taskId" in target
        ? (yield* projections.getThreadRecords(parentThreadId, ["messages"], {
            messageIds: wakes.map((wake) => wake.userMessageId),
          })).messages
        : [];
    for (const queued of wakes) {
      const requestId = queued.userMessageId.slice(prefix.length);
      if ("requestId" in target) {
        if (requestId !== target.requestId) continue;
      } else {
        const source = messages.find((message) => message.id === queued.userMessageId)?.notification
          ?.source;
        if (source?.kind !== "delegated_task" || !source.taskIds.includes(target.taskId)) continue;
      }
      const key = `${parentThreadId}:${requestId}`;
      yield* engine
        .dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make(`server:delegated-task-question-cancel:${key}`),
          threadId: parentThreadId,
          runId: queued.id,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("cancelling a delegated task question wake failed", {
              threadId: parentThreadId,
              requestId,
              cause,
            }),
          ),
        );
    }
  });

  // Runs for every domain event; most events return before any work is needed.
  const handle: DelegatedTaskQuestionReactor["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      if (event.type === "run.updated") {
        if (!["completed", "failed", "waiting"].includes(event.payload.status)) return;
        const parent = yield* projections.getThreadRecords(event.threadId, ["subagents"], {
          subagentRunIds: [event.payload.id],
          subagentStatuses: ["idle", "pending", "running", "waiting"],
        });
        if (parent.thread.archivedAt !== null || parent.thread.deletedAt !== null) return;
        for (const task of parent.subagents) {
          if (
            task.origin !== "app_owned" ||
            task.completionWake !== "settled_only" ||
            task.completionDelivery?.state === "disposed" ||
            task.childThreadId === null
          ) {
            continue;
          }
          // A question can arrive after the parent read, so check each child separately.
          const child = yield* projections.getThreadRecords(
            task.childThreadId,
            ["runtimeRequests"],
            {
              runtimeRequestStatuses: ["pending"],
            },
          );
          for (const request of child.runtimeRequests) {
            if (!needsParentNotice(request) || request.responseCapability.type !== "live") {
              continue;
            }
            if (
              request.kind !== "user_input" &&
              !(yield* requestOwner(child.thread, request))?.belongsTo(task)
            )
              continue;
            yield* wakeParent(task, request).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("catching up a delegated task question failed", {
                  taskId: task.id,
                  requestId: request.id,
                  cause,
                }),
              ),
            );
          }
        }
        return;
      }
      if (event.type === "subagent.updated") {
        const task = event.payload;
        if (
          task.origin !== "app_owned" ||
          task.childThreadId === null ||
          (task.completionDelivery?.state !== "disposed" &&
            !["completed", "failed", "cancelled", "interrupted"].includes(task.status))
        ) {
          return;
        }
        yield* cancelQueuedWakes(task.threadId, { taskId: task.id });
        return;
      }
      if (event.type !== "runtime-request.updated" || !isDelegatedTaskRequest(event.payload)) {
        return;
      }
      const child = yield* projections.getThread(event.threadId);
      const parentThreadId = child.lineage.parentThreadId;
      if (parentThreadId === null) return;
      const request = yield* projections.getRuntimeRequest(event.threadId, event.payload.id);
      if (event.payload.status !== "pending" || request == null || !needsParentNotice(request)) {
        yield* cancelQueuedWakes(parentThreadId, { requestId: event.payload.id });
        return;
      }
      const owner = yield* requestOwner(child, request, event.runId);
      if (owner?.taskId === undefined) return;
      const taskId = owner.taskId;
      const parent = yield* projections.getThreadRecords(parentThreadId, ["subagents", "runs"], {
        subagentIds: [taskId],
        subagentStatuses: ["idle", "pending", "running", "waiting"],
        runStatuses: ["preparing", "starting", "running"],
      });
      const task = parent.subagents.find(
        (candidate) => candidate.origin === "app_owned" && owner.belongsTo(candidate),
      );
      if (
        task === undefined ||
        task.childThreadId !== child.id ||
        task.completionDelivery?.state === "disposed" ||
        parent.thread.archivedAt !== null ||
        parent.thread.deletedAt !== null
      ) {
        return;
      }
      if (isQuietFollowup(task, child)) {
        const controls = yield* projections.getDelegatedChildControls(child.id, {
          taskIds: [task.id],
          windowSize: Orchestrator.DELEGATED_CHILD_RUN_WINDOW,
        });
        const { messages } = yield* projections.getThreadRecords(child.id, ["messages"], {
          messageRoles: ["user"],
          messageRunIds: delegatedTaskRuns(controls, task.id).map(({ id }) => id),
        });
        if (!parentJoinedFollowup(messages, parentThreadId)) return;
      }
      // A blocking delegate_task wait reports the live request itself.
      if (
        task.completionWake === "settled_only" &&
        owner.reportedByWait &&
        event.payload.responseCapability.type === "live" &&
        parent.runs.some((run) => run.id === task.runId)
      ) {
        return;
      }
      yield* wakeParent(task, request);
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("waking the parent of a delegated task question failed", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  // Every wake and cancel goes to the parent, so keying by it keeps a question's wake ahead of
  // its task's cancel while a busy parent's lock delays only that parent's reactions.
  const parentOf = (event: OrchestrationV2DomainEvent) => {
    switch (event.type) {
      case "run.updated":
        return Effect.succeed(event.threadId);
      case "subagent.updated":
        return Effect.succeed(event.payload.threadId);
      case "runtime-request.updated":
        return isDelegatedTaskRequest(event.payload)
          ? projections
              .getThread(event.threadId)
              .pipe(Effect.map((child) => child.lineage.parentThreadId))
          : Effect.succeed(null);
      default:
        return Effect.succeed(null);
    }
  };

  const start: DelegatedTaskQuestionReactor["Service"]["start"] = Effect.fn(
    "DelegatedTaskQuestionReactor.start",
  )(function* () {
    const parentReactions = yield* KeyedLock.makeRunner<ThreadId>();
    yield* forkParked(
      Stream.runForEach(engine.streamReactorEvents("lifecycle"), (event) =>
        parentOf(event).pipe(
          Effect.flatMap((parentThreadId) =>
            parentThreadId === null
              ? Effect.void
              : parentReactions.run(parentThreadId, handle(event)),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("finding the parent of a delegated task question failed", {
              threadId: event.threadId,
              cause,
            }),
          ),
        ),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("delegated task question event stream failed", { cause }),
        ),
      ),
    );
  });

  return { start, handle } satisfies DelegatedTaskQuestionReactor["Service"];
});

export const layer = Layer.effect(DelegatedTaskQuestionReactor, make);
