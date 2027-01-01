import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";
import * as BunnyService from "./BunnyService.ts";

/** Watches OrchestrationV2 events for Bunny workers: urgent gates, batched questions, completion wakes. */
export class BunnyReactor extends Context.Service<
  BunnyReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/bunny/BunnyReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const bunny = yield* BunnyService.BunnyService;

  const wakeChief = Effect.fnUntraced(function* (input: {
    readonly key: string;
    readonly text: string;
  }) {
    const mainThreadId = yield* bunny.getMainThreadId();
    if (mainThreadId === null) return;
    const reminder = yield* bunny.buildChiefTurnReminder(mainThreadId);
    const fullText = reminder ? `${reminder}\n\n${input.text}` : input.text;
    yield* engine
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`bunny:wake:${input.key}`),
        threadId: mainThreadId,
        messageId: MessageId.make(`msg:bunny-wake:${input.key}`),
        text: fullText,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("BunnyReactor failed to wake Bunny Chief", { cause }),
        ),
      );
  });

  const handle: BunnyReactor["Service"]["handle"] = Effect.fnUntraced(function* (event) {
    if (event.type === "runtime-request.updated") {
      const request = event.payload;
      const role = yield* bunny.roleOfThread(event.threadId);
      if (role !== "worker") return;

      if (request.status !== "pending") {
        yield* bunny.resolveInboxByRuntimeRequest(request.id).pipe(Effect.ignore);
        const task = yield* bunny
          .findTaskByWorkerThread(event.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (task !== null && task.status === "blocked_gate") {
          yield* bunny.updateTaskStatus({ taskId: task.id, status: "running" }).pipe(Effect.ignore);
        }
        return;
      }

      const task = yield* bunny
        .findTaskByWorkerThread(event.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (task === null) return;

      const isUrgentGate = request.kind !== "user_input";
      const summary = isUrgentGate
        ? `Permission gate on "${task.title}"`
        : `Clarification question from "${task.title}"`;
      const detail =
        request.kind === "user_input"
          ? "Worker asked a non-blocking question. Review in Bunny's next consolidated update or open the worker thread."
          : `Worker requested ${request.kind} approval before continuing.`;

      yield* bunny
        .recordInboxItem({
          taskId: task.id,
          workerThreadId: event.threadId,
          severity: isUrgentGate ? "urgent_gate" : "batched_question",
          runtimeRequestId: request.id,
          summary,
          detail,
        })
        .pipe(Effect.ignore);

      if (isUrgentGate) {
        yield* bunny
          .updateTaskStatus({
            taskId: task.id,
            status: "blocked_gate",
            latestSummary: summary,
          })
          .pipe(Effect.ignore);
      }
      return;
    }

    if (event.type === "run.updated") {
      const run = event.payload;
      if (run.status !== "completed" && run.status !== "failed") return;
      const role = yield* bunny.roleOfThread(event.threadId);
      if (role !== "worker") return;

      const task = yield* bunny
        .findTaskByWorkerThread(event.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (task === null) return;

      // Ignore runs after user already claimed or cancelled the task.
      if (task.status === "claimed" || task.status === "cancelled") return;

      const nextStatus = run.status === "completed" ? "completed_pending_review" : "failed";
      yield* bunny
        .updateTaskStatus({
          taskId: task.id,
          status: nextStatus,
          latestSummary:
            run.status === "completed"
              ? "Worker completed; awaiting Bunny Chief inspection."
              : "Worker run failed; check logs or alert user.",
        })
        .pipe(Effect.ignore);

      if (run.status === "failed") {
        yield* bunny
          .recordInboxItem({
            taskId: task.id,
            workerThreadId: event.threadId,
            severity: "stall_alert",
            runtimeRequestId: null,
            summary: `Worker failed on "${task.title}"`,
            detail: "Inspect the worker output and decide whether to retry, rework, or escalate.",
          })
          .pipe(Effect.ignore);
      }

      // Release concurrency slot and start next queued task if any.
      yield* bunny.drainQueuedTasks().pipe(Effect.ignore);

      yield* wakeChief({
        key: `${task.id}:${run.id}:${run.status}`,
        text:
          run.status === "completed"
            ? `Worker task ${task.id} ("${task.title}") finished its run. Call bunny_task_inspect({ taskId: "${task.id}" }) to verify its output and changed files against acceptance criteria. If verified, call bunny_claim_submit so the user can claim it into /library; if gaps remain, call bunny_task_send with targeted rework instructions.`
            : `Worker task ${task.id} ("${task.title}") failed. Call bunny_task_inspect({ taskId: "${task.id}" }) to diagnose the failure, retry/rework if straightforward, or concisely alert the user.`,
      });
    }
  });

  const start: BunnyReactor["Service"]["start"] = Effect.fn("BunnyReactor.start")(function* () {
    yield* forkParked(
      Stream.runForEach(engine.streamReactorEvents("lifecycle"), (event) =>
        handle(event).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("BunnyReactor event handler failed", {
              eventType: event.type,
              threadId: event.threadId,
              cause,
            }),
          ),
        ),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("BunnyReactor lifecycle stream failed", { cause }),
        ),
      ),
    );
  });

  return BunnyReactor.of({ start, handle });
});

export const layer = Layer.effect(BunnyReactor, make);
