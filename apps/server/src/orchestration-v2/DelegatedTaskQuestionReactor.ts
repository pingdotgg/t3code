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
import { ProviderRequestKind } from "@t3tools/contracts/providerPolicy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { reportLabel } from "@t3tools/provider-core/server/notification";
import * as KeyedLock from "@t3tools/shared/KeyedLock";

import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

// The app alerts the user at once and most approvals are answered soon, while a notice can start a
// paid parent turn. Losing the wait is safe: a restart expires every live approval.
const APPROVAL_NOTICE_DELAY = "2 minutes";

const isApproval = Schema.is(ProviderRequestKind);
const APPROVAL_ACTIONS: Record<ProviderRequestKind, string> = {
  command: "run a command",
  "file-read": "read a file",
  "file-change": "change files",
  "mcp-elicitation": "use an app",
  permission: "get more permissions",
};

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
  const approvalNotices = yield* FiberMap.make<RuntimeRequestId>();

  const wakeParent = Effect.fnUntraced(function* (
    task: OrchestrationV2Subagent,
    request: OrchestrationV2RuntimeRequest,
  ) {
    if (task.childThreadId === null) return;
    const key = `${task.threadId}:${request.id}`;
    const label = reportLabel(task.title?.trim() || task.prompt);
    const action = isApproval(request.kind) ? APPROVAL_ACTIONS[request.kind] : undefined;
    const situation =
      request.responseCapability.type === "message"
        ? `Delegated task ${task.id} asked a question and is still working.`
        : `Delegated task ${task.id} is blocked on a question and cannot continue until it is answered.`;
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:delegated-task-question:${key}`),
      threadId: task.threadId,
      messageId: MessageId.make(`message:delegated-task-question:${key}`),
      text: action
        ? `Delegated task ${task.id} (threadId ${task.childThreadId}) needs the user's approval to ${action} and cannot finish until they approve or decline it in the app. You cannot answer it. Tell the user. Go on with work that does not need this task; cancel it with task_cancel only if its result is no longer needed.`
        : `${situation} Read it with t3_pending_request action read, threadId ${task.childThreadId}, and requestId ${request.id}. Answer it with action respond when the answer follows from the task or the user's instructions; otherwise ask the user, then answer it. If it is no longer pending, it was answered or dismissed.`,
      notification: {
        source: { kind: "delegated_task", taskIds: [task.id], childThreadId: task.childThreadId },
        outcome: "updated",
        summary: `Delegated task${label === undefined ? "" : ` "${label}"`} ${action ? "needs approval" : "has a question"}`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  // A task's open approvals share the oldest one's notice.
  const oldestApproval = (childThreadId: ThreadId) =>
    projections
      .getThreadRecords(childThreadId, ["runtimeRequests"], { runtimeRequestStatuses: ["pending"] })
      .pipe(
        Effect.map(({ runtimeRequests }) =>
          runtimeRequests.find(
            ({ kind, responseCapability }) =>
              isApproval(kind) && responseCapability.type === "live",
          ),
        ),
      );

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

  const logWakeFailure = (threadId: ThreadId) =>
    Effect.catchCause((cause) =>
      Effect.logWarning("waking the parent of a delegated task question failed", {
        threadId,
        cause,
      }),
    );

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
        const { nodes } = yield* projections.getThreadRecords(task.childThreadId, ["nodes"], {
          nodeIds: questions.map((request) => request.nodeId),
        });
        const child = yield* projections.getThreadRecords(task.childThreadId, ["runs"], {
          runIds: nodes.flatMap((node) => node.runId ?? []),
        });
        const taskRunIds = new Set(
          child.runs
            .filter(
              (run) =>
                run.delegatedTaskId === task.id ||
                (run.delegatedTaskId === undefined &&
                  child.thread.forkedFrom?.type === "node" &&
                  child.thread.forkedFrom.nodeId === task.id),
            )
            .map((run) => run.id),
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
      if (
        event.type !== "runtime-request.updated" ||
        (event.payload.kind !== "user_input" && !isApproval(event.payload.kind))
      ) {
        return;
      }
      const child = yield* projections.getThread(event.threadId);
      const parentThreadId = child.lineage.parentThreadId;
      if (parentThreadId === null) return;
      const approval = isApproval(event.payload.kind);
      const stored = yield* projections.getRuntimeRequest(event.threadId, event.payload.id);
      const open = event.payload.status === "pending" && stored?.status === "pending";
      if (!open) {
        yield* cancelQueuedWakes(parentThreadId, [event.payload.id]);
        if (!approval) return;
      }
      const request = approval ? yield* oldestApproval(child.id) : stored;
      // An approval behind an older one gets its turn when that one closes.
      if (request === undefined || (open && request.id !== event.payload.id)) return;
      const {
        runs: [askingRun],
      } = yield* projections.getThreadRecords(child.id, ["runs"], {
        runIds: event.runId === undefined ? [] : [event.runId],
      });
      const run =
        askingRun ??
        (yield* projections.getThreadRecords(child.id, ["runs"], { latestRunLimit: 1 })).runs[0];
      const taskId =
        run?.delegatedTaskId ??
        (child.forkedFrom?.type === "node" ? child.forkedFrom.nodeId : undefined);
      if (taskId === undefined) return;
      const parent = yield* projections.getThreadRecords(parentThreadId, ["subagents", "runs"], {
        subagentIds: [taskId],
        runStatuses: ["preparing", "starting", "running"],
      });
      const task = parent.subagents.find((candidate) => candidate.origin === "app_owned");
      if (
        task === undefined ||
        parent.thread.archivedAt !== null ||
        parent.thread.deletedAt !== null
      ) {
        return;
      }
      // A blocking delegate_task wait delivers the request itself, except an approval outside a turn.
      if (
        task.completionWake === "settled_only" &&
        request.responseCapability.type === "live" &&
        !(approval && request.providerTurnId === null) &&
        parent.runs.some((run) => run.id === task.runId)
      ) {
        return;
      }
      if (!approval) return yield* wakeParent(task, request);
      // Forked, so the parent's other reactions do not wait behind the delay.
      yield* FiberMap.run(
        approvalNotices,
        request.id,
        Effect.sleep(APPROVAL_NOTICE_DELAY).pipe(
          Effect.andThen(oldestApproval(child.id)),
          Effect.flatMap((oldest) =>
            oldest?.id === request.id ? wakeParent(task, request) : Effect.void,
          ),
          logWakeFailure(child.id),
        ),
        { onlyIfMissing: true },
      );
    },
    (effect, event) => effect.pipe(logWakeFailure(event.threadId)),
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
        return event.payload.kind === "user_input" || isApproval(event.payload.kind)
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
