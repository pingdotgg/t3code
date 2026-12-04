import {
  CommandId,
  silentTriggerMessageId,
  ThreadId,
  type MessageId,
  type OrchestrationV2Actor,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestratorMcpThreadSendInput,
  type OrchestratorMcpThreadSendSkippedResult,
  type ProjectId,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** Recorded as no receipt, so an idle-only send skips without creating a message or run. */
export class OrchestratorIdleOnlySkippedError extends Schema.TaggedError<OrchestratorIdleOnlySkippedError>()(
  "OrchestratorIdleOnlySkippedError",
  { commandId: CommandId, threadId: ThreadId, reason: Schema.String },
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
export const IDLE_ONLY_PROJECTION_FILTER = {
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

export type IdleOnlySkipReason =
  | "deleted"
  | "archived"
  | "settled"
  | "snoozed"
  | "queued_run"
  | "live_run"
  | "pending_request"
  | "worktree_missing"
  | "worktree_preparing"
  | "provider_disabled"
  | "usage_limit";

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

export function resolveThreadSendDispatchOptions(
  input: Pick<OrchestratorMcpThreadSendInput, "idleOnly" | "silent">,
  baseMessageId: MessageId,
): {
  readonly messageId: MessageId;
  readonly createdBy: OrchestrationV2Actor;
  readonly idleOnly?: true;
} {
  const silent = input.silent === true;
  return {
    messageId: silent ? silentTriggerMessageId(baseMessageId) : baseMessageId,
    createdBy: "agent",
    ...(input.idleOnly === true ? { idleOnly: true as const } : {}),
  };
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

/**
 * Evaluates `idleOnly` under the thread lock before queue reconciliation or unread-steer requeue,
 * so a skipped probe causes zero mutations on the thread.
 */
export const assertIdleOnlyCommandUnderLock = Effect.fn("threadSend.assertIdleOnlyUnderLock")(
  function* <E>(input: {
    readonly command: MessageDispatchCommand;
    readonly findThread: (threadId: ThreadId) => Effect.Effect<OrchestrationV2AppThread | null, E>;
    readonly getRecords: (threadId: ThreadId) => Effect.Effect<IdleOnlyProjectionSlice, E>;
    readonly isProviderEnabled: (
      projectId: ProjectId,
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<boolean>;
    readonly isWorktreeHeld: (threadId: ThreadId) => Effect.Effect<boolean>;
  }) {
    const { command } = input;
    if (command.idleOnly !== true) return;
    const existing = yield* input.findThread(command.threadId);
    if (existing === null) return;
    const records = yield* input.getRecords(command.threadId);
    const instanceId = (command.modelSelection ?? records.thread.modelSelection).instanceId;
    yield* assertIdleOnlyDispatch(command, records, {
      nowMs: DateTime.toEpochMillis(yield* DateTime.now),
      providerEnabled: yield* input.isProviderEnabled(records.thread.projectId, instanceId),
      worktreePreparing:
        records.thread.worktreePath === null && (yield* input.isWorktreeHeld(command.threadId)),
    });
  },
);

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
