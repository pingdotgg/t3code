import {
  CommandId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Subagent,
  type ThreadId,
} from "@t3tools/contracts";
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

/** Tells an owner when its delegated task's message is held in the child's queue. */
export class DelegatedTaskHoldReactor extends Context.Service<
  DelegatedTaskHoldReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/DelegatedTaskHoldReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  // One notice per held run, whatever else updates the task (a replayed command is a no-op).
  // The orchestrator cancels a queued notice once its run is released, so a cancelled notice
  // means this is a later hold of the same run, which gets a notice of its own.
  const noticeKey = Effect.fnUntraced(function* (ownerThreadId: ThreadId, base: string) {
    for (let hold = 1; ; hold++) {
      const key = hold === 1 ? base : `${base}:${hold}`;
      const { messages } = yield* projections.getThreadRecords(ownerThreadId, ["messages"], {
        messageIds: [MessageId.make(`message:delegated-task-held:${key}`)],
      });
      const runId = messages[0]?.runId;
      if (runId === undefined || runId === null) return key;
      const { runs } = yield* projections.getThreadRecords(ownerThreadId, ["runs"], {
        runIds: [runId],
      });
      if (runs[0]?.status !== "cancelled") return key;
    }
  });

  const wakeOwner = Effect.fn("DelegatedTaskHoldReactor.wakeOwner")(function* (
    task: OrchestrationV2Subagent,
  ) {
    const childThreadId = task.childThreadId;
    if (childThreadId === null) return;
    const { runs } = yield* projections.getThreadRecords(childThreadId, ["runs"], {
      runStatuses: ["queued"],
    });
    const held = runs.find((run) => run.delegatedTaskId === task.id && run.queueHeld === true);
    if (held === undefined) return;
    const owner = yield* projections.getThread(task.threadId);
    if (owner.archivedAt !== null || owner.deletedAt !== null) return;
    const key = yield* noticeKey(task.threadId, `${task.id}:${held.id}`);
    const label = reportLabel(task.title?.trim() || task.prompt);
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:delegated-task-held:${key}`),
      threadId: task.threadId,
      messageId: MessageId.make(`message:delegated-task-held:${key}`),
      text: `Delegated task ${task.id} has not run: its message is held in the queue of thread ${childThreadId}. T3 holds a thread's queue when the thread is stopped (task_cancel on another of its tasks stops it too) or its provider fails. A person's message or Resume in that thread releases it. You can release it too: a t3_thread_send to that thread starts a turn ahead of the hold when the thread is idle (use mode "restart" while it still has a running turn), and once that turn completes, the held messages sent by agents follow. If the task is no longer needed, cancel it with task_cancel; otherwise release it or tell the user it is waiting.`,
      notification: {
        source: { kind: "delegated_task", taskIds: [task.id], childThreadId },
        outcome: "updated",
        summary: `Delegated task${label === undefined ? "" : ` "${label}"`} is held`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  // Untraced: it runs for every subagent update; only wakeOwner, which does I/O, gets a span.
  const handle: DelegatedTaskHoldReactor["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      if (event.type !== "subagent.updated") return;
      const task = event.payload;
      if (
        task.origin !== "app_owned" ||
        task.status !== "idle" ||
        task.result !== null ||
        task.completionDelivery?.state === "disposed"
      )
        return;
      yield* wakeOwner(task);
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("telling the owner of a held delegated task failed", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  const start: DelegatedTaskHoldReactor["Service"]["start"] = Effect.fn(
    "DelegatedTaskHoldReactor.start",
  )(function* () {
    // Keyed by owner, so a busy owner's lock delays only its own wakes.
    const ownerReactions = yield* KeyedLock.makeRunner<ThreadId>();
    // Read from before activation: startup recovery can hold a delegated run before then.
    const events = yield* engine.domainEventsFromNow.pipe(Effect.orDie);
    yield* forkParked(
      Stream.runForEach(events, (event) =>
        event.type === "subagent.updated"
          ? ownerReactions.run(event.payload.threadId, handle(event))
          : Effect.void,
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("delegated task hold event stream failed", { cause }),
        ),
      ),
    );
  });

  return { start, handle } satisfies DelegatedTaskHoldReactor["Service"];
});

export const layer = Layer.effect(DelegatedTaskHoldReactor, make);
