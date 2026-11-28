import {
  CommandId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { reportLabel } from "@t3tools/provider-core/server/notification";
import {
  delegatedTaskProgress,
  delegatedTaskWaitingOn,
  subagentResultForRun,
} from "@t3tools/provider-core/server/subagentProjection";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/** Long final messages are cut here; the parent reads the rest in the child thread. */
const FINAL_MESSAGE_MAX_LENGTH = 4_000;

/**
 * A delegated child whose turn ends while its own tasks still run has no result yet, so its
 * parent is not woken until they end, which may be never if one hangs. This tells the parent
 * once per child turn: what the child said and what it still waits on.
 */
export class DelegatedTaskWaitingReactor extends Context.Service<
  DelegatedTaskWaitingReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/DelegatedTaskWaitingReactor") {}

const messageIdPrefix = (taskId: string) => `message:delegated-task-waiting:${taskId}:`;

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  const wakeParentOf = Effect.fnUntraced(function* (childThreadId: ThreadId) {
    const shell = yield* projections.getThread(childThreadId);
    const parentThreadId = shell.lineage.parentThreadId;
    const forkedFrom = shell.forkedFrom;
    if (
      shell.lineage.relationshipToParent !== "subagent" ||
      parentThreadId === null ||
      forkedFrom?.type !== "node"
    ) {
      return;
    }
    const child = yield* projections.getThreadRecords(
      childThreadId,
      ["runs", "messages", "subagents", "providerThreads"],
      { messageRoles: ["user"], omitSettledSubagents: true },
    );
    const progress = delegatedTaskProgress(child);
    const run = progress.resultRun;
    // Follow-up tasks complete with their run; only the spawning task waits on the child's work.
    if (progress.state !== "waiting_for_children" || run === undefined) return;
    if (run.delegatedTaskId !== undefined && run.delegatedTaskId !== forkedFrom.nodeId) return;
    const waitingOn = delegatedTaskWaitingOn(child);
    if (waitingOn.length === 0) return;
    const parent = yield* projections.getThreadRecords(parentThreadId, ["subagents", "runs"]);
    const task = parent.subagents.find(
      (candidate) =>
        candidate.id === forkedFrom.nodeId &&
        candidate.origin === "app_owned" &&
        candidate.childThreadId === childThreadId,
    );
    if (
      task === undefined ||
      task.result !== null ||
      task.completionDelivery?.state === "disposed" ||
      parent.thread.archivedAt !== null ||
      parent.thread.deletedAt !== null
    ) {
      return;
    }
    // A blocking delegate_task wait is still in the turn that spawned it and reports there.
    if (
      task.completionWake === "settled_only" &&
      parent.runs.some(
        (candidate) =>
          candidate.id === task.runId &&
          (candidate.status === "preparing" ||
            candidate.status === "starting" ||
            candidate.status === "running"),
      )
    ) {
      return;
    }
    const result = yield* projections.getThreadRecords(
      childThreadId,
      ["messages", "turnItems", "providerTurns"],
      {
        messageRoles: ["assistant"],
        messageRunIds: [run.id],
        turnItemRunIds: [run.id],
        turnItemTypes: ["assistant_message", "error"],
      },
    );
    const finalMessage = subagentResultForRun(result, run).text;
    const shown =
      finalMessage.length > FINAL_MESSAGE_MAX_LENGTH
        ? `${finalMessage.slice(0, FINAL_MESSAGE_MAX_LENGTH)}\n\n(Cut off; read the rest with t3_thread_read on ${childThreadId}.)`
        : finalMessage;
    const label = reportLabel(task.title?.trim() || task.prompt);
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:delegated-task-waiting:${task.id}:${run.id}`),
      threadId: parentThreadId,
      messageId: MessageId.make(`${messageIdPrefix(task.id)}${run.id}`),
      text: [
        `Delegated task ${task.id} ended its turn but is not done: it still waits on its own work.`,
        ...waitingOn.map((line) => `- ${line}`),
        "Its result wakes you when that work ends. If one of them looks stuck, check it with task_status, or cancel it in the child thread.",
        `Its last message:\n\n${shown}`,
      ].join("\n"),
      notification: {
        source: { kind: "delegated_task", taskIds: [task.id], childThreadId },
        outcome: "updated",
        summary: `Delegated task${label === undefined ? "" : ` "${label}"`} waits on its own tasks`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  /** The result is the newer news; a waiting note still queued behind a busy parent is dropped. */
  const dropQueuedNotes = Effect.fnUntraced(function* (parentThreadId: ThreadId, taskId: string) {
    const parent = yield* projections.getThreadRecords(parentThreadId, ["runs"], {
      runStatuses: ["queued"],
    });
    for (const run of parent.runs) {
      if (run.status !== "queued" || !run.userMessageId?.startsWith(messageIdPrefix(taskId))) {
        continue;
      }
      yield* engine.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make(`server:delegated-task-waiting-cancel:${run.id}`),
        threadId: parentThreadId,
        runId: run.id,
      });
    }
  });

  // Runs for every domain event; most return before any read.
  const handle: DelegatedTaskWaitingReactor["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      switch (event.type) {
        case "run.updated":
          if (["completed", "failed", "interrupted"].includes(event.payload.status)) {
            yield* wakeParentOf(event.threadId);
          }
          return;
        // Native background work can be reported after the run that started it ended.
        case "provider-thread.updated":
          if (backgroundWorkHoldsCompletion(event.payload.pendingBackgroundTasks ?? [])) {
            yield* wakeParentOf(event.threadId);
          }
          return;
        case "subagent.updated":
          if (event.payload.origin === "app_owned" && event.payload.result !== null) {
            yield* dropQueuedNotes(event.threadId, event.payload.id);
          }
          return;
        default:
          return;
      }
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("telling a parent its delegated task waits on its own work failed", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  const start: DelegatedTaskWaitingReactor["Service"]["start"] = () =>
    forkParked(
      Stream.runForEach(engine.streamDomainEvents, handle).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("delegated task waiting event stream failed", { cause }),
        ),
      ),
    );

  return { start, handle } satisfies DelegatedTaskWaitingReactor["Service"];
});

export const layer = Layer.effect(DelegatedTaskWaitingReactor, make);
