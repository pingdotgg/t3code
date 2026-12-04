import {
  CommandId,
  IdleOnlySkipReason,
  isSilentTriggerMessageId,
  resolveProjectProviderInstanceEnabled,
  ThreadId,
  type MessageId,
  type ModelSelection,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
  type OrchestratorMcpThreadSendInput,
  type OrchestratorMcpThreadSendSkippedResult,
  type ProjectId,
} from "@t3tools/contracts";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import type { ThreadManagementSendMode } from "../../orchestration-v2/ThreadManagementService.ts";
import type * as WorktreeSetupTracker from "../../project/WorktreeSetupTracker.ts";
import type * as ServerSettings from "../../serverSettings.ts";

/** Recorded as no receipt, so an idle-only send skips without creating a message or run. */
export class OrchestratorIdleOnlySkippedError extends Schema.TaggedError<OrchestratorIdleOnlySkippedError>()(
  "OrchestratorIdleOnlySkippedError",
  { commandId: CommandId, threadId: ThreadId, reason: IdleOnlySkipReason },
) {
  override get message(): string {
    return `Thread ${this.threadId} is not idle (${this.reason}).`;
  }
}

type MessageDispatchCommand = Extract<
  OrchestrationV2Command,
  { readonly type: "message.dispatch" }
>;

type IdleOnlyProjectionSlice = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "runs" | "turnItems" | "runtimeRequests"
>;

/** Narrow record filter carrying every item needed to evaluate `idleOnlyDispatchRefusal`. */
const IDLE_ONLY_PROJECTION_FILTER = {
  turnItemTypes: ["error", "user_message"] as const,
  turnItemStatuses: ["failed", "pending"] as const,
  runtimeRequestStatuses: ["pending"] as const,
};

const ENDED_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);

const epochMs = (iso: string | null) => {
  if (iso === null) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
};

export function validateThreadSendOptions(
  input: Pick<
    OrchestratorMcpThreadSendInput,
    "mode" | "idleOnly" | "freshContext" | "outputSchema"
  >,
): string | undefined {
  const mode = input.mode ?? "auto";
  if (input.idleOnly === true && mode !== "auto" && mode !== "queue") {
    return `idleOnly cannot be combined with mode "${mode}".`;
  }
  if (mode === "fyi" && (input.freshContext === true || input.outputSchema !== undefined)) {
    return `mode "fyi" cannot be combined with freshContext or outputSchema.`;
  }
  return undefined;
}

/** Keeps the cancel update for an unread silent steer while omitting the user-visible Stop notice. */
export function omitSilentSteerStopNotice(
  messageId: MessageId,
  events: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">>,
): ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">> {
  return isSilentTriggerMessageId(messageId) ? events.slice(0, 1) : events;
}

export function loadThreadSendTarget<E>(
  input: { readonly projectId: ProjectId; readonly threadId: ThreadId; readonly idleOnly?: true },
  getProjectThreadRecords: <K extends ProjectionStore.ProjectionRecordField>(
    target: { readonly projectId: ProjectId; readonly threadId: ThreadId },
    fields: ReadonlyArray<K>,
    filter?: ProjectionStore.ProjectionRecordFilter,
  ) => Effect.Effect<ProjectionStore.ProjectionRecords<K>, E>,
): Effect.Effect<
  {
    readonly target: ProjectionStore.ProjectionRecords<"runs" | "providerTurns">;
    readonly idleOnlyTarget: IdleOnlyProjectionSlice | undefined;
  },
  E
> {
  if (input.idleOnly === true) {
    return getProjectThreadRecords(
      input,
      ["runs", "providerTurns", "turnItems", "runtimeRequests"],
      IDLE_ONLY_PROJECTION_FILTER,
    ).pipe(Effect.map((records) => ({ target: records, idleOnlyTarget: records })));
  }
  return getProjectThreadRecords(input, ["runs", "providerTurns"]).pipe(
    Effect.map((target) => ({ target, idleOnlyTarget: undefined })),
  );
}

export function resolveThreadSendDispatchMode(
  input: { readonly idleOnly?: true },
  mode: ThreadManagementSendMode,
  dispatchMode: MessageDispatchCommand["dispatchMode"],
): {
  readonly dispatchMode: MessageDispatchCommand["dispatchMode"];
  readonly explicitQueue: boolean;
} {
  return input.idleOnly === true
    ? { dispatchMode: { type: "start_immediately" }, explicitQueue: false }
    : { dispatchMode, explicitQueue: mode === "queue" };
}

export function shouldSkipIdleOnlyWorktreeRestore(
  input: { readonly idleOnly?: true | undefined },
  target: IdleOnlyProjectionSlice,
  context: {
    readonly nowMs: number;
    readonly providerEnabled: boolean;
    readonly worktreePreparing?: boolean | undefined;
  },
): boolean {
  return (
    idleOnlyDispatchRefusal(input, target, {
      nowMs: context.nowMs,
      providerEnabled: context.providerEnabled,
      worktreePreparing: context.worktreePreparing ?? false,
    }) !== undefined
  );
}

export const shouldSkipIdleOnlyWorktreeRestoreEffect = (
  input: {
    readonly idleOnly?: true | undefined;
    readonly modelSelection?: ModelSelection | undefined;
  },
  idleOnlyTarget: IdleOnlyProjectionSlice | undefined,
  serverSettings: ServerSettings.ServerSettingsService["Service"],
): Effect.Effect<boolean> => {
  if (idleOnlyTarget === undefined) return Effect.succeed(false);
  return Effect.gen(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
    const instanceId = (input.modelSelection ?? idleOnlyTarget.thread.modelSelection).instanceId;
    return shouldSkipIdleOnlyWorktreeRestore(input, idleOnlyTarget, {
      nowMs,
      providerEnabled: resolveProjectProviderInstanceEnabled(
        settings,
        idleOnlyTarget.thread.projectId,
        instanceId,
      ),
    });
  });
};

/**
 * Orchestrator-side under-lock guard for `idleOnly: true` dispatches: skips whenever the thread
 * is busy or ineligible so no message, run, or queued turn is created.
 */
export function idleOnlyDispatchRefusal(
  command: { readonly idleOnly?: true | undefined },
  projection: IdleOnlyProjectionSlice,
  context: {
    readonly nowMs: number;
    readonly providerEnabled: boolean;
    readonly worktreePreparing: boolean;
  },
): IdleOnlySkipReason | undefined {
  if (command.idleOnly !== true) return undefined;
  if (projection.thread.deletedAt !== null) return "deleted";
  if (projection.thread.archivedAt !== null) return "archived";
  if (projection.thread.settledOverride === "settled") return "settled";
  if (
    projection.thread.snoozedUntil != null &&
    DateTime.toEpochMillis(projection.thread.snoozedUntil) > context.nowMs
  ) {
    return "snoozed";
  }
  if (projection.runs.some((run) => run.status === "queued")) return "queued_run";
  if (projection.runs.some((run) => !ENDED_RUN_STATUSES.has(run.status))) return "live_run";
  if (
    projection.turnItems.some(
      (item) =>
        item.runId !== null &&
        item.type === "user_message" &&
        item.status === "pending" &&
        (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer"),
    )
  ) {
    return "queued_run";
  }
  if (projection.runtimeRequests.some((request) => request.status === "pending")) {
    return "pending_request";
  }
  const latestRun = latestExecutedRun(projection.runs);
  if (
    (latestRun?.status === "failed" || latestRun?.status === "interrupted") &&
    latestRun.startedAt === null &&
    latestRun.workspacePreparation?.type === "worktree" &&
    projection.thread.worktreePath === null
  ) {
    return "worktree_missing";
  }
  if (context.worktreePreparing) return "worktree_preparing";
  if (!context.providerEnabled) return "provider_disabled";
  const failure =
    latestRun?.providerInstanceId === projection.thread.providerInstanceId
      ? latestRootProviderFailure(latestRun, projection.turnItems)
      : null;
  if (failure?.class === "usage_limit") {
    const resetAtMs = epochMs(failure.resetAt ?? null);
    if (resetAtMs === undefined || resetAtMs > context.nowMs) {
      return "usage_limit";
    }
  }
  return undefined;
}

function assertIdleOnlyDispatch(
  command: MessageDispatchCommand,
  projection: IdleOnlyProjectionSlice,
  context: {
    readonly nowMs: number;
    readonly providerEnabled: boolean;
    readonly worktreePreparing: boolean;
  },
): Effect.Effect<void, OrchestratorIdleOnlySkippedError> {
  const reason = idleOnlyDispatchRefusal(command, projection, context);
  if (reason === undefined) return Effect.void;
  return Effect.fail(
    new OrchestratorIdleOnlySkippedError({
      commandId: command.commandId,
      threadId: command.threadId,
      reason,
    }),
  );
}

const checkIdleOnlyCommandUnderLock = Effect.fn("threadSend.assertIdleOnlyUnderLock")(function* (
  command: MessageDispatchCommand,
  deps: {
    readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
    readonly serverSettings: ServerSettings.ServerSettingsService["Service"];
    readonly worktreeSetupTracker: WorktreeSetupTracker.WorktreeSetupTracker["Service"];
  },
) {
  const existing = yield* deps.projectionStore.findThread(command.threadId);
  if (existing === null) return;
  const records = yield* deps.projectionStore.getThreadRecords(
    command.threadId,
    ["runs", "turnItems", "runtimeRequests"],
    IDLE_ONLY_PROJECTION_FILTER,
  );
  const settings = yield* deps.serverSettings.getSettings.pipe(Effect.orDie);
  const instanceId = (command.modelSelection ?? records.thread.modelSelection).instanceId;
  yield* assertIdleOnlyDispatch(command, records, {
    nowMs: DateTime.toEpochMillis(yield* DateTime.now),
    providerEnabled: resolveProjectProviderInstanceEnabled(
      settings,
      records.thread.projectId,
      instanceId,
    ),
    worktreePreparing:
      records.thread.worktreePath === null &&
      (yield* deps.worktreeSetupTracker.workspaceIsHeld(command.threadId)),
  });
});

/**
 * Evaluates `idleOnly` under the thread lock before queue reconciliation or unread-steer requeue,
 * so a skipped probe causes zero mutations on the thread.
 */
export const assertIdleOnlyCommandUnderLock = (
  command: OrchestrationV2ServerCommand,
  deps: {
    readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
    readonly serverSettings: ServerSettings.ServerSettingsService["Service"];
    readonly worktreeSetupTracker: WorktreeSetupTracker.WorktreeSetupTracker["Service"];
  },
) =>
  command.type === "message.dispatch" && command.idleOnly === true
    ? checkIdleOnlyCommandUnderLock(command, deps)
    : Effect.void;

export const catchIdleOnlySkipped = (threadId: ThreadId, link: string) =>
  Effect.catchTags({
    OrchestratorIdleOnlySkippedError: (error: OrchestratorIdleOnlySkippedError) =>
      Effect.succeed({
        threadId,
        link,
        delivery: "skipped" as const,
        reason: error.reason,
      } satisfies OrchestratorMcpThreadSendSkippedResult),
  });
