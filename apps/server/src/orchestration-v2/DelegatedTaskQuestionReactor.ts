import {
  CommandId,
  MessageId,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { reportLabel } from "@t3tools/provider-core/server/notification";
import * as KeyedLock from "@t3tools/shared/KeyedLock";

import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  delegatedTaskRuns,
  originalTaskRuns,
  resolveDelegatedTaskIdForRun,
} from "./RestartBackgroundNote.ts";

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

  const resolveQuestionRun = Effect.fnUntraced(function* (
    childId: ThreadId,
    event: Extract<OrchestrationV2DomainEvent, { readonly type: "runtime-request.updated" }>,
  ) {
    if (event.runId != null) {
      const explicit = yield* projections.getRun(childId, event.runId);
      if (explicit !== undefined) return explicit;
    }
    const { nodes } = yield* projections.getThreadRecords(childId, ["nodes"], {
      nodeIds: [event.payload.nodeId],
    });
    const nodeRunId = nodes.find((node) => node.id === event.payload.nodeId)?.runId;
    if (nodeRunId != null) {
      const nodeRun = yield* projections.getRun(childId, nodeRunId);
      if (nodeRun !== undefined) return nodeRun;
    }
    const { runs } = yield* projections.getThreadRecords(childId, ["runs"]);
    return (
      runs.find((candidate) => candidate.rootNodeId === event.payload.nodeId) ??
      runs.toSorted((a, b) => b.ordinal - a.ordinal)[0]
    );
  });

  const wakeParent = Effect.fnUntraced(function* (
    task: OrchestrationV2Subagent,
    request: OrchestrationV2RuntimeRequest,
  ) {
    if (task.childThreadId === null) return;
    const key = `${task.threadId}:${request.id}`;
    const label = reportLabel(task.title?.trim() || task.prompt);
    const situation =
      request.responseCapability.type === "message"
        ? `Delegated task ${task.id} asked a question and is still working.`
        : `Delegated task ${task.id} is blocked on a question and cannot continue until it is answered.`;
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:delegated-task-question:${key}`),
      threadId: task.threadId,
      messageId: MessageId.make(`message:delegated-task-question:${key}`),
      text: `${situation} Read it with t3_pending_request action read, threadId ${task.childThreadId}, and requestId ${request.id}. Answer it with action respond when the answer follows from the task or the user's instructions; otherwise ask the user, then answer it. If it is no longer pending, it was answered or dismissed.`,
      notification: {
        source: { kind: "delegated_task", taskIds: [task.id], childThreadId: task.childThreadId },
        outcome: "updated",
        summary: `Delegated task${label === undefined ? "" : ` "${label}"`} has a question`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const cancelQueuedWakes = Effect.fnUntraced(function* (
    parentThreadId: ThreadId,
    requestIds: ReadonlyArray<RuntimeRequestId>,
  ) {
    const parent = yield* projections.getThreadRecords(parentThreadId, ["runs"], {
      runStatuses: ["queued"],
    });
    for (const requestId of requestIds) {
      const key = `${parentThreadId}:${requestId}`;
      const messageId = MessageId.make(`message:delegated-task-question:${key}`);
      const queued = parent.runs.find(
        (run) => run.status === "queued" && run.userMessageId === messageId,
      );
      if (queued === undefined) continue;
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
            if (request.kind !== "user_input" || request.responseCapability.type !== "live") {
              continue;
            }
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
          !["completed", "failed", "cancelled", "interrupted"].includes(task.status)
        ) {
          return;
        }
        // A settled task can no longer use an answer to its still-pending questions.
        const { runtimeRequests } = yield* projections.getThreadRecords(task.childThreadId, [
          "runtimeRequests",
        ]);
        const questions = runtimeRequests.filter((request) => request.kind === "user_input");
        if (questions.length === 0) return;
        const child = yield* projections.getThreadRecords(
          task.childThreadId,
          ["runs", "messages", "nodes"],
          {
            messageRoles: ["user"],
            nodeIds: questions.map((request) => request.nodeId),
          },
        );
        const { nodes } = child;
        const followUpRunIds = new Set(delegatedTaskRuns(child, task.id).map((run) => run.id));
        const isOriginalTask =
          child.thread.forkedFrom?.type === "node" && child.thread.forkedFrom.nodeId === task.id;
        const taskRunIds = new Set(
          followUpRunIds.size > 0
            ? followUpRunIds
            : isOriginalTask
              ? originalTaskRuns(child).map((run) => run.id)
              : [],
        );
        const taskNodeIds = new Set(
          nodes
            .filter((node) => node.runId !== null && taskRunIds.has(node.runId))
            .map((node) => node.id),
        );
        yield* cancelQueuedWakes(
          task.threadId,
          questions
            .filter((request) => taskNodeIds.has(request.nodeId))
            .map((request) => request.id),
        );
        return;
      }
      if (event.type !== "runtime-request.updated" || event.payload.kind !== "user_input") {
        return;
      }
      const child = yield* projections.getThread(event.threadId);
      const lineageParentId = child.lineage.parentThreadId;
      if (lineageParentId === null) return;
      const run = yield* resolveQuestionRun(child.id, event);
      const resolvedTaskId =
        run === undefined
          ? undefined
          : yield* resolveDelegatedTaskIdForRun(projections, child.id, run);
      const taskId =
        resolvedTaskId ?? (child.forkedFrom?.type === "node" ? child.forkedFrom.nodeId : undefined);
      const ownerThreadId =
        resolvedTaskId === undefined
          ? lineageParentId
          : ((yield* projections.findAppOwnedTaskThreadId(resolvedTaskId)) ?? lineageParentId);
      const request = yield* projections.getRuntimeRequest(event.threadId, event.payload.id);
      if (event.payload.status !== "pending" || request?.status !== "pending") {
        yield* cancelQueuedWakes(ownerThreadId, [event.payload.id]);
        return;
      }
      if (taskId === undefined) return;
      const parent = yield* projections.getThreadRecords(ownerThreadId, ["subagents", "runs"], {
        subagentIds: [taskId],
        runStatuses: ["preparing", "starting", "running"],
      });
      const task = parent.subagents.find(
        (candidate) => candidate.origin === "app_owned" && candidate.id === taskId,
      );
      if (
        task === undefined ||
        parent.thread.archivedAt !== null ||
        parent.thread.deletedAt !== null
      ) {
        return;
      }
      // A blocking delegate_task wait delivers the question itself.
      if (
        task.completionWake === "settled_only" &&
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

  // Every wake and cancel goes to the task owner, so keying by it keeps a question's wake ahead of
  // its task's cancel while a busy owner's lock delays only that owner's reactions.
  // Untraced: runs for every domain event on the stream.
  const parentOf = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
    switch (event.type) {
      case "run.updated":
        return event.threadId;
      case "subagent.updated":
        return event.payload.threadId;
      case "runtime-request.updated": {
        if (event.payload.kind !== "user_input") return null;
        const child = yield* projections.getThread(event.threadId);
        if (child.lineage.parentThreadId === null) return null;
        const run = yield* resolveQuestionRun(event.threadId, event);
        const resolvedTaskId =
          run === undefined
            ? undefined
            : yield* resolveDelegatedTaskIdForRun(projections, event.threadId, run);
        if (resolvedTaskId !== undefined) {
          const owner = yield* projections.findAppOwnedTaskThreadId(resolvedTaskId);
          if (owner !== null) return owner;
        }
        return child.lineage.parentThreadId;
      }
      default:
        return null;
    }
  });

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
