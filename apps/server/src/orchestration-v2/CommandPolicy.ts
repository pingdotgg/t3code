import {
  type ChatAttachment,
  CommandId,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  OrchestrationV2ProviderCapabilities,
  type OrchestrationV2GoalCommand,
  type OrchestrationV2ProviderGoalStatus,
  type OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  ProviderInstanceId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export const SteeringExecutionPolicyV2 = Schema.Literals(["active_steering", "interrupt_restart"]);
export type SteeringExecutionPolicyV2 = typeof SteeringExecutionPolicyV2.Type;

export const ForkExecutionPolicyV2 = Schema.Literals(["native_fork", "portable_context"]);
export type ForkExecutionPolicyV2 = typeof ForkExecutionPolicyV2.Type;

export const CommandPolicyCapability = Schema.Literals([
  "queued_messages",
  "active_steering",
  "interrupt",
  "interrupt_restart_steering",
  "native_fork",
  "fork_from_turn",
  "rollback",
  "rollback_snapshot",
  "context_handoff",
  "strong_terminal_status",
]);
export type CommandPolicyCapability = typeof CommandPolicyCapability.Type;

export class CommandPolicyCapabilityUnsupportedError extends Schema.TaggedError<CommandPolicyCapabilityUnsupportedError>()(
  "CommandPolicyCapabilityUnsupportedError",
  {
    commandId: CommandId,
    threadId: ThreadId,
    providerInstanceId: ProviderInstanceId,
    capability: CommandPolicyCapability,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `${this.providerInstanceId} cannot satisfy ${this.capability} for command ${this.commandId}: ${this.detail}`;
  }
}

export const CommandPolicyV2Error = Schema.Union([CommandPolicyCapabilityUnsupportedError]);
export type CommandPolicyV2Error = typeof CommandPolicyV2Error.Type;

type MessageDispatchMode = Extract<
  OrchestrationV2Command,
  { readonly type: "message.dispatch" }
>["dispatchMode"];

/**
 * A message that signs a provider account out at turn start, as `providerAuthLogout` does.
 * With attachments the same text is an ordinary prompt.
 */
export function isProviderSignOutPrompt(message: {
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
}): boolean {
  return message.attachments.length === 0 && message.text.trim().toLowerCase() === "/logout";
}

export function isNativeMaintenanceCommand(message: {
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?: import("@t3tools/contracts").OrchestrationMessageContext | undefined;
}): boolean {
  return (
    message.attachments.length === 0 &&
    ["/compact", "/logout"].includes(message.text.trim().toLowerCase())
  );
}

/**
 * A goal command sent into active work stops that work when it starts or
 * replaces goal work, or ends a goal that is driving the run.
 */
export function goalCommandStopsActiveRun(
  command: OrchestrationV2GoalCommand,
  goalStatus: OrchestrationV2ProviderGoalStatus | null,
): boolean {
  switch (command.type) {
    case "set":
    case "resume":
      return true;
    case "clear":
    case "pause":
      return goalStatus === "active";
    case "show":
      return false;
  }
}

export function isAutomaticWakeMessage(
  message:
    | Pick<
        OrchestrationV2ConversationMessage,
        "notification" | "delegatedCompletion" | "scheduledTaskId"
      >
    | undefined,
): boolean {
  return (
    message !== undefined &&
    (message.notification !== undefined ||
      message.delegatedCompletion !== undefined ||
      message.scheduledTaskId !== undefined)
  );
}

function isPendingHumanRuntimeRequest(
  request: Pick<
    OrchestrationV2ThreadProjection["runtimeRequests"][number],
    "kind" | "status" | "responseCapability"
  >,
): boolean {
  return (
    request.status === "pending" &&
    request.kind !== "dynamic_tool_call" &&
    request.kind !== "auth_refresh" &&
    request.responseCapability.type !== "message"
  );
}

/** Whether `runId` is blocked waiting on a human approval, question, or secret request. */
export function hasPendingHumanRuntimeRequest(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "runs" | "nodes" | "providerTurns" | "runtimeRequests" | "turnItems"
  >,
  runId: RunId,
): boolean {
  const target = projection.runs.find((run) => run.id === runId);
  const nodes = projection.nodes ?? [];
  const providerTurns = projection.providerTurns ?? [];
  const hasRuntimeRequest = (projection.runtimeRequests ?? []).some((request) => {
    if (!isPendingHumanRuntimeRequest(request)) return false;
    const node = nodes.find((candidate) => candidate.id === request.nodeId);
    if (node !== undefined && node.runId !== null && node.runId !== runId) {
      const onTargetAttempt =
        request.providerTurnId !== null &&
        target?.activeAttemptId != null &&
        providerTurns.some(
          (turn) =>
            turn.id === request.providerTurnId && turn.runAttemptId === target.activeAttemptId,
        );
      if (!onTargetAttempt) return false;
    }
    return true;
  });
  if (hasRuntimeRequest) return true;
  return (projection.turnItems ?? []).some(
    (item) =>
      item.type === "secret_request" && item.runId === runId && item.secretStatus === "pending",
  );
}

export function resolveMessageDispatch(
  projection: OrchestrationV2ThreadProjection,
  message: Pick<
    Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
    | "dispatchMode"
    | "deliveryIntent"
    | "text"
    | "attachments"
    | "notification"
    | "delegatedCompletion"
    | "scheduledTaskId"
  >,
): MessageDispatchMode {
  const mode = resolveMessageDispatchIntent(
    projection,
    message.dispatchMode,
    message.deliveryIntent,
  );
  if (mode.type !== "steer_active") return mode;
  // A provider runs a steered command in place of the turn's task, so commands wait.
  if (isSlashCommand(message)) return { type: "queue_after_active" };
  // Steering a turn waiting on human input can cancel the open prompt (e.g. Antigravity ask_question).
  if (
    isAutomaticWakeMessage(message) &&
    hasPendingHumanRuntimeRequest(projection, mode.targetRunId)
  ) {
    return { type: "queue_after_active" };
  }
  return mode;
}

/** How a message joins active work when it is free to steer. */
export function resolveMessageDispatchIntent(
  projection: OrchestrationV2ThreadProjection,
  requestedMode: MessageDispatchMode,
  deliveryIntent?: "auto" | "steer" | "restart",
): MessageDispatchMode {
  const mode = resolveDeliveryIntent(projection, requestedMode, deliveryIntent);
  if (mode.type !== "steer_active") return mode;
  // Compaction and sign-out cannot accept steers; queue follow-ups.
  const target = projection.runs.find((run) => run.id === mode.targetRunId);
  const targetMessage = projection.messages.find((message) => message.id === target?.userMessageId);
  if (targetMessage !== undefined && isNativeMaintenanceCommand(targetMessage)) {
    return { type: "queue_after_active" };
  }
  // A provider that can neither steer nor restart its turn takes the message after the turn.
  const turns =
    target === undefined || !isActiveRun(target)
      ? undefined
      : providerTurnCapabilities(projection, target);
  return turns !== undefined && !turns.supportsActiveSteering && providerSwitchWaitsForTurn(turns)
    ? { type: "queue_after_active" }
    : mode;
}

/** A run that still owns the thread's provider turn. */
export function isActiveRun(run: OrchestrationV2Run): boolean {
  return (
    run.status === "preparing" ||
    run.status === "starting" ||
    run.status === "running" ||
    run.status === "waiting"
  );
}

/**
 * Providers that key forks on native turn ids can only fork a busy source from a turn with one;
 * a synthetic or missing boundary would fork the live conversation, including the running turn.
 */
export function canForkBusySourceNatively(
  capabilities: OrchestrationV2ProviderCapabilities,
  hasNativeTurnBoundary: boolean,
): boolean {
  return (
    capabilities.threads.canForkWhileSourceRunning === true &&
    (hasNativeTurnBoundary || !capabilities.turns.exposesNativeTurnId)
  );
}

/** The run a follow-up to a finished child binds to: the latest active one, else the last that ran. */
export function followUpOwnerRun(
  runs: ReadonlyArray<OrchestrationV2Run>,
): OrchestrationV2Run | null {
  return (
    runs.filter(isActiveRun).toSorted((a, b) => b.ordinal - a.ordinal)[0] ?? latestExecutedRun(runs)
  );
}

/** A provider that cannot restart its turn for new input runs a provider switch after the turn. */
export function providerSwitchWaitsForTurn(
  turns: OrchestrationV2ProviderCapabilities["turns"],
): boolean {
  return (
    turns.supportsQueuedMessages &&
    !(turns.supportsInterrupt && turns.supportsSteeringByInterruptRestart)
  );
}

export function providerTurnCapabilities(
  projection: OrchestrationV2ThreadProjection,
  run: OrchestrationV2Run,
) {
  const providerThread = projection.providerThreads.find(
    (candidate) => candidate.id === run.providerThreadId,
  );
  const providerSession =
    providerThread?.providerSessionId == null
      ? undefined
      : projection.providerSessions.find(
          (candidate) => candidate.id === providerThread.providerSessionId,
        );
  return providerSession?.capabilities.turns;
}

function resolveDeliveryIntent(
  projection: OrchestrationV2ThreadProjection,
  requestedMode: MessageDispatchMode,
  deliveryIntent?: "auto" | "steer" | "restart",
): MessageDispatchMode {
  if (deliveryIntent === undefined) return requestedMode;

  const activeRun = projection.runs.findLast(isActiveRun);
  if (activeRun === undefined) return { type: "start_immediately" };
  if (deliveryIntent === "steer") {
    return { type: "steer_active", targetRunId: activeRun.id };
  }
  if (deliveryIntent === "restart") {
    return { type: "restart_active", targetRunId: activeRun.id };
  }
  // A run can be active before its provider turn starts or after it finishes.
  // Queue automatic input in those gaps so steering cannot reject the message.
  if (
    activeRun.status === "preparing" ||
    activeRun.status === "starting" ||
    !projection.providerTurns.some(
      (turn) => turn.runAttemptId === activeRun.activeAttemptId && turn.status === "running",
    )
  ) {
    return { type: "queue_after_active" };
  }

  const capabilities = providerTurnCapabilities(projection, activeRun);
  if (capabilities?.supportsActiveSteering === true) {
    return { type: "steer_active", targetRunId: activeRun.id };
  }
  if (capabilities?.supportsQueuedMessages === true) {
    return { type: "queue_after_active" };
  }
  if (capabilities?.supportsSteeringByInterruptRestart === true) {
    return { type: "restart_active", targetRunId: activeRun.id };
  }
  return { type: "queue_after_active" };
}

interface CapabilityCheckInput {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly capabilities: OrchestrationV2ProviderCapabilities;
}

export interface CommandPolicyV2Shape {
  readonly ensureQueuedMessages: (
    input: CapabilityCheckInput,
  ) => Effect.Effect<void, CommandPolicyV2Error>;
  readonly decideSteeringExecution: (
    input: CapabilityCheckInput & {
      readonly forceRestart?: boolean;
    },
  ) => Effect.Effect<SteeringExecutionPolicyV2, CommandPolicyV2Error>;
  readonly ensureInterrupt: (
    input: CapabilityCheckInput,
  ) => Effect.Effect<void, CommandPolicyV2Error>;
  readonly ensureNativeFork: (
    input: CapabilityCheckInput & {
      readonly fromSpecificTurn: boolean;
    },
  ) => Effect.Effect<void, CommandPolicyV2Error>;
  readonly decideForkExecution: (
    input: CapabilityCheckInput & {
      readonly sameProvider: boolean;
      readonly hasStrongNativeSource: boolean;
      readonly hasNativeTurnBoundary: boolean;
      readonly sourceRunStatus: OrchestrationV2Run["status"];
      readonly fromSpecificTurn: boolean;
      /** Later source runs are still active. */
      readonly sourceBusy: boolean;
    },
  ) => Effect.Effect<ForkExecutionPolicyV2, CommandPolicyV2Error>;
  readonly ensureRollback: (
    input: CapabilityCheckInput,
  ) => Effect.Effect<void, CommandPolicyV2Error>;
  readonly ensureContextHandoff: (
    input: CapabilityCheckInput & {
      readonly strategy: "fork_delta_context" | "delta_context" | "full_thread_summary";
    },
  ) => Effect.Effect<void, CommandPolicyV2Error>;
}

export class CommandPolicyV2 extends Context.Service<CommandPolicyV2, CommandPolicyV2Shape>()(
  "t3/orchestration-v2/CommandPolicy/CommandPolicyV2",
) {}

function unsupported(
  input: CapabilityCheckInput,
  capability: CommandPolicyCapability,
  detail: string,
) {
  return new CommandPolicyCapabilityUnsupportedError({
    commandId: input.commandId,
    threadId: input.threadId,
    providerInstanceId: input.providerInstanceId,
    capability,
    detail,
  });
}

const ensureQueuedMessages: CommandPolicyV2Shape["ensureQueuedMessages"] = (input) =>
  input.capabilities.turns.supportsQueuedMessages
    ? Effect.void
    : Effect.fail(
        unsupported(
          input,
          "queued_messages",
          "providerInstanceId does not support app-owned queued turns",
        ),
      );

const decideSteeringExecution: CommandPolicyV2Shape["decideSteeringExecution"] = (input) => {
  if (!input.forceRestart && input.capabilities.turns.supportsActiveSteering) {
    return Effect.succeed("active_steering");
  }
  if (
    input.capabilities.turns.supportsInterrupt &&
    input.capabilities.turns.supportsSteeringByInterruptRestart
  ) {
    return Effect.succeed("interrupt_restart");
  }
  return Effect.fail(
    unsupported(
      input,
      input.forceRestart || input.capabilities.turns.supportsInterrupt
        ? "interrupt_restart_steering"
        : "active_steering",
      input.forceRestart
        ? "providerInstanceId cannot satisfy a required interrupt-and-restart"
        : "providerInstanceId cannot steer active turns directly or by interrupt-and-restart",
    ),
  );
};

const ensureInterrupt: CommandPolicyV2Shape["ensureInterrupt"] = (input) =>
  input.capabilities.turns.supportsInterrupt
    ? Effect.void
    : Effect.fail(
        unsupported(input, "interrupt", "providerInstanceId does not support turn interrupts"),
      );

const ensureNativeFork: CommandPolicyV2Shape["ensureNativeFork"] = (input) => {
  if (!input.capabilities.threads.canForkThread) {
    return Effect.fail(
      unsupported(input, "native_fork", "providerInstanceId does not support native thread forks"),
    );
  }
  if (input.fromSpecificTurn && !input.capabilities.threads.canForkFromTurn) {
    return Effect.fail(
      unsupported(
        input,
        "fork_from_turn",
        "providerInstanceId cannot fork from a specific completed turn",
      ),
    );
  }
  if (input.capabilities.identity.nativeThreadIds !== "strong") {
    return Effect.fail(
      unsupported(
        input,
        "native_fork",
        "providerInstanceId does not expose strong native thread ids",
      ),
    );
  }
  return Effect.void;
};

const ensureRollback: CommandPolicyV2Shape["ensureRollback"] = (input) => {
  // Without native truncation, the next turn replays the kept conversation as a handoff.
  if (
    !input.capabilities.threads.canRollbackThread ||
    (!input.capabilities.checkpointing.providerCanRollbackConversation &&
      !input.capabilities.context.canConsumeHandoffSummaries)
  ) {
    return Effect.fail(
      unsupported(input, "rollback", "providerInstanceId conversation rollback is unavailable"),
    );
  }
  if (!input.capabilities.checkpointing.providerRollbackReturnsSnapshot) {
    return Effect.fail(
      unsupported(
        input,
        "rollback_snapshot",
        "rollback must return a providerInstanceId thread snapshot",
      ),
    );
  }
  return Effect.void;
};

const ensureContextHandoff: CommandPolicyV2Shape["ensureContextHandoff"] = (input) => {
  if (!input.capabilities.context.canConsumeHandoffSummaries) {
    return Effect.fail(
      unsupported(input, "context_handoff", "providerInstanceId cannot consume handoff summaries"),
    );
  }
  if (!input.capabilities.context.acceptsSyntheticUserContext) {
    return Effect.fail(
      unsupported(
        input,
        "context_handoff",
        "providerInstanceId cannot receive synthetic user context",
      ),
    );
  }
  if (
    (input.strategy === "fork_delta_context" || input.strategy === "delta_context") &&
    !input.capabilities.context.supportsDeltaHandoff
  ) {
    return Effect.fail(
      unsupported(input, "context_handoff", "providerInstanceId does not support delta handoff"),
    );
  }
  if (
    input.strategy === "full_thread_summary" &&
    !input.capabilities.context.supportsFullThreadHandoff
  ) {
    return Effect.fail(
      unsupported(
        input,
        "context_handoff",
        "providerInstanceId does not support full-thread handoff",
      ),
    );
  }
  return Effect.void;
};

const decideForkExecution: CommandPolicyV2Shape["decideForkExecution"] = (input) => {
  // Unsuccessful runs may lack native cursors; fork bounded transcripts to exclude later turns.
  const canForkNatively =
    (input.sourceRunStatus === "completed" || input.sourceRunStatus === "waiting") &&
    input.sameProvider &&
    input.hasStrongNativeSource &&
    (!input.sourceBusy ||
      canForkBusySourceNatively(input.capabilities, input.hasNativeTurnBoundary)) &&
    input.capabilities.threads.canForkThread &&
    (!input.fromSpecificTurn || input.capabilities.threads.canForkFromTurn) &&
    input.capabilities.identity.nativeThreadIds === "strong";

  if (canForkNatively) {
    return Effect.succeed("native_fork");
  }

  return ensureContextHandoff({
    commandId: input.commandId,
    threadId: input.threadId,
    providerInstanceId: input.providerInstanceId,
    capabilities: input.capabilities,
    strategy: "full_thread_summary",
  }).pipe(Effect.as("portable_context"));
};

export const layer: Layer.Layer<CommandPolicyV2> = Layer.succeed(CommandPolicyV2, {
  ensureQueuedMessages,
  decideSteeringExecution,
  ensureInterrupt,
  ensureNativeFork,
  decideForkExecution,
  ensureRollback,
  ensureContextHandoff,
});
