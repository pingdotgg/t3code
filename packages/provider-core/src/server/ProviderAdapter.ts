import { BotToolPolicy } from "@t3tools/contracts/bots";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- reuse keys need a synchronous SHA-256; Crypto.digest is effectful.
import * as NodeCrypto from "node:crypto";

import {
  CheckpointId,
  MessageId,
  NodeId,
  PositiveInt,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RuntimeRequestId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestrationV2HistoricalMessage,
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ExecutionNode,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ProviderSession,
  OrchestrationV2PlanArtifact,
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderRetry,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderMcpSignInError } from "@t3tools/contracts/provider";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ProviderApprovalDecision,
  ProviderInteractionMode,
  ProviderUserInputAnswers,
  RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import type { ServerProviderAuth } from "@t3tools/contracts/server";
import type { AgentFeedbackMode } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import type {
  ProviderSelectionTransitionInput,
  ProviderSelectionTransitionPlan,
} from "./selectionTransition.ts";

/** The folders of a multi-folder thread besides `cwd`. Single-folder threads omit it. */
export const ProviderAdapterRuntimeWorkspace = Schema.Struct({
  folders: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      path: Schema.String,
      isGitRepository: Schema.Boolean,
    }),
  ),
  /** Folder paths outside `cwd`. Adapters grant them as writable roots where the provider can. */
  extraRoots: Schema.Array(Schema.String),
});
export type ProviderAdapterRuntimeWorkspace = typeof ProviderAdapterRuntimeWorkspace.Type;

export const ProviderAdapterRuntimePolicy = Schema.Struct({
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  cwd: Schema.NullOr(Schema.String),
  approvalPolicy: Schema.optional(Schema.Unknown),
  sandboxPolicy: Schema.optional(Schema.Unknown),
  /**
   * The administrator's ceiling, when a managed policy sets one. `runtimeMode` is already under
   * it; adapters use it to refuse native mode choices a user makes beside T3 Code's own.
   */
  maxRuntimeMode: Schema.optional(RuntimeMode),
  workspace: Schema.optional(ProviderAdapterRuntimeWorkspace),
  /**
   * Set for a bot's thread. Adapters declaring native `toolPolicy` enforcement must
   * keep tools outside the policy from the model and refuse any it still calls, and
   * apply the instructions as standing system instructions. `gateway` names the bot's MCP
   * gateway server, which turn start gives the session per turn; never its token.
   */
  bot: Schema.optional(
    Schema.Struct({
      toolPolicy: BotToolPolicy,
      instructions: Schema.String,
      /** Dedicated brain directory on the host where the bot may read and write its own notes/memory freely. */
      brainPath: Schema.optional(Schema.String),
      gateway: Schema.optional(Schema.String),
      /**
       * The bot's accepted skills this turn loads, written by T3 as a Claude plugin folder.
       * Adapters that load it offer the Skill tool for these skills only.
       */
      skills: Schema.optional(
        Schema.Struct({ pluginDir: Schema.String, names: Schema.Array(Schema.String) }),
      ),
      /**
       * Set when this turn acts for someone other than the bot's owner: the brain-relative folder
       * that is the only part of the brain its file writes may change. Adapters also keep the shell
       * from running, since it could write anywhere.
       */
      askerFolder: Schema.optional(Schema.String),
      /**
       * Set with `askerFolder` when the owner started this turn's chain through their own
       * personal bots: the turn may change the bot's routines, though its other fences hold.
       */
      askerMayChangeRoutines: Schema.optional(Schema.Boolean),
      /**
       * Set with `askerFolder` for a team bot's operator: the shell runs and brain writes are not
       * limited to the folder. Routines still only take proposals, and every other fence holds.
       */
      askerOperator: Schema.optional(Schema.Boolean),
      /**
       * The turn asks its asker before every call the bot's mode would otherwise run unasked,
       * brain writes included: anyone's turn on a team bot but its owner's.
       */
      askEveryWrite: Schema.optional(Schema.Boolean),
      /**
       * With `askEveryWrite`, for a team bot's operator: whose write window, if open when a call
       * comes, lets that call run as the bot's mode would. Checked per call, never per turn.
       */
      writeWindow: Schema.optional(Schema.Struct({ botId: Schema.String, asker: Schema.String })),
      /**
       * Set when the owner's turn may use the secrets they saved for the bot; changes with them.
       * Adapters that can give a process environment take the values from the thread's MCP
       * session (`botSecrets`) and open a new process when this changes. Never the values.
       */
      secretsRevision: Schema.optional(Schema.String),
    }),
  ),
  /**
   * Variables the workspace adds to the agent's processes, such as `GH_TOKEN` for the GitHub
   * login Settings chose for its repository. Secret until the adapter hands them to a process.
   * A `Redacted` label names the account, so a renewed token is not taken for another login.
   */
  environment: Schema.optional(Schema.Record(Schema.String, Schema.Redacted(Schema.String))),
});
export type ProviderAdapterRuntimePolicy = typeof ProviderAdapterRuntimePolicy.Type;

/** The policy's workspace variables as plain values, for a process's environment. */
export function runtimePolicyEnvironment(
  policy: Pick<ProviderAdapterRuntimePolicy, "environment"> | null | undefined,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(policy?.environment ?? {}).map(([name, value]) => [name, Redacted.value(value)]),
  );
}

const secretDigest = (value: Redacted.Redacted<string>) =>
  NodeCrypto.createHash("sha256").update(Redacted.value(value)).digest("hex");

/** Tells processes started with different workspace variables apart, without holding a secret. */
export function runtimePolicyEnvironmentKey(
  policy: Pick<ProviderAdapterRuntimePolicy, "environment"> | null | undefined,
): string {
  return JSON.stringify(
    Object.entries(policy?.environment ?? {})
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([name, value]) => [name, secretDigest(value)]),
  );
}

/**
 * Whose variables these are, by `Redacted` label: unchanged when an account's token is renewed.
 * Without a label the account is unknown, so any other value counts as another account.
 */
export function runtimePolicyEnvironmentAccountKey(
  policy: Pick<ProviderAdapterRuntimePolicy, "environment"> | null | undefined,
): string {
  return JSON.stringify(
    Object.entries(policy?.environment ?? {})
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([name, value]) => [name, value.label ?? secretDigest(value)]),
  );
}

export const ProviderAdapterTurnMessage = Schema.Struct({
  messageId: MessageId,
  text: Schema.String,
  attachments: Schema.Array(ChatAttachment),
  createdBy: OrchestrationV2ConversationMessage.fields.createdBy,
  creationSource: OrchestrationV2ConversationMessage.fields.creationSource,
  delegatedCompletion: OrchestrationV2ConversationMessage.fields.delegatedCompletion,
  scheduledTaskId: OrchestrationV2ConversationMessage.fields.scheduledTaskId,
  senderThreadId: OrchestrationV2ConversationMessage.fields.senderThreadId,
  /** Pending steers included in this prompt, in delivery order. */
  carriedSteerMessageIds: Schema.optional(Schema.Array(MessageId)),
});
export type ProviderAdapterTurnMessage = typeof ProviderAdapterTurnMessage.Type;

export const ProviderAdapterSessionStatus = Schema.Literals([
  "starting",
  "ready",
  "running",
  "waiting",
  "stopped",
  "error",
]);
export type ProviderAdapterSessionStatus = typeof ProviderAdapterSessionStatus.Type;

export const ProviderAdapterEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("app_thread.created"),
    driver: ProviderDriverKind,
    appThread: OrchestrationV2AppThread,
    createOnly: Schema.optional(Schema.Boolean),
    /** The run that shows this child, which takes it in even after its root turn ended. */
    runId: Schema.optional(RunId),
  }),
  Schema.Struct({
    type: Schema.Literal("provider_session.updated"),
    driver: ProviderDriverKind,
    providerSession: OrchestrationV2ProviderSession,
  }),
  Schema.Struct({
    type: Schema.Literal("provider_thread.updated"),
    driver: ProviderDriverKind,
    providerThread: OrchestrationV2ProviderThread,
    /** Work remaining at this point in the event stream, including native continuations. */
    pendingBackgroundWork: Schema.optional(Schema.Boolean),
    /** Persist idle background snapshots before a run subscriber exists. */
    sessionScoped: Schema.optional(Schema.Boolean),
    retainedNativeTurnIds: Schema.optional(Schema.Array(Schema.String)),
  }),
  /** The agent changed its model or options itself: a refusal fallback, or leaving plan mode. */
  Schema.Struct({
    type: Schema.Literal("thread_model_selection.updated"),
    driver: ProviderDriverKind,
    threadId: ThreadId,
    instanceId: ProviderInstanceId,
    /** Applies only where the thread still holds `from`, so newer user picks win. */
    modelChange: Schema.optional(Schema.Struct({ from: Schema.String, to: Schema.String })),
    changes: Schema.Array(
      Schema.Struct({ id: Schema.String, from: Schema.String, to: Schema.String }),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("provider_turn.updated"),
    driver: ProviderDriverKind,
    threadId: Schema.optional(ThreadId),
    providerTurn: OrchestrationV2ProviderTurn,
    /** Questions and approvals the adapter keeps open after this turn ends. */
    retainedRuntimeRequestIds: Schema.optional(Schema.Array(RuntimeRequestId)),
  }),
  Schema.Struct({
    type: Schema.Literal("node.updated"),
    driver: ProviderDriverKind,
    node: OrchestrationV2ExecutionNode,
  }),
  Schema.Struct({
    type: Schema.Literal("subagent.updated"),
    driver: ProviderDriverKind,
    subagent: OrchestrationV2Subagent,
    /** Persist a change seen after the run settled, when no run subscriber receives it. */
    sessionScoped: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("message.updated"),
    driver: ProviderDriverKind,
    message: OrchestrationV2ConversationMessage,
  }),
  Schema.Struct({
    type: Schema.Literal("turn_item.updated"),
    driver: ProviderDriverKind,
    turnItem: OrchestrationV2TurnItem,
    /** A transient 429 can still be a transport error without proof of exhausted quota. */
    rateLimited: Schema.optional(Schema.Boolean),
    /** Native children can retry against a different upstream than their parent. */
    retryModel: Schema.optional(Schema.String),
    /** Persist recovered activity independently of a run subscription. */
    sessionScoped: Schema.optional(Schema.Boolean),
  }),
  /** A steer the provider queued stays `pending` until the agent reads it; `cancelled` if dropped unread. */
  Schema.Struct({
    type: Schema.Literal("steer.updated"),
    driver: ProviderDriverKind,
    threadId: ThreadId,
    runId: RunId,
    messageId: MessageId,
    status: Schema.Literals(["pending", "completed", "cancelled"]),
    /** Acceptance arrived before the provider emitted the reply to the steer. */
    atPromptStart: Schema.optional(Schema.Literal(true)),
  }),
  // Start before the root terminal; clear only after the final covered projection.
  // Consumer lifetime cannot depend on a producer probe that runs ahead of its queue.
  Schema.Struct({
    type: Schema.Literal("background_work.updated"),
    driver: ProviderDriverKind,
    providerTurnId: ProviderTurnId,
    pending: Schema.Boolean,
  }),
  // The query process exited under a live session before this work reported back.
  Schema.Struct({
    type: Schema.Literal("background_work.lost"),
    driver: ProviderDriverKind,
    threadId: ThreadId,
    providerThreadId: ProviderThreadId,
    tasks: Schema.Array(OrchestrationV2PendingBackgroundTask),
  }),
  /** Unpersisted deltas go only to clients showing the row; final output arrives in turn_item.updated. */
  Schema.Struct({
    type: Schema.Literal("command_output.delta"),
    driver: ProviderDriverKind,
    threadId: ThreadId,
    itemId: TurnItemId,
    chunk: Schema.String,
    /** Replace any retained live tail before appending (e.g., cursor-zero shell recovery). */
    replace: Schema.optional(Schema.Boolean),
    /** In-process recovery after hub eviction. Includes this chunk, never sent to clients. */
    snapshot: Schema.optional(
      Schema.declare<() => string>((value): value is () => string => typeof value === "function"),
    ),
  }),
  /** Unpersisted predicted next prompt for the run; empty `text` withdraws it. */
  Schema.Struct({
    type: Schema.Literal("prompt_suggestion.updated"),
    driver: ProviderDriverKind,
    threadId: ThreadId,
    runId: RunId,
    text: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("runtime_request.updated"),
    driver: ProviderDriverKind,
    threadId: Schema.optional(ThreadId),
    runtimeRequest: OrchestrationV2RuntimeRequest,
  }),
  Schema.Struct({
    type: Schema.Literal("plan.updated"),
    driver: ProviderDriverKind,
    plan: OrchestrationV2PlanArtifact,
  }),
  /** Ends a root turn. The server ends its stored provider turn too; no terminal provider_turn.updated is needed. */
  Schema.Struct({
    type: Schema.Literal("turn.terminal"),
    driver: ProviderDriverKind,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    runOrdinal: PositiveInt,
    status: Schema.Literals(["completed", "interrupted", "cancelled"]),
    failure: Schema.Null,
    reason: Schema.optional(Schema.String),
    /** An answer-only interrupt leaves background agents reporting to this run. */
    childTurnsContinue: Schema.optional(Schema.Literal(true)),
    /** The turn ended on tool calls the provider blocked without asking the user. */
    permissionDenied: Schema.optional(Schema.Literal(true)),
    threadDisposition: Schema.Literals(["reusable", "broken"]),
    /** The provider dropped this turn's request before persisting it to native history. */
    promptDropped: Schema.optional(Schema.Literal(true)),
    retainedRuntimeRequestIds: Schema.optional(Schema.Array(RuntimeRequestId)),
  }),
  Schema.Struct({
    type: Schema.Literal("turn.terminal"),
    driver: ProviderDriverKind,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    runOrdinal: PositiveInt,
    failureItemOrdinal: PositiveInt,
    /** The row the failure lands on; defaults to the turn's `terminal-failure` row. */
    failureItemId: Schema.optional(TurnItemId),
    status: Schema.Literal("failed"),
    failure: OrchestrationV2ProviderFailure,
    rateLimited: Schema.optional(Schema.Boolean),
    modelCooldown: Schema.optional(
      Schema.Struct({
        resetAt: Schema.NullOr(Schema.String),
        windowId: Schema.optional(Schema.String),
        // Absent for a model-only limit, null for an account rejection with no reset time.
        accountResetAt: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
    retry: Schema.optional(OrchestrationV2ProviderRetry),
    retryStartedAt: Schema.optional(Schema.DateTimeUtc),
    threadDisposition: Schema.Literals(["reusable", "broken"]),
    /** The provider dropped this turn's request before persisting it to native history. */
    promptDropped: Schema.optional(Schema.Literal(true)),
    /** Child turns outlive root failure and report their own terminals; otherwise open children settle. */
    childTurnsContinue: Schema.optional(Schema.Literal(true)),
    retainedRuntimeRequestIds: Schema.optional(Schema.Array(RuntimeRequestId)),
  }),
]);
export type ProviderAdapterEvent = typeof ProviderAdapterEvent.Type;

export class ProviderAdapterCapabilitiesError extends Schema.TaggedError<ProviderAdapterCapabilitiesError>()(
  "ProviderAdapterCapabilitiesError",
  {
    driver: ProviderDriverKind,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to read ${this.driver} provider capabilities.`;
  }
}

export class ProviderAdapterOpenSessionError extends Schema.TaggedError<ProviderAdapterOpenSessionError>()(
  "ProviderAdapterOpenSessionError",
  {
    driver: ProviderDriverKind,
    providerSessionId: ProviderSessionId,
    requiresSignIn: Schema.optional(Schema.Literal(true)),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to open ${this.driver} provider session ${this.providerSessionId}.`;
  }
}

export class ProviderAdapterCloseSessionError extends Schema.TaggedError<ProviderAdapterCloseSessionError>()(
  "ProviderAdapterCloseSessionError",
  {
    driver: ProviderDriverKind,
    providerSessionId: ProviderSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to close ${this.driver} provider session ${this.providerSessionId}.`;
  }
}

export class ProviderAdapterResumeThreadError extends Schema.TaggedError<ProviderAdapterResumeThreadError>()(
  "ProviderAdapterResumeThreadError",
  {
    driver: ProviderDriverKind,
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to resume ${this.driver} provider thread ${this.providerThreadId}.`;
  }
}

/**
 * The native thread is live in another process that owns its writes. Starting
 * a replacement would split the conversation, so callers must not fall back.
 */
export class ProviderAdapterThreadInUseError extends Schema.TaggedError<ProviderAdapterThreadInUseError>()(
  "ProviderAdapterThreadInUseError",
  {
    driver: ProviderDriverKind,
    providerThreadId: ProviderThreadId,
    detail: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

/**
 * The user sent `/compact` to a driver whose session has no native compaction.
 */
export class ProviderResumeUnsupportedError extends Schema.TaggedError<ProviderResumeUnsupportedError>()(
  "ProviderResumeUnsupportedError",
  { driver: ProviderDriverKind, providerThreadId: ProviderThreadId },
) {
  override get message(): string {
    return "This provider cannot resume without a new message. Send a message to continue.";
  }
}

export class ProviderCompactionUnsupportedError extends Schema.TaggedError<ProviderCompactionUnsupportedError>()(
  "ProviderCompactionUnsupportedError",
  {
    driver: ProviderDriverKind,
    providerThreadId: ProviderThreadId,
  },
) {
  override get message(): string {
    return "This provider does not support /compact. Start a new thread to continue with a fresh context.";
  }
}

export class ProviderAdapterEnsureThreadError extends Schema.TaggedError<ProviderAdapterEnsureThreadError>()(
  "ProviderAdapterEnsureThreadError",
  {
    driver: ProviderDriverKind,
    threadId: ThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to ensure ${this.driver} provider thread for app thread ${this.threadId}.`;
  }
}

export class ProviderAdapterReadThreadSnapshotError extends Schema.TaggedError<ProviderAdapterReadThreadSnapshotError>()(
  "ProviderAdapterReadThreadSnapshotError",
  {
    driver: ProviderDriverKind,
    providerThreadId: ProviderThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to read ${this.driver} provider thread snapshot ${this.providerThreadId}.`;
  }
}

export class ProviderAdapterRollbackThreadError extends Schema.TaggedError<ProviderAdapterRollbackThreadError>()(
  "ProviderAdapterRollbackThreadError",
  {
    driver: ProviderDriverKind,
    providerThreadId: ProviderThreadId,
    checkpointId: Schema.optional(CheckpointId),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to roll back ${this.driver} provider thread ${this.providerThreadId}.`;
  }
}

export class ProviderAdapterForkThreadError extends Schema.TaggedError<ProviderAdapterForkThreadError>()(
  "ProviderAdapterForkThreadError",
  {
    driver: ProviderDriverKind,
    providerThreadId: ProviderThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to fork ${this.driver} provider thread ${this.providerThreadId}.`;
  }
}

export class ProviderAdapterTurnStartError extends Schema.TaggedError<ProviderAdapterTurnStartError>()(
  "ProviderAdapterTurnStartError",
  {
    driver: ProviderDriverKind,
    threadId: ThreadId,
    providerThreadId: ProviderThreadId,
    runId: RunId,
    cause: Schema.optional(Schema.Defect()),
    /** The agent received no part of the turn, so context staged for it is still unsent. */
    refusedBeforePrompt: Schema.optional(Schema.Boolean),
  },
) {
  override get message(): string {
    return `Failed to start run ${this.runId} on ${this.driver} provider thread ${this.providerThreadId}.`;
  }
}

export class ProviderAdapterSteerRunUnsupportedError extends Schema.TaggedError<ProviderAdapterSteerRunUnsupportedError>()(
  "ProviderAdapterSteerRunUnsupportedError",
  {
    driver: ProviderDriverKind,
    providerThreadId: ProviderThreadId,
  },
) {
  override get message(): string {
    return `${this.driver} provider thread ${this.providerThreadId} does not support active-run steering.`;
  }
}

export class ProviderAdapterSteerDeclinedError extends Schema.TaggedError<ProviderAdapterSteerDeclinedError>()(
  "ProviderAdapterSteerDeclinedError",
  {
    driver: ProviderDriverKind,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
  },
) {}

export class ProviderAdapterSteerRunError extends Schema.TaggedError<ProviderAdapterSteerRunError>()(
  "ProviderAdapterSteerRunError",
  {
    driver: ProviderDriverKind,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to steer active run ${this.providerTurnId} on ${this.driver} provider thread ${this.providerThreadId}.`;
  }
}

export class ProviderAdapterInterruptError extends Schema.TaggedError<ProviderAdapterInterruptError>()(
  "ProviderAdapterInterruptError",
  {
    driver: ProviderDriverKind,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to interrupt ${this.driver} provider turn ${this.providerTurnId}.`;
  }
}

/** The provider did not confirm a stop in time; its processes may still be running. */
export class ProviderAdapterInterruptTimeoutError extends Schema.TaggedError<ProviderAdapterInterruptTimeoutError>()(
  "ProviderAdapterInterruptTimeoutError",
  {
    driver: ProviderDriverKind,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    timeoutMs: Schema.Number,
  },
) {
  override get message(): string {
    return `The ${this.driver} provider did not confirm stopping turn ${this.providerTurnId} within ${this.timeoutMs} ms.`;
  }
}

export class ProviderAdapterRuntimeRequestResponseError extends Schema.TaggedError<ProviderAdapterRuntimeRequestResponseError>()(
  "ProviderAdapterRuntimeRequestResponseError",
  {
    driver: ProviderDriverKind,
    requestId: RuntimeRequestId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to respond to ${this.driver} runtime request ${this.requestId}.`;
  }
}

export class ProviderAdapterEventStreamError extends Schema.TaggedError<ProviderAdapterEventStreamError>()(
  "ProviderAdapterEventStreamError",
  {
    driver: ProviderDriverKind,
    providerSessionId: ProviderSessionId,
    /** Set when T3 closed the session because this thread detached from it, not the provider. */
    detachedThreadId: Schema.optional(ThreadId),
    /** Set when T3 raised this itself; unset when the adapter reported its runtime failing. */
    raisedByT3: Schema.optional(Schema.Boolean),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed while streaming ${this.driver} provider session ${this.providerSessionId} events.`;
  }
}

// Only fixed reasons reach failure messages; detail can contain private configuration.
const ProviderAdapterFailureReason = Schema.Literals([
  "previous_turn_active",
  "attachment_unreadable",
]);
export type ProviderAdapterFailureReason = typeof ProviderAdapterFailureReason.Type;

export class ProviderAdapterProtocolError extends Schema.TaggedError<ProviderAdapterProtocolError>()(
  "ProviderAdapterProtocolError",
  {
    driver: ProviderDriverKind,
    detail: Schema.String,
    reason: Schema.optional(ProviderAdapterFailureReason),
    cause: Schema.optional(Schema.Defect()),
    payload: Schema.optional(Schema.Unknown),
  },
) {
  override get message(): string {
    return `${this.driver} provider protocol error: ${this.detail}.`;
  }
}

export class ProviderAdapterSessionStoppedError extends Schema.TaggedError<ProviderAdapterSessionStoppedError>()(
  "ProviderAdapterSessionStoppedError",
  { driver: ProviderDriverKind },
) {
  override get message(): string {
    return `No running ${this.driver} session owns this thread.`;
  }
}

export const ProviderAdapterError = Schema.Union([
  ProviderAdapterCapabilitiesError,
  ProviderAdapterOpenSessionError,
  ProviderAdapterCloseSessionError,
  ProviderAdapterResumeThreadError,
  ProviderAdapterThreadInUseError,
  ProviderAdapterEnsureThreadError,
  ProviderAdapterReadThreadSnapshotError,
  ProviderAdapterRollbackThreadError,
  ProviderAdapterForkThreadError,
  ProviderAdapterTurnStartError,
  ProviderResumeUnsupportedError,
  ProviderAdapterSteerRunUnsupportedError,
  ProviderAdapterSteerRunError,
  ProviderAdapterSteerDeclinedError,
  ProviderAdapterInterruptError,
  ProviderAdapterInterruptTimeoutError,
  ProviderAdapterRuntimeRequestResponseError,
  ProviderAdapterEventStreamError,
  ProviderAdapterProtocolError,
  ProviderAdapterSessionStoppedError,
]);
export type ProviderAdapterError = typeof ProviderAdapterError.Type;

export interface ProviderAdapterOpenSessionInput {
  readonly threadId: ThreadId;
  readonly providerSessionId: ProviderSessionId;
  readonly modelSelection: ModelSelection;
  readonly runtimePolicy: ProviderAdapterRuntimePolicy;
  /** Providers that negotiate suggestions at initialization need the opening turn's eligibility. */
  readonly initialTurnAllowsPromptSuggestions?: boolean;
  /** Labs flag, read live: emit `prompt_suggestion.updated` after completed turns, where the provider can. */
  readonly promptSuggestions?: Effect.Effect<boolean>;
  /** Labs flag, read live: compact a thread's context beside the turn, where the provider can. */
  readonly backgroundCompaction?: Effect.Effect<boolean>;
  readonly resumeFromSession?: OrchestrationV2ProviderSession;
  readonly initialNativeThreadId?: string;
  /**
   * Fail when `initialNativeThreadId` cannot be loaded instead of opening another session. For a
   * caller with nothing to carry into a replacement: a history read, or an import T3 holds no copy of.
   */
  readonly requireExistingSession?: boolean;
  readonly initialProviderItemIdentityVersion?: 2;
}

export interface ProviderAdapterEnsureThreadInput {
  readonly threadId: ThreadId;
  readonly title?: string;
  readonly modelSelection: ModelSelection;
  readonly runtimePolicy: ProviderAdapterRuntimePolicy;
  readonly providerSessionId?: ProviderSessionId;
  readonly existingProviderThread?: OrchestrationV2ProviderThread;
  readonly forceNewNativeThread?: boolean;
}

export interface ProviderAdapterTurnInput {
  readonly agentFeedback?: AgentFeedbackMode;
  /** The `openUiEnabled` setting, read live per turn: the agent may answer with an OpenUI block. */
  readonly openUi?: boolean;
  readonly appThread: OrchestrationV2AppThread;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly runOrdinal: number;
  readonly nativeThreadHasTurns?: boolean;
  readonly providerTurnOrdinal: number;
  readonly restartContinuationOfRunId?: RunId;
  readonly resume?: true;
  /** The sender chose to stop the session's background work rather than keep it running. */
  readonly stopBackgroundWork?: true;
  readonly attemptId: RunAttemptId;
  readonly rootNodeId: NodeId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly message: ProviderAdapterTurnMessage;
  /** Leading characters of `message.text` that are inline handoff context, not the user's words. */
  readonly inlineContextLength?: number;
  /**
   * Run right before the prompt can first reach the provider, after every wait that sends nothing.
   * A start interrupted before this delivered nothing, so the native session stays usable. If it
   * fails, fail the start without sending the prompt.
   */
  readonly onPromptOffer?: Effect.Effect<void, ProviderAdapterTurnStartError>;
  /**
   * Set when `message` carries pending context and the user's own text probably names a grouped
   * command such as `/git/hello`. An adapter whose provider has that command now sends this text
   * with no files instead, marks its provider turn `contextDeferred`, and runs `onSend` in place of
   * `onPromptOffer`. Otherwise it sends `message` as usual.
   */
  readonly bareCommand?: {
    readonly text: string;
    readonly onSend: Effect.Effect<void>;
  };
  readonly modelSelection: ModelSelection;
  readonly runtimePolicy: ProviderAdapterRuntimePolicy;
  readonly appContext?: ReadonlyArray<{
    readonly key: string;
    readonly text: string;
    /** ISO time the note was last set, so a resent note reads as earlier state, not news. */
    readonly updatedAt?: string;
  }>;
  /** The highest stored turn ordinal of a provider thread in an app thread, or 0. */
  readonly readLatestProviderTurnOrdinal?: (input: {
    readonly threadId: ThreadId;
    readonly providerThreadId: ProviderThreadId;
  }) => Effect.Effect<number>;
}

export type ProviderAdapterResumeTurnInput = Omit<
  ProviderAdapterTurnInput,
  "message" | "resume"
> & {
  readonly messageId: MessageId;
};

export function resumeTurnInput(input: ProviderAdapterResumeTurnInput): ProviderAdapterTurnInput {
  const { messageId, ...turn } = input;
  return {
    ...turn,
    resume: true,
    message: { messageId, text: "", attachments: [], createdBy: "user", creationSource: "server" },
  };
}

export interface ProviderAdapterSteerInput {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly providerTurnId: ProviderTurnId;
  readonly message: ProviderAdapterTurnMessage;
  /** The selection sent with the message when it differs from the running turn's. */
  readonly modelSelection?: ModelSelection;
  /** The thread's MCP app notes; the adapter sends those the agent has not seen yet. */
  readonly appContext?: ProviderAdapterTurnInput["appContext"];
  /**
   * The orchestrator sends this steer again as a turn if the provider never reads it. Report one
   * that could not be submitted as `cancelled`, and tell nobody to resend one dropped unread.
   */
  readonly requeuedIfUnread?: boolean;
}

export interface ProviderAdapterInterruptInput {
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly providerTurnId: ProviderTurnId;
  readonly requestRuntimeRestart?: boolean;
  /**
   * The next message corrects this turn. An adapter that ends its process to interrupt may keep it
   * when it can confirm that nothing from the turn still runs.
   */
  readonly keepProcess?: boolean;
}

export interface ProviderAdapterRuntimeRequestResponseInput {
  readonly requestId: RuntimeRequestId;
  readonly decision?: ProviderApprovalDecision;
  readonly feedback?: string;
  readonly answers?: ProviderUserInputAnswers;
}

export interface ProviderAdapterThreadSnapshot {
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  /** Ids in `messages` that hold the agent's reasoning, not its reply. */
  readonly reasoningMessageIds?: ReadonlyArray<OrchestrationV2ConversationMessage["id"]>;
  readonly runtimeRequests: ReadonlyArray<OrchestrationV2RuntimeRequest>;
  readonly providerPayload?: unknown;
}

export interface ProviderAdapterReadThreadSnapshotInput {
  readonly providerThread: OrchestrationV2ProviderThread;
}

export type ProviderAdapterRollbackTarget =
  | {
      readonly type: "thread_start";
      readonly checkpointId: CheckpointId;
      readonly appRunOrdinal: 0;
    }
  | {
      readonly type: "provider_turn";
      readonly checkpointId: CheckpointId;
      readonly appRunOrdinal: number;
      readonly providerTurn: OrchestrationV2ProviderTurn;
      readonly message?: Pick<OrchestrationV2ConversationMessage, "role" | "text" | "attachments">;
    };

export interface ProviderAdapterRollbackThreadInput {
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly target: ProviderAdapterRollbackTarget;
  readonly providerThreadTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  /** Whether files are restored next, which background work left running could overwrite. */
  readonly restoreFiles?: boolean;
}

export interface ProviderAdapterForkThreadInput {
  readonly sourceProviderThread: OrchestrationV2ProviderThread;
  readonly sourceProviderTurns?: ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly providerTurnId?: ProviderTurnId;
  /** Whether the boundary run saved a reply. Omitted means unknown, so adapters must not skip it. */
  readonly sourceRunHasAssistantMessage?: Effect.Effect<boolean>;
  /** The message that started the run `providerTurnId` belongs to. */
  readonly message?: Pick<OrchestrationV2ConversationMessage, "role" | "text" | "attachments"> &
    Partial<Pick<OrchestrationV2ConversationMessage, "createdBy" | "creationSource">>;
  readonly targetThreadId: ThreadId;
  readonly ownerNodeId?: NodeId;
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: ProviderAdapterRuntimePolicy;
}

/** A native compaction run on a copy of a session while the session kept working. */
export interface ProviderAdapterPreparedCompaction {
  /** The native session holding the compacted copy. */
  readonly nativeThreadId: string;
  /** The native session it was copied from. */
  readonly sourceNativeThreadId: string;
  /** The last completed native item of the source the copy holds; what follows it is the tail. */
  readonly cutPoint: string;
  /** The copy's context size right after compaction, before the tail. Left out only by a provider that checks the fit itself at apply. */
  readonly afterTokenCount?: number;
  /** The source's context size at the cut, when the provider can tell; the tail is counted from it. */
  readonly tokensAtCut?: number;
  /** A harness that consumes its own copy can also release it without compacting. */
  readonly isInstalled?: () => boolean;
}

export interface ProviderAdapterEventSubscription {
  readonly events: Stream.Stream<ProviderAdapterEvent, ProviderAdapterError>;
  readonly close: Effect.Effect<void>;
}

export interface ProviderAdapterHistoricalContext {
  readonly messages: ReadonlyArray<OrchestrationV2HistoricalMessage>;
  readonly context: string;
}

export interface ProviderAdapterMcpTool {
  readonly name: string;
  // Apps reject a `hostContext.toolInfo.tool` without one.
  readonly inputSchema: unknown;
  readonly _meta?: unknown;
  readonly annotations?: unknown;
}

export interface ProviderAdapterMcpCallToolResult {
  readonly content: ReadonlyArray<unknown>;
  readonly structuredContent?: unknown;
  readonly isError?: boolean;
  readonly _meta?: unknown;
}

export interface ProviderAdapterMcpApps {
  readonly listTools: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly server: string;
  }) => Effect.Effect<ReadonlyArray<ProviderAdapterMcpTool>, ProviderAdapterError>;
  readonly callTool: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly server: string;
    readonly tool: string;
    readonly arguments: Record<string, unknown>;
  }) => Effect.Effect<ProviderAdapterMcpCallToolResult, ProviderAdapterError>;
  readonly readResource: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly server: string;
    readonly uri: string;
  }) => Effect.Effect<{ readonly contents: ReadonlyArray<unknown> }, ProviderAdapterError>;
}

/**
 * Signs one of the session's MCP servers in. `start` returns the page to approve
 * on; `complete` takes the address the browser was sent back to afterwards,
 * usually a localhost page that may sit on another machine, and finishes here.
 */
export interface ProviderAdapterMcpSignIn {
  readonly start: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly server: string;
  }) => Effect.Effect<
    { readonly authorizationUrl: string | null },
    ProviderMcpSignInError | ProviderAdapterError
  >;
  readonly complete: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly server: string;
    readonly callbackUrl: string;
  }) => Effect.Effect<void, ProviderMcpSignInError | ProviderAdapterError>;
  /**
   * Connects a server again in the live session, after T3 signed it in for the gateway. A
   * provider without it reopens the session instead.
   */
  readonly reconnect?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly server: string;
  }) => Effect.Effect<void, ProviderMcpSignInError | ProviderAdapterError>;
}

export type ProviderAdapterSubagentOutcome = {
  readonly status: "completed" | "failed" | "cancelled";
  readonly completedAt: NonNullable<OrchestrationV2Subagent["completedAt"]>;
  readonly result: OrchestrationV2Subagent["result"];
};

export interface ProviderAdapterSessionRuntime {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly providerSessionId: ProviderSessionId;
  readonly providerSession: OrchestrationV2ProviderSession;
  /** False keeps conversations alive when the provider cannot restore them after a restart. */
  readonly canResumeAfterRestart?: boolean;
  /** How long an idle session stays open, when the provider does useful work while idle. */
  readonly idleTimeoutMs?: number;
  /** A running session may outlive the login whose allowance it reports. */
  readonly isUsageLoginCurrent?: (retryLogin?: ServerProviderAuth) => boolean;
  readonly events: Stream.Stream<ProviderAdapterEvent, ProviderAdapterError>;
  /** Called with the original item after the event pump has persisted or forwarded its update. */
  readonly onTurnItemDelivered?: (item: OrchestrationV2TurnItem) => void;
  /** Manager runtimes broadcast independent subscriptions; adapters may expose only a single-consumer stream. */
  readonly subscribeEvents?: (
    accept?: (event: ProviderAdapterEvent) => boolean,
  ) => Effect.Effect<ProviderAdapterEventSubscription>;
  readonly hasPendingBackgroundWork?: Effect.Effect<boolean>;
  /**
   * Whether the process holds hooks of a skill, which a resume does not restore. Only the idle
   * release waits for them: they are not work, so a thread can still settle or detach.
   */
  readonly holdsSkillHooks?: Effect.Effect<boolean>;
  /** A command can still report its exit after its wait expires. Do not pin idle sessions for it. */
  readonly hasRunningDetachedCommand?: Effect.Effect<boolean>;
  /** Root-subscription probe; replacement checks opt in to subagents owned by the live process. */
  readonly hasPendingBackgroundWorkForThread?: (
    providerThread: OrchestrationV2ProviderThread,
    options?: { readonly includeSubagents?: boolean },
  ) => Effect.Effect<boolean>;
  /** Snapshot of which native tasks may still be running after Stop, excluding reports in flight. */
  readonly backgroundTaskProbeAfterStop?: (
    providerThread: OrchestrationV2ProviderThread,
  ) => Effect.Effect<(nativeTaskId: string) => boolean>;
  /** Work ended but its wake turn has not started; the stored roster still lists it as running. */
  readonly owesBackgroundWake?: (
    providerThread: OrchestrationV2ProviderThread,
  ) => Effect.Effect<boolean>;
  /**
   * Set only if all session background tasks and tool calls end with its process. Releasing the
   * session then clears its task roster and interrupts its open tool calls; otherwise threads
   * must keep Waiting.
   */
  readonly backgroundTasksEndWithProcess?: true;
  /**
   * Whether a network change may now end an idle session before its timeout, or unload the idle
   * thread of a shared one. Set it only if that closes the connection to the model, the agent can
   * resume the conversation, and T3 sees the background work and dev servers it started.
   */
  readonly releaseOnNetworkChange?: Effect.Effect<boolean>;
  /** Whether something outside T3 deleted or replaced the program this process runs. */
  readonly programReplaced?: Effect.Effect<boolean>;
  /**
   * Called before Force stop closes the session. Set it when the process can outlive its session,
   * so that this one ends with it and serves no later session.
   */
  readonly retireProcess?: Effect.Effect<void>;
  /** A steering interrupt can leave session-owned work that an explicit Stop must end. */
  readonly closeSessionOnStop?: true;
  readonly getModelContextWindow?: (
    modelSelection: ModelSelection,
    cwd?: string | null,
  ) => number | undefined;
  readonly canReuseContextUsage?: (previous: ModelSelection, next: ModelSelection) => boolean;
  /**
   * False when the native session no longer holds a cancelled turn's request. Set only by
   * providers that can drop one, so a turn a restart cut off is settled like a Stop.
   */
  readonly nativeTurnKept?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly nativeTurnId: string;
  }) => Effect.Effect<boolean, ProviderAdapterError>;
  /** Excludes turn-scoped options from native thread load matching. */
  readonly normalizeThreadLoadModelSelection?: (selection: ModelSelection) => ModelSelection;
  readonly ensureThread: (
    input: ProviderAdapterEnsureThreadInput,
  ) => Effect.Effect<OrchestrationV2ProviderThread, ProviderAdapterError>;
  readonly resumeThread: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly threadId?: ThreadId;
    readonly modelSelection?: ModelSelection;
    readonly runtimePolicy?: ProviderAdapterRuntimePolicy;
    /** The native session is the only copy of the thread's imported history: fail when it is gone. */
    readonly importedNativeSession?: boolean;
    /** The run this load is for, when it continues a run a server restart cut off. */
    readonly restartContinuationRunId?: RunId;
  }) => Effect.Effect<OrchestrationV2ProviderThread, ProviderAdapterError>;
  /**
   * How a native subagent's first run since `startedAt` ended, waiting for it if it still runs.
   * Undefined if the session itself tracks the subagent, is already asked, unloads `providerThread`,
   * or gets only errors for minutes.
   */
  readonly subagentOutcome?: (input: {
    /** The loaded parent thread. */
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly subagentId: OrchestrationV2Subagent["id"];
    readonly nativeThreadId: string;
    readonly startedAt: NonNullable<OrchestrationV2Subagent["startedAt"]>;
  }) => Effect.Effect<ProviderAdapterSubagentOutcome | undefined, ProviderAdapterError>;
  /**
   * Stops what a restart load keeps running for `runId`, once that run ended for good before
   * its turn started. A load for another run is left alone.
   */
  readonly endRestartLoad?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly runId: RunId;
  }) => Effect.Effect<void>;
  /**
   * Hands the restart load of `runId` to `retryRunId`, the run that retries its failed start.
   * A session that still has the thread loaded gets no second load to learn this from.
   */
  readonly retryRestartLoad?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly runId: RunId;
    readonly retryRunId: RunId;
  }) => Effect.Effect<void>;
  /** False means the native protocol explicitly does not support history injection. */
  readonly injectHistory?: (
    input: ProviderAdapterHistoricalContext & {
      readonly providerThread: OrchestrationV2ProviderThread;
    },
  ) => Effect.Effect<boolean, ProviderAdapterError>;
  readonly startTurn: (
    input: ProviderAdapterTurnInput,
  ) => Effect.Effect<void, ProviderAdapterError>;
  readonly resumeTurn?: (
    input: ProviderAdapterResumeTurnInput,
  ) => Effect.Effect<void, ProviderAdapterError>;
  readonly compactThread?: (
    input: ProviderAdapterTurnInput,
  ) => Effect.Effect<void, ProviderAdapterError>;
  /** A pinned head means rewind on this provider. Others advance it after every turn. */
  readonly compactionRequiresUnpinnedHead?: boolean;
  /**
   * Copies the native session at its latest completed point and runs the provider's own
   * compaction on the copy, without touching the live session or its turn. Absent when the
   * provider cannot, or compacts in the background by itself. Null means no usable cut yet;
   * retry on later usage in this turn. The prepare scope owns cleanup on failure or interruption.
   */
  readonly prepareCompaction?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly modelSelection: ModelSelection;
  }) => Effect.Effect<ProviderAdapterPreparedCompaction | null, ProviderAdapterError, Scope.Scope>;
  /** The source still owns work that switching to a copy would end. The caller keeps the copy. */
  readonly preparedCompactionBlocked?: (
    providerThread: OrchestrationV2ProviderThread,
  ) => Effect.Effect<boolean>;
  /**
   * Called only while no turn runs on the provider thread. Adds what the source session gained
   * after the cut to the copy and returns the same provider thread on the copy, or null when the
   * source moved on (its cut is gone, or work would be lost) and the caller compacts as before.
   */
  readonly applyPreparedCompaction?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly prepared: ProviderAdapterPreparedCompaction;
    /** The selection the copy was prepared with. */
    readonly modelSelection: ModelSelection;
  }) => Effect.Effect<OrchestrationV2ProviderThread | null, ProviderAdapterError>;
  /**
   * Where the provider compacts this native session by itself, when it knows and token usage
   * leaves `autoCompactThreshold` out. Only background compaction reads it.
   */
  readonly compactionThreshold?: (nativeThreadId: string) => Effect.Effect<number | undefined>;
  /** Best effort removal of a copy that will not be applied. */
  readonly discardPreparedCompaction?: (
    prepared: ProviderAdapterPreparedCompaction,
  ) => Effect.Effect<void>;
  /**
   * Compaction retains user input verbatim, so delegated results and other threads' messages
   * arrive as references the agent reads with a tool.
   */
  readonly prefersMessageReferences?: boolean;
  /** Whether the running provider can confirm which restart prompt it recorded. */
  readonly supportsRestartSteerReceipts?: () => boolean;
  /** Native steers stay pending from submission until this session reports a receipt. */
  readonly reportsSteerAcceptance?: boolean;
  /** Like `reportsSteerAcceptance`, but only for steers sent with `requeuedIfUnread`. */
  readonly reportsLaunchNoticeReads?: boolean;
  readonly steerTurn: (
    input: ProviderAdapterSteerInput,
  ) => Effect.Effect<void, ProviderAdapterError>;
  /** Applies a thread's new selection to its running process where the provider can; otherwise it waits for the next turn. */
  readonly applyModelSelection?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly modelSelection: ModelSelection;
  }) => Effect.Effect<void, ProviderAdapterError>;
  /** Renames the provider's native session while its process is running; otherwise the next turn does. */
  readonly applyThreadTitle?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly title: string;
  }) => Effect.Effect<void, ProviderAdapterError>;
  readonly stopTask?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly taskId: string;
  }) => Effect.Effect<void, ProviderAdapterError>;
  /**
   * Marks or unmarks background tasks the agent will resume from, using the ids the agent saw.
   * Ids not running on this provider thread come back unmatched and change nothing. Each mark
   * replaces the last, so `needsUserAction` is set only while `awaited` is, and a plain mark clears it.
   */
  readonly awaitBackgroundTasks?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly taskIds: ReadonlyArray<string>;
    readonly awaited: boolean;
    /** Only a person can end this work, so the thread asks for input instead of showing Working. */
    readonly needsUserAction?: boolean;
  }) => Effect.Effect<
    {
      readonly matched: ReadonlyArray<string>;
      /**
       * Why nothing matched. `foreground_subagent`: the tasks run and were marked, but stop when the
       * subagent that owns them ends its turn, so they cannot wake it. The others are for analytics:
       * whether this session ever listed one of the ids.
       */
      readonly unmatchedKind?: "finished" | "never_listed" | "foreground_subagent";
    },
    ProviderAdapterError
  >;
  /**
   * Set when an awaited task holds the provider turn open, so the run stays active and the
   * thread cannot leave Working. Marks with `needsUserAction` are then refused.
   */
  readonly holdsTurnForBackgroundWait?: true;
  /** Time allowed to register a wait. Clearing a wait always uses the default timeout. */
  readonly backgroundWaitTimeoutMs?: number;
  readonly interruptTurn: (
    input: ProviderAdapterInterruptInput,
  ) => Effect.Effect<void, ProviderAdapterError>;
  readonly stopSubagent?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly nativeTaskId: string;
    /** A delayed Stop must not interrupt a task resumed after this request. */
    readonly requestedAt?: NonNullable<OrchestrationV2Subagent["startedAt"]>;
  }) => Effect.Effect<void | ProviderAdapterSubagentOutcome, ProviderAdapterError>;
  /** Identifies a loaded native thread when multiple loads share the same app thread and session. */
  readonly listenerLoadId?: (thread: OrchestrationV2ProviderThread) => string | undefined;
  readonly unloadThread?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    /** Wait for native unload before another runtime takes over this thread. */
    readonly awaitClosed?: boolean;
    /** Also hide it from the provider's own clients where it can; resuming it must restore it. */
    readonly archive?: boolean;
  }) => Effect.Effect<void, ProviderAdapterError>;
  /** True while an archive by `unloadThread` holds, so the thread is unloaded and asking again is futile. */
  readonly isThreadArchived?: (providerThread: OrchestrationV2ProviderThread) => boolean;
  readonly respondToRuntimeRequest: (
    input: ProviderAdapterRuntimeRequestResponseInput,
  ) => Effect.Effect<void, ProviderAdapterError>;
  readonly readThreadSnapshot: (
    input: ProviderAdapterReadThreadSnapshotInput,
  ) => Effect.Effect<ProviderAdapterThreadSnapshot, ProviderAdapterError>;
  readonly uploadFeedback?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly reason?: string;
  }) => Effect.Effect<{ readonly feedbackId: string }, ProviderAdapterError>;
  /** Absent means non-interactive apps with plain tool rows. */
  readonly mcpApps?: ProviderAdapterMcpApps;
  /** Absent when the agent has no way to sign an MCP server in. */
  readonly mcpSignIn?: ProviderAdapterMcpSignIn;
  readonly rollbackThread: (
    input: ProviderAdapterRollbackThreadInput,
  ) => Effect.Effect<ProviderAdapterThreadSnapshot, ProviderAdapterError>;
  readonly forkThread: (
    input: ProviderAdapterForkThreadInput,
  ) => Effect.Effect<OrchestrationV2ProviderThread, ProviderAdapterError>;
}

export interface ViewedIdlePolicy {
  readonly timeoutMs: number;
  /** Completes when keeping this session warm would reuse stale state. */
  readonly invalidated: Effect.Effect<void>;
}

export class ProviderAdapter extends Context.Service<
  ProviderAdapter,
  {
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
    /**
     * Set when `openSession` rates the version the runtime reports at its handshake. The host then
     * skips its own check, which only knows the version from the last status probe.
     */
    readonly checksVersionAtHandshake?: boolean;
    /**
     * Completes once the provider instance behind this adapter is torn down (settings change,
     * disable, removal). Sessions it opened are dead from then on and must not be reused.
     */
    readonly retired?: Effect.Effect<void>;
    /**
     * Completes when a newer configuration of this instance takes new sessions. Sessions this
     * adapter opened finish their running turn, then are released so the next turn uses the new one.
     */
    readonly superseded?: Effect.Effect<void>;
    /** The running process loads helpers from the installation that an update replaces. */
    readonly requiresInstallationWhileRunning?: boolean;
    /** Start importing code in the background without constructing a session or running the CLI. */
    readonly preload?: Effect.Effect<void>;
    /** Captured before opening each runtime. */
    readonly viewedIdlePolicy?: () => ViewedIdlePolicy;
    readonly getCapabilities: () => Effect.Effect<
      OrchestrationV2ProviderCapabilities,
      ProviderAdapterError
    >;
    readonly planSelectionTransition: (
      input: ProviderSelectionTransitionInput,
    ) => Effect.Effect<ProviderSelectionTransitionPlan, ProviderAdapterError>;
    /**
     * True when `steerTurn` on the provider thread's running turn would decline this text, so
     * promoting it can only run it next. Runs inside a command decision, so it must not do I/O.
     * `text` is the expanded prompt `steerTurn` would receive, not the stored message.
     */
    readonly needsOwnTurn?: (input: {
      readonly text: string;
      readonly providerThreadId: ProviderThreadId;
    }) => Effect.Effect<boolean>;
    /**
     * The steers the provider's own record shows it read. A server that stopped before it stored
     * the acknowledgement would otherwise send them again.
     */
    readonly readSteers?: (input: {
      readonly cwd: string | null;
      readonly providerThread: OrchestrationV2ProviderThread;
      readonly steers: ReadonlyArray<{
        readonly providerTurnId: ProviderTurnId;
        readonly messageId: MessageId;
      }>;
    }) => Effect.Effect<ReadonlyArray<MessageId>>;
    readonly openSession: (
      input: ProviderAdapterOpenSessionInput,
    ) => Effect.Effect<ProviderAdapterSessionRuntime, ProviderAdapterError, Scope.Scope>;
  }
>()("@t3tools/provider-core/server/ProviderAdapter") {}
