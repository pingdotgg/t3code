import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { reportLabel } from "@t3tools/provider-core/server/notification";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ProjectService from "../project/ProjectService.ts";
import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const APPROVAL_REQUEST_KINDS = new Set([
  "command",
  "file-change",
  "file-read",
  "permission",
  "mcp-elicitation",
]);

function isNeedsYouRequestKind(kind: string): boolean {
  return kind === "user_input" || APPROVAL_REQUEST_KINDS.has(kind);
}

const MAX_ROLLUP_DETAIL_CHARS = 280;

function clipDetail(text: string | undefined): string | undefined {
  const normalized = text?.replace(/\s+/g, " ").trim();
  if (!normalized) return undefined;
  if (normalized.length <= MAX_ROLLUP_DETAIL_CHARS) return normalized;
  return `${normalized.slice(0, MAX_ROLLUP_DETAIL_CHARS - 1)}…`;
}

/**
 * Records concise main-chat roll-ups when non-delegated Studio threads (such as
 * threads opened directly from the Threads panel or scheduled Studio runs)
 * finish or need user input, so the main coordinator sees what happened on its
 * next turn without duplicating delegate_task wakes.
 */
export class StudioRollupReactor extends Context.Service<
  StudioRollupReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/StudioRollupReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;

  const resolveStudioMainThreadId = Effect.fnUntraced(function* (threadId: ThreadId) {
    const thread = yield* projections.findThread(threadId);
    if (
      thread === null ||
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      thread.lineage.relationshipToParent === "subagent"
    ) {
      return null;
    }
    const maybeProject = yield* projects
      .getById(thread.projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (
      Option.isNone(maybeProject) ||
      maybeProject.value.deletedAt !== null ||
      maybeProject.value.studioMainThreadId == null ||
      maybeProject.value.studioMainThreadId === thread.id
    ) {
      return null;
    }
    const mainThread = yield* projections.findThread(maybeProject.value.studioMainThreadId);
    if (mainThread === null || mainThread.archivedAt !== null || mainThread.deletedAt !== null) {
      return null;
    }
    return {
      thread,
      mainThreadId: maybeProject.value.studioMainThreadId,
    } as const;
  });

  const handle: StudioRollupReactor["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      if (event.type === "run.updated") {
        const status = event.payload.status;
        if (status !== "completed" && status !== "failed") return;
        if (event.payload.delegatedTaskId !== undefined) return;
        const resolved = yield* resolveStudioMainThreadId(event.threadId);
        if (resolved === null) return;

        const records = yield* projections.getThreadRecords(resolved.thread.id, ["messages"], {
          messageRunIds: [event.payload.id],
        });
        const isScheduled = records.messages.some(
          (message) => message.role === "user" && message.scheduledTaskId !== undefined,
        );
        const lastAssistant = records.messages.findLast((message) => message.role === "assistant");
        const failedError =
          status === "failed"
            ? yield* projections
                .getThreadShell(resolved.thread.id)
                .pipe(Effect.map((shell) => shell?.lastError ?? undefined))
            : undefined;
        const detail =
          status === "failed"
            ? clipDetail(failedError ?? lastAssistant?.text)
            : clipDetail(lastAssistant?.text);
        const label = reportLabel(resolved.thread.title) ?? resolved.thread.title;
        const subject = isScheduled ? `Scheduled task "${label}"` : `Studio thread "${label}"`;
        const summary = status === "completed" ? `${subject} finished` : `${subject} failed`;

        yield* engine.dispatch({
          type: "thread.notification.record",
          commandId: CommandId.make(`server:studio-rollup:run:${event.payload.id}:${status}`),
          threadId: resolved.mainThreadId,
          notification: {
            source: { kind: "subagent", childThreadId: resolved.thread.id },
            sourceRunId: event.payload.id,
            outcome: status,
            summary,
            ...(detail !== undefined ? { detail } : {}),
          },
        });
        return;
      }

      if (event.type === "runtime-request.updated") {
        if (event.payload.status !== "pending" || !isNeedsYouRequestKind(event.payload.kind)) {
          return;
        }
        const resolved = yield* resolveStudioMainThreadId(event.threadId);
        if (resolved === null) return;

        const label = reportLabel(resolved.thread.title) ?? resolved.thread.title;
        const need = event.payload.kind === "user_input" ? "input" : "approval";
        yield* engine.dispatch({
          type: "thread.notification.record",
          commandId: CommandId.make(`server:studio-rollup:request:${event.payload.id}`),
          threadId: resolved.mainThreadId,
          notification: {
            source: { kind: "subagent", childThreadId: resolved.thread.id },
            outcome: "updated",
            summary: `Studio thread "${label}" needs your ${need}`,
          },
        });
      }
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("recording a Studio main-chat roll-up failed", {
            threadId: event.threadId,
            eventType: event.type,
            cause,
          }),
        ),
      ),
  );

  const mainThreadOf = (event: OrchestrationV2DomainEvent) => {
    if (
      (event.type === "run.updated" &&
        (event.payload.status === "completed" || event.payload.status === "failed") &&
        event.payload.delegatedTaskId === undefined) ||
      (event.type === "runtime-request.updated" &&
        event.payload.status === "pending" &&
        isNeedsYouRequestKind(event.payload.kind))
    ) {
      return resolveStudioMainThreadId(event.threadId).pipe(
        Effect.map((resolved) => resolved?.mainThreadId ?? null),
      );
    }
    return Effect.succeed(null);
  };

  const start: StudioRollupReactor["Service"]["start"] = Effect.fn("StudioRollupReactor.start")(
    function* () {
      const studioReactions = yield* KeyedLock.makeRunner<ThreadId>();
      yield* forkParked(
        Stream.runForEach(engine.streamDomainEvents, (event) =>
          mainThreadOf(event).pipe(
            Effect.flatMap((mainThreadId) =>
              mainThreadId === null
                ? Effect.void
                : studioReactions.run(mainThreadId, handle(event)),
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning("resolving Studio main thread for roll-up failed", {
                threadId: event.threadId,
                cause,
              }),
            ),
          ),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Studio roll-up event stream failed", { cause }),
          ),
        ),
      );
    },
  );

  return { start, handle } satisfies StudioRollupReactor["Service"];
});

export const layer = Layer.effect(StudioRollupReactor, make);
