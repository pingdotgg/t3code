import {
  ContextTransferId,
  ModelSelection,
  OrchestrationV2Actor,
  OrchestrationV2AppThread,
  OrchestrationV2ContextSourcePoint,
  OrchestrationV2ContextTransfer,
  OrchestrationV2CreationSource,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurnTokenUsage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  sideChatContextThreadId,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadGroup,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export interface ThreadForkPlanV2 {
  readonly targetThread: OrchestrationV2AppThread;
  readonly transfer: OrchestrationV2ContextTransfer;
}

export class ThreadForkPlanError extends Schema.TaggedError<
  ThreadForkPlanError,
  { readonly brand: unique symbol }
>()("ThreadForkPlanError", {
  sourceThreadId: ThreadId,
  targetThreadId: ThreadId,
  cause: Schema.optional(Schema.Defect()),
}) {}

/** waiting means provider-finished with checkpoint capture pending. */
export function isForkableSourceRunStatus(status: OrchestrationV2Run["status"]): boolean {
  return (
    status === "completed" ||
    status === "waiting" ||
    status === "failed" ||
    status === "interrupted" ||
    status === "cancelled"
  );
}

export function forkableSourceRunStatusError(
  run: Pick<OrchestrationV2Run, "id" | "status">,
): string {
  return `Fork source run ${run.id} is ${run.status}; in-progress and rolled-back runs cannot be forked.`;
}

export interface ThreadForkServiceV2Shape {
  readonly plan: (input: {
    readonly sourceProjection: Pick<OrchestrationV2ThreadProjection, "thread">;
    /** Current thread whose checkout/settings an inherited-message fork stays in. */
    readonly workspaceProjection?: Pick<OrchestrationV2ThreadProjection, "thread">;
    /** True when `workspaceProjection` inherits `sourceProjection` through `forkedFrom.threadId`. */
    readonly workspaceInheritsSource?: boolean;
    /** Null only for a side chat whose parent has no stable run yet. */
    readonly sourceRun: OrchestrationV2Run | null;
    readonly sourceProviderThread: OrchestrationV2ProviderThread | undefined;
    readonly sourceTokenUsage?: OrchestrationV2ProviderTurnTokenUsage | undefined;
    readonly canonicalSourcePoint: OrchestrationV2ContextSourcePoint;
    readonly transferId: ContextTransferId;
    readonly targetThreadId: ThreadId;
    readonly title?: string;
    readonly sideChat?: boolean;
    readonly isolateWorkspace?: boolean;
    readonly modelSelection?: ModelSelection;
    readonly runtimeMode?: RuntimeMode;
    readonly interactionMode?: ProviderInteractionMode;
    /** The group the fork joins: its source's, or one made for both. Not for a side chat. */
    readonly group?: ThreadGroup;
    readonly createdBy: OrchestrationV2Actor;
    readonly creationSource: OrchestrationV2CreationSource;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<ThreadForkPlanV2, ThreadForkPlanError>;
}

export class ThreadForkServiceV2 extends Context.Service<
  ThreadForkServiceV2,
  ThreadForkServiceV2Shape
>()("t3/orchestration-v2/ThreadForkService/ThreadForkServiceV2") {}

export const layer: Layer.Layer<ThreadForkServiceV2> = Layer.succeed(
  ThreadForkServiceV2,
  ThreadForkServiceV2.of({
    plan: Effect.fn("ThreadForkService.plan")(function* (input) {
      const { sourceRun } = input;
      const sourceLineage = input.sourceProjection.thread.lineage;
      // A task a linked environment delegated here is a subagent of a remote thread.
      if (
        input.sideChat &&
        (sourceLineage.sideChat ||
          sourceLineage.relationshipToParent === "subagent" ||
          input.sourceProjection.thread.delegatedFrom !== undefined)
      ) {
        return yield* new ThreadForkPlanError({
          sourceThreadId: input.sourceProjection.thread.id,
          targetThreadId: input.targetThreadId,
          cause: sourceLineage.sideChat
            ? "A side chat cannot start another side chat."
            : "A subagent cannot start a side chat.",
        });
      }
      if (sourceRun !== null && !isForkableSourceRunStatus(sourceRun.status)) {
        return yield* new ThreadForkPlanError({
          sourceThreadId: input.sourceProjection.thread.id,
          targetThreadId: input.targetThreadId,
          cause: forkableSourceRunStatusError(sourceRun),
        });
      }
      const workspaceThread = input.workspaceProjection?.thread ?? input.sourceProjection.thread;
      if (
        input.workspaceProjection !== undefined &&
        workspaceThread.id !== input.sourceProjection.thread.id &&
        input.workspaceInheritsSource !== true
      ) {
        return yield* new ThreadForkPlanError({
          sourceThreadId: input.sourceProjection.thread.id,
          targetThreadId: input.targetThreadId,
          cause: "Workspace thread must inherit from the fork source thread.",
        });
      }
      if (workspaceThread.projectId !== input.sourceProjection.thread.projectId) {
        return yield* new ThreadForkPlanError({
          sourceThreadId: input.sourceProjection.thread.id,
          targetThreadId: input.targetThreadId,
          cause: "Workspace thread must belong to the same project as the fork source.",
        });
      }
      const workspaceLineage = workspaceThread.lineage;
      // The remote parent delegated the source thread, not its forks.
      // Nor is a fork a step of the run its source was one of, or part of its move.
      const {
        delegatedFrom: _delegatedFrom,
        workflowRun: _workflowRun,
        handoff: _handoff,
        // A side chat or a hidden fork joins no group, and no fork does while Thread groups is off.
        group: _group,
        ...inherited
      } = workspaceThread;
      const contextThreadId = input.sideChat ? null : sideChatContextThreadId(sourceLineage);
      const modelSelection = input.modelSelection ?? inherited.modelSelection;
      const targetThread: OrchestrationV2AppThread = {
        ...inherited,
        providerInstanceId: modelSelection.instanceId,
        modelSelection,
        runtimeMode: input.runtimeMode ?? inherited.runtimeMode,
        interactionMode: input.interactionMode ?? inherited.interactionMode,
        ...(input.isolateWorkspace
          ? { workspace: undefined, branch: null, worktreePath: null }
          : {}),
        ...(input.group === undefined ? {} : { group: input.group }),
        // PR context follows the conversation; watching remains the source thread's responsibility.
        pullRequests: workspaceThread.pullRequests?.map(({ watch: _watch, ...link }) => link),
        createdBy: input.createdBy,
        creationSource: input.creationSource,
        id: input.targetThreadId,
        title: input.title ?? `${workspaceThread.title} fork`,
        // The source's title job and rename stay with the source thread.
        titleRegeneration: null,
        titleRenamed: false,
        activeProviderThreadId: null,
        lineage: {
          parentThreadId: workspaceThread.id,
          relationshipToParent: "fork",
          rootThreadId: workspaceLineage.rootThreadId,
          ...(input.sideChat ? { sideChat: true } : {}),
          ...(contextThreadId === null ? {} : { sideChatContextThreadId: contextThreadId }),
          ...(workspaceLineage.readOnlyWorkspace && !input.isolateWorkspace
            ? { readOnlyWorkspace: true }
            : {}),
          ...(input.isolateWorkspace || workspaceLineage.isolatedWorkspace
            ? { isolatedWorkspace: true }
            : {}),
        },
        forkedFrom:
          sourceRun === null
            ? null
            : { type: "run", threadId: input.sourceProjection.thread.id, runId: sourceRun.id },
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        snoozedUntil: null,
        snoozedAt: null,
        lastSnoozeWakeAt: null,
        pinnedAt: null,
        pinOrderKey: null,
        activeOrderKey: null,
        activeOrderAt: null,
        autoSettleDisabledAt: null,
        // A guest link belongs to the thread it was made for.
        guestShare: null,
        lastVisitedAt: null,
        // A fork is a new thread; it does not inherit how often the source was opened.
        opens: null,
        deletedAt: null,
      };
      const transfer: OrchestrationV2ContextTransfer = {
        id: input.transferId,
        type: "fork",
        sourceThreadId: input.sourceProjection.thread.id,
        targetThreadId: input.targetThreadId,
        sourcePoint: input.canonicalSourcePoint,
        basePoint: null,
        sourceProviderInstanceId:
          sourceRun?.providerInstanceId ?? input.sourceProjection.thread.providerInstanceId,
        // Only native forks retain this context; portable handoffs rebuild it.
        sourceTokenUsage:
          (sourceRun?.status === "completed" || sourceRun?.status === "waiting") &&
          input.sourceProviderThread?.nativeThreadRef?.strength === "strong"
            ? input.sourceTokenUsage
            : undefined,
        targetProviderInstanceId: null,
        targetRunId: null,
        status: "pending",
        resolution: null,
        createdBy: input.createdBy,
        error:
          input.sourceProviderThread?.nativeThreadRef?.strength === "strong"
            ? null
            : "Source provider thread does not expose a strong native thread ref.",
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
        consumedAt: null,
      };
      return { targetThread, transfer };
    }),
  }),
);
