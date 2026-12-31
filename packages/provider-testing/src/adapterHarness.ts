import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CheckpointId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode, ProviderInteractionMode } from "@t3tools/contracts/providerPolicy";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as TestProviderHost from "./TestProviderHost.ts";

export class AdapterHarnessWaitError extends Schema.TaggedError<AdapterHarnessWaitError>()(
  "AdapterHarnessWaitError",
  {
    waitingFor: Schema.String,
    reason: Schema.String,
    eventSummary: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `AdapterHarness timed out or stopped while waiting for ${this.waitingFor}: ${this.reason}\nEvents seen:\n${this.eventSummary}`;
  }
}

export class AdapterHarnessInvariantError extends Schema.TaggedError<AdapterHarnessInvariantError>()(
  "AdapterHarnessInvariantError",
  {
    violations: Schema.Array(Schema.String),
    eventSummary: Schema.String,
  },
) {
  override get message(): string {
    return `Adapter canonical contract violations:\n- ${this.violations.join("\n- ")}\nEvents seen:\n${this.eventSummary}`;
  }
}

/**
 * Standard host + provider-core test layer with zero mocks:
 * `IdAllocator`, `McpProviderSessions`, `TestProviderHost`, `NodeServices`, `NodeCrypto`.
 */
export const testLayer = (options?: TestProviderHost.TestProviderHostOptions) =>
  Layer.mergeAll(
    IdAllocator.layer,
    McpProviderSessions.layer,
    TestProviderHost.layer(options),
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

export type TestServices = Layer.Success<ReturnType<typeof testLayer>>;

export type TurnTerminalEvent = Extract<
  ProviderAdapter.ProviderAdapterEvent,
  { readonly type: "turn.terminal" }
>;

const runtimePolicy = (
  overrides: Partial<ProviderAdapter.ProviderAdapterRuntimePolicy> = {},
): ProviderAdapter.ProviderAdapterRuntimePolicy => ({
  runtimeMode: "approval-required",
  interactionMode: "default",
  cwd: process.cwd(),
  ...overrides,
});

export const turnMessage = (
  text: string,
  overrides: Partial<ProviderAdapter.ProviderAdapterTurnMessage> = {},
): ProviderAdapter.ProviderAdapterTurnMessage => ({
  messageId: overrides.messageId ?? MessageId.make("message:adapter-harness:1"),
  text,
  attachments: overrides.attachments ?? [],
  ...(overrides.attachedTexts === undefined ? {} : { attachedTexts: overrides.attachedTexts }),
  createdBy: overrides.createdBy ?? "user",
  creationSource: overrides.creationSource ?? "web",
  ...(overrides.scheduledTaskId === undefined
    ? {}
    : { scheduledTaskId: overrides.scheduledTaskId }),
  ...(overrides.senderThreadId === undefined ? {} : { senderThreadId: overrides.senderThreadId }),
  ...(overrides.carriedSteerMessageIds === undefined
    ? {}
    : { carriedSteerMessageIds: overrides.carriedSteerMessageIds }),
});

export const appThread = (input: {
  readonly threadId: ThreadId;
  readonly modelSelection: ModelSelection;
  readonly now: DateTime.Utc;
  readonly projectId?: ProjectId;
  readonly title?: string;
  readonly runtimeMode?: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
  readonly worktreePath?: string | null;
  readonly activeProviderThreadId?: OrchestrationV2AppThread["activeProviderThreadId"];
}): OrchestrationV2AppThread => ({
  id: input.threadId,
  createdBy: "user",
  creationSource: "web",
  projectId: input.projectId ?? ProjectId.make("project:adapter-harness"),
  title: input.title ?? "Adapter harness thread",
  providerInstanceId: input.modelSelection.instanceId,
  modelSelection: input.modelSelection,
  runtimeMode: input.runtimeMode ?? "approval-required",
  interactionMode: input.interactionMode ?? "default",
  branch: null,
  worktreePath: input.worktreePath ?? null,
  activeProviderThreadId: input.activeProviderThreadId ?? null,
  lineage: {
    parentThreadId: null,
    relationshipToParent: null,
    rootThreadId: input.threadId,
  },
  forkedFrom: null,
  createdAt: input.now,
  updatedAt: input.now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});

function summarizeAdapterEvents(
  events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
): string {
  if (events.length === 0) return "  (none)";
  return events
    .map((event, index) => {
      switch (event.type) {
        case "turn.terminal":
          return `  [${index}] turn.terminal status=${event.status} turn=${event.providerTurnId} disp=${event.threadDisposition}${event.failure ? ` failure=${event.failure.class}:${event.failure.message}` : ""}`;
        case "message.updated":
          return `  [${index}] message.updated role=${event.message.role} streaming=${event.message.streaming} text=${JSON.stringify(event.message.text.slice(0, 60))}`;
        case "turn_item.updated":
          return `  [${index}] turn_item.updated type=${event.turnItem.type} status=${event.turnItem.status} id=${event.turnItem.id}`;
        case "runtime_request.updated":
          return `  [${index}] runtime_request.updated kind=${event.runtimeRequest.kind} status=${event.runtimeRequest.status} id=${event.runtimeRequest.id}`;
        case "provider_turn.updated":
          return `  [${index}] provider_turn.updated status=${event.providerTurn.status} id=${event.providerTurn.id}`;
        case "provider_session.updated":
          return `  [${index}] provider_session.updated status=${event.providerSession.status} phase=${event.providerSession.startupPhase ?? "none"}`;
        case "provider_thread.updated":
          return `  [${index}] provider_thread.updated status=${event.providerThread.status} native=${event.providerThread.nativeThreadRef?.nativeId ?? "none"}`;
        case "subagent.updated":
          return `  [${index}] subagent.updated status=${event.subagent.status} id=${event.subagent.id}`;
        case "steer.updated":
          return `  [${index}] steer.updated status=${event.status} message=${event.messageId}`;
        default:
          return `  [${index}] ${event.type}`;
      }
    })
    .join("\n");
}

export interface OpenHarnessOptions {
  readonly threadId?: ThreadId;
  readonly providerSessionId?: ProviderSessionId;
  readonly model?: string;
  readonly modelSelection?: ModelSelection;
  readonly cwd?: string;
  readonly runtimeMode?: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
  readonly runtimePolicy?: Partial<ProviderAdapter.ProviderAdapterRuntimePolicy>;
  readonly initialTurnAllowsPromptSuggestions?: boolean;
  readonly promptSuggestions?: Effect.Effect<boolean>;
  readonly backgroundCompaction?: Effect.Effect<boolean>;
  readonly resumeFromSession?: ProviderAdapter.ProviderAdapterOpenSessionInput["resumeFromSession"];
  readonly initialNativeThreadId?: string;
  readonly requireExistingSession?: boolean;
  readonly initialProviderItemIdentityVersion?: 2;
}

export interface StartTurnOptions {
  /** The thread as the server stored it, when that is behind the adapter's latest event. */
  readonly providerThread?: OrchestrationV2ProviderThread;
  readonly runId?: RunId;
  readonly attemptId?: RunAttemptId;
  readonly rootNodeId?: NodeId;
  readonly messageId?: MessageId;
  readonly runOrdinal?: number;
  readonly providerTurnOrdinal?: number;
  readonly attachments?: ProviderAdapter.ProviderAdapterTurnMessage["attachments"];
  readonly attachedTexts?: ProviderAdapter.ProviderAdapterTurnMessage["attachedTexts"];
  readonly createdBy?: ProviderAdapter.ProviderAdapterTurnMessage["createdBy"];
  readonly creationSource?: ProviderAdapter.ProviderAdapterTurnMessage["creationSource"];
  readonly scheduledTaskId?: ProviderAdapter.ProviderAdapterTurnMessage["scheduledTaskId"];
  readonly senderThreadId?: ProviderAdapter.ProviderAdapterTurnMessage["senderThreadId"];
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: Partial<ProviderAdapter.ProviderAdapterRuntimePolicy>;
  readonly appContext?: ProviderAdapter.ProviderAdapterTurnInput["appContext"];
  readonly inlineContextLength?: number;
  readonly onPromptOffer?: ProviderAdapter.ProviderAdapterTurnInput["onPromptOffer"];
  readonly bareCommand?: ProviderAdapter.ProviderAdapterTurnInput["bareCommand"];
  readonly nativeThreadHasTurns?: boolean;
  readonly restartContinuationOfRunId?: RunId;
  readonly carriedSteerMessageIds?: ReadonlyArray<MessageId>;
}

export interface TurnHandle {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly attemptId: RunAttemptId;
  readonly rootNodeId: NodeId;
  readonly messageId: MessageId;
  readonly runOrdinal: number;
  readonly providerTurnOrdinal: number;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly input: ProviderAdapter.ProviderAdapterTurnInput;
  /** Resolves the adapter's `ProviderTurnId` once emitted on `provider_turn.updated` or `turn.terminal`. */
  readonly providerTurnId: Effect.Effect<ProviderTurnId | undefined>;
  /** Waits until the adapter emits `provider_turn.updated` for this turn attempt. */
  readonly awaitStarted: () => Effect.Effect<OrchestrationV2ProviderTurn, AdapterHarnessWaitError>;
  readonly awaitTerminal: () => Effect.Effect<TurnTerminalEvent, AdapterHarnessWaitError>;
  readonly interrupt: (options?: {
    readonly providerTurnId?: ProviderTurnId;
    readonly requestRuntimeRestart?: boolean;
  }) => Effect.Effect<void, ProviderAdapter.ProviderAdapterError | AdapterHarnessWaitError>;
  readonly steer: (
    text: string,
    options?: {
      readonly messageId?: MessageId;
      readonly attachedTexts?: ProviderAdapter.ProviderAdapterTurnMessage["attachedTexts"];
      readonly requeuedIfUnread?: boolean;
      readonly providerTurnId?: ProviderTurnId;
      readonly modelSelection?: ModelSelection;
      readonly appContext?: ProviderAdapter.ProviderAdapterTurnInput["appContext"];
    },
  ) => Effect.Effect<MessageId, ProviderAdapter.ProviderAdapterError | AdapterHarnessWaitError>;
  readonly awaitRequest: (
    predicate?: (request: OrchestrationV2RuntimeRequest) => boolean,
  ) => Effect.Effect<OrchestrationV2RuntimeRequest, AdapterHarnessWaitError>;
  readonly respond: (
    response: ProviderAdapter.ProviderAdapterRuntimeRequestResponseInput,
  ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterError>;
}

export interface ThreadHandle {
  readonly threadId: ThreadId;
  readonly currentProviderThread: () => OrchestrationV2ProviderThread;
  readonly appThread: OrchestrationV2AppThread;
  readonly startTurn: (
    text: string,
    options?: StartTurnOptions,
  ) => Effect.Effect<TurnHandle, ProviderAdapter.ProviderAdapterError>;
  /** Starts a turn and waits for its `turn.terminal` event. */
  readonly turn: (
    text: string,
    options?: StartTurnOptions,
  ) => Effect.Effect<
    { readonly turn: TurnHandle; readonly terminal: TurnTerminalEvent },
    ProviderAdapter.ProviderAdapterError | AdapterHarnessWaitError
  >;
  readonly resume: (options?: {
    readonly modelSelection?: ModelSelection;
    readonly runtimePolicy?: Partial<ProviderAdapter.ProviderAdapterRuntimePolicy>;
    readonly importedNativeSession?: boolean;
    readonly restartContinuationRunId?: RunId;
  }) => Effect.Effect<OrchestrationV2ProviderThread, ProviderAdapter.ProviderAdapterError>;
  readonly rollback: (
    target?: ProviderAdapter.ProviderAdapterRollbackTarget,
    providerThreadTurns?: ReadonlyArray<OrchestrationV2ProviderTurn>,
  ) => Effect.Effect<
    ProviderAdapter.ProviderAdapterThreadSnapshot,
    ProviderAdapter.ProviderAdapterError
  >;
  readonly fork: (options?: {
    readonly targetThreadId?: ThreadId;
    readonly providerTurnId?: ProviderTurnId;
    readonly sourceProviderTurns?: ReadonlyArray<OrchestrationV2ProviderTurn>;
    readonly modelSelection?: ModelSelection;
    readonly runtimePolicy?: Partial<ProviderAdapter.ProviderAdapterRuntimePolicy>;
  }) => Effect.Effect<OrchestrationV2ProviderThread, ProviderAdapter.ProviderAdapterError>;
  readonly applyModel: (
    model: string | ModelSelection,
  ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterError>;
  readonly applyTitle: (title: string) => Effect.Effect<void, ProviderAdapter.ProviderAdapterError>;
  readonly compact: (
    text?: string,
    options?: StartTurnOptions,
  ) => Effect.Effect<TurnHandle, ProviderAdapter.ProviderAdapterError>;
  readonly readSnapshot: () => Effect.Effect<
    ProviderAdapter.ProviderAdapterThreadSnapshot,
    ProviderAdapter.ProviderAdapterError
  >;
}

export interface AdapterHarness {
  readonly adapter: ProviderAdapter.ProviderAdapter["Service"];
  readonly session: ProviderAdapter.ProviderAdapterSessionRuntime;
  readonly capabilities: ProviderAdapter.ProviderAdapterSessionRuntime["providerSession"]["capabilities"];
  readonly defaultThreadId: ThreadId;
  readonly defaultModelSelection: ModelSelection;
  readonly defaultRuntimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy;
  readonly ensureThread: (options?: {
    readonly threadId?: ThreadId;
    readonly title?: string;
    readonly modelSelection?: ModelSelection;
    readonly runtimePolicy?: Partial<ProviderAdapter.ProviderAdapterRuntimePolicy>;
    readonly existingProviderThread?: OrchestrationV2ProviderThread;
    readonly forceNewNativeThread?: boolean;
  }) => Effect.Effect<ThreadHandle, ProviderAdapter.ProviderAdapterError>;
  readonly events: () => ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>;
  readonly eventsOf: <Type extends ProviderAdapter.ProviderAdapterEvent["type"]>(
    type: Type,
  ) => ReadonlyArray<Extract<ProviderAdapter.ProviderAdapterEvent, { readonly type: Type }>>;
  readonly assistantText: (turn?: Pick<TurnHandle, "runId" | "threadId">) => string;
  readonly turnItems: (
    turn?: Pick<TurnHandle, "runId" | "threadId">,
  ) => ReadonlyArray<OrchestrationV2TurnItem>;
  readonly requests: () => ReadonlyArray<OrchestrationV2RuntimeRequest>;
  readonly subagents: () => ReadonlyArray<OrchestrationV2Subagent>;
  readonly terminals: () => ReadonlyArray<TurnTerminalEvent>;
  readonly providerTurns: () => ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly awaitEvent: <
    A extends ProviderAdapter.ProviderAdapterEvent = ProviderAdapter.ProviderAdapterEvent,
  >(
    predicate: (event: ProviderAdapter.ProviderAdapterEvent) => event is A,
    label?: string,
  ) => Effect.Effect<A, AdapterHarnessWaitError>;
  readonly awaitEventOf: <Type extends ProviderAdapter.ProviderAdapterEvent["type"]>(
    type: Type,
    predicate?: (
      event: Extract<ProviderAdapter.ProviderAdapterEvent, { readonly type: Type }>,
    ) => boolean,
    label?: string,
  ) => Effect.Effect<
    Extract<ProviderAdapter.ProviderAdapterEvent, { readonly type: Type }>,
    AdapterHarnessWaitError
  >;
  readonly awaitMatchingEvent: (
    predicate: (event: ProviderAdapter.ProviderAdapterEvent) => boolean,
    label?: string,
  ) => Effect.Effect<ProviderAdapter.ProviderAdapterEvent, AdapterHarnessWaitError>;
  readonly awaitTerminal: (
    turn: Pick<TurnHandle, "runOrdinal" | "providerThread">,
  ) => Effect.Effect<TurnTerminalEvent, AdapterHarnessWaitError>;
  readonly awaitRequest: (
    predicate?: (request: OrchestrationV2RuntimeRequest) => boolean,
  ) => Effect.Effect<OrchestrationV2RuntimeRequest, AdapterHarnessWaitError>;
  readonly awaitStreamExit: () => Effect.Effect<
    Exit.Exit<void, ProviderAdapter.ProviderAdapterError>
  >;
  readonly assertCanonicalInvariants: (options?: {
    readonly allowUnsettledRequests?: boolean;
  }) => Effect.Effect<void, AdapterHarnessInvariantError>;
  readonly formatEventLog: () => string;
}

interface PendingWaiter {
  readonly label: string;
  readonly predicate: (event: ProviderAdapter.ProviderAdapterEvent) => boolean;
  readonly deferred: Deferred.Deferred<
    ProviderAdapter.ProviderAdapterEvent,
    AdapterHarnessWaitError
  >;
}

/**
 * Opens an adapter session inside the current Scope, attaches a reactive event
 * collector before returning, and exposes ergonomic thread/turn handles plus
 * canonical contract invariant checks.
 */
export const open = Effect.fn("AdapterHarness.open")(function* (
  adapter: ProviderAdapter.ProviderAdapter["Service"],
  options: OpenHarnessOptions = {},
): Effect.fn.Return<AdapterHarness, ProviderAdapter.ProviderAdapterError, Scope.Scope> {
  const now = yield* DateTime.now;
  const defaultThreadId = options.threadId ?? ThreadId.make(`thread:harness:${adapter.driver}`);
  const providerSessionId =
    options.providerSessionId ?? ProviderSessionId.make(`session:harness:${adapter.driver}`);
  const defaultModelSelection: ModelSelection = options.modelSelection ?? {
    instanceId: adapter.instanceId ?? ProviderInstanceId.make(adapter.driver),
    model: options.model ?? "test-model",
  };
  const defaultRuntimePolicy = runtimePolicy({
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.runtimeMode === undefined ? {} : { runtimeMode: options.runtimeMode }),
    ...(options.interactionMode === undefined ? {} : { interactionMode: options.interactionMode }),
    ...options.runtimePolicy,
  });

  const session = yield* adapter.openSession({
    threadId: defaultThreadId,
    providerSessionId,
    modelSelection: defaultModelSelection,
    runtimePolicy: defaultRuntimePolicy,
    initialTurnAllowsPromptSuggestions: options.initialTurnAllowsPromptSuggestions === true,
    ...(options.promptSuggestions === undefined
      ? {}
      : { promptSuggestions: options.promptSuggestions }),
    ...(options.backgroundCompaction === undefined
      ? {}
      : { backgroundCompaction: options.backgroundCompaction }),
    ...(options.resumeFromSession === undefined
      ? {}
      : { resumeFromSession: options.resumeFromSession }),
    ...(options.initialNativeThreadId === undefined
      ? {}
      : { initialNativeThreadId: options.initialNativeThreadId }),
    ...(options.requireExistingSession === true ? { requireExistingSession: true } : {}),
    ...(options.initialProviderItemIdentityVersion === undefined
      ? {}
      : { initialProviderItemIdentityVersion: options.initialProviderItemIdentityVersion }),
  });

  const recorded: Array<ProviderAdapter.ProviderAdapterEvent> = [];
  const waiters: Array<PendingWaiter> = [];
  const streamExitDeferred =
    yield* Deferred.make<Exit.Exit<void, ProviderAdapter.ProviderAdapterError>>();
  let streamExit: Exit.Exit<void, ProviderAdapter.ProviderAdapterError> | undefined;

  const notifyWaiters = (event: ProviderAdapter.ProviderAdapterEvent) =>
    Effect.suspend(() => {
      const remaining: Array<PendingWaiter> = [];
      const matched: Array<PendingWaiter> = [];
      for (const waiter of waiters) {
        if (waiter.predicate(event)) {
          matched.push(waiter);
        } else {
          remaining.push(waiter);
        }
      }
      waiters.length = 0;
      waiters.push(...remaining);
      return Effect.forEach(matched, (waiter) => Deferred.succeed(waiter.deferred, event), {
        discard: true,
      });
    });

  const failPendingWaiters = (exit: Exit.Exit<void, ProviderAdapter.ProviderAdapterError>) =>
    Effect.suspend(() => {
      const pending = waiters.splice(0, waiters.length);
      const reason = Exit.isFailure(exit)
        ? `event stream failed with ${Cause.pretty(exit.cause)}`
        : "event stream ended cleanly before a matching event arrived";
      const summary = summarizeAdapterEvents(recorded);
      return Effect.forEach(
        pending,
        (waiter) =>
          Deferred.fail(
            waiter.deferred,
            new AdapterHarnessWaitError({
              waitingFor: waiter.label,
              reason,
              eventSummary: summary,
              ...(Exit.isFailure(exit) ? { cause: Cause.squash(exit.cause) } : {}),
            }),
          ),
        { discard: true },
      );
    });

  const latestProviderThreadById = new Map<string, OrchestrationV2ProviderThread>();
  const latestTurnItemsById = new Map<string, OrchestrationV2TurnItem>();
  const latestRequestsById = new Map<string, OrchestrationV2RuntimeRequest>();
  const latestSubagentsById = new Map<string, OrchestrationV2Subagent>();
  const latestProviderTurnsById = new Map<string, OrchestrationV2ProviderTurn>();
  const respondedRequestIds = new Set<string>();
  let derivedSyncedCount = 0;

  const applyDerivedEvent = (event: ProviderAdapter.ProviderAdapterEvent) => {
    switch (event.type) {
      case "provider_thread.updated":
        latestProviderThreadById.set(event.providerThread.id, event.providerThread);
        break;
      case "turn_item.updated":
        latestTurnItemsById.set(event.turnItem.id, event.turnItem);
        break;
      case "runtime_request.updated":
        latestRequestsById.set(event.runtimeRequest.id, event.runtimeRequest);
        break;
      case "subagent.updated":
        latestSubagentsById.set(event.subagent.id, event.subagent);
        break;
      case "provider_turn.updated":
        latestProviderTurnsById.set(event.providerTurn.id, event.providerTurn);
        break;
    }
  };

  const syncDerivedMaps = () => {
    while (derivedSyncedCount < recorded.length) {
      applyDerivedEvent(recorded[derivedSyncedCount]!);
      derivedSyncedCount += 1;
    }
  };

  const collectorFiber = yield* Stream.runForEach(session.events, (event) =>
    Effect.sync(() => {
      recorded.push(event);
      syncDerivedMaps();
      if (event.type === "turn_item.updated") session.onTurnItemDelivered?.(event.turnItem);
    }).pipe(Effect.andThen(notifyWaiters(event))),
  ).pipe(
    Effect.exit,
    Effect.flatMap((exit) =>
      Effect.sync(() => {
        streamExit = exit;
      }).pipe(
        Effect.andThen(Deferred.succeed(streamExitDeferred, exit)),
        Effect.andThen(failPendingWaiters(exit)),
      ),
    ),
    Effect.forkScoped({ startImmediately: true }),
  );

  yield* Effect.addFinalizer(() => Fiber.interrupt(collectorFiber));

  const streamEndedError = (
    exit: Exit.Exit<void, ProviderAdapter.ProviderAdapterError>,
    label: string,
  ): AdapterHarnessWaitError =>
    new AdapterHarnessWaitError({
      waitingFor: label,
      reason: Exit.isFailure(exit)
        ? `event stream already failed with ${Cause.pretty(exit.cause)}`
        : "event stream already ended before a matching event arrived",
      eventSummary: summarizeAdapterEvents(recorded),
      ...(Exit.isFailure(exit) ? { cause: Cause.squash(exit.cause) } : {}),
    });

  const awaitMatchingEvent = (
    predicate: (event: ProviderAdapter.ProviderAdapterEvent) => boolean,
    label = "matching adapter event",
  ): Effect.Effect<ProviderAdapter.ProviderAdapterEvent, AdapterHarnessWaitError> =>
    Effect.suspend(() => {
      const existing = recorded.find(predicate);
      if (existing !== undefined) return Effect.succeed(existing);
      if (streamExit !== undefined) {
        return Effect.fail(streamEndedError(streamExit, label));
      }
      return Deferred.make<ProviderAdapter.ProviderAdapterEvent, AdapterHarnessWaitError>().pipe(
        Effect.flatMap((deferred) => {
          const raced = recorded.find(predicate);
          if (raced !== undefined) return Effect.succeed(raced);
          if (streamExit !== undefined) {
            return Effect.fail(streamEndedError(streamExit, label));
          }
          waiters.push({ label, predicate, deferred });
          return Deferred.await(deferred);
        }),
      );
    });

  const awaitEvent = <
    A extends ProviderAdapter.ProviderAdapterEvent = ProviderAdapter.ProviderAdapterEvent,
  >(
    predicate: (event: ProviderAdapter.ProviderAdapterEvent) => event is A,
    label?: string,
  ): Effect.Effect<A, AdapterHarnessWaitError> =>
    awaitMatchingEvent(predicate, label) as Effect.Effect<A, AdapterHarnessWaitError>;

  const awaitEventOf: AdapterHarness["awaitEventOf"] = <
    Type extends ProviderAdapter.ProviderAdapterEvent["type"],
  >(
    type: Type,
    predicate?: (
      event: Extract<ProviderAdapter.ProviderAdapterEvent, { readonly type: Type }>,
    ) => boolean,
    label?: string,
  ) =>
    awaitEvent(
      (event): event is Extract<ProviderAdapter.ProviderAdapterEvent, { readonly type: Type }> =>
        event.type === type &&
        (predicate === undefined ||
          predicate(
            event as Extract<ProviderAdapter.ProviderAdapterEvent, { readonly type: Type }>,
          )),
      label ?? type,
    );

  const awaitTerminal = (
    turn: Pick<TurnHandle, "runOrdinal" | "providerThread">,
  ): Effect.Effect<TurnTerminalEvent, AdapterHarnessWaitError> =>
    awaitEvent(
      (event): event is TurnTerminalEvent =>
        event.type === "turn.terminal" &&
        event.providerThreadId === turn.providerThread.id &&
        event.runOrdinal === turn.runOrdinal,
      `turn.terminal (thread=${turn.providerThread.id}, runOrdinal=${turn.runOrdinal})`,
    );

  const awaitRequest = (
    predicate: (
      request: OrchestrationV2RuntimeRequest,
      eventThreadId: ThreadId | undefined,
    ) => boolean = () => true,
  ): Effect.Effect<OrchestrationV2RuntimeRequest, AdapterHarnessWaitError> =>
    awaitEvent(
      (
        event,
      ): event is Extract<
        ProviderAdapter.ProviderAdapterEvent,
        { readonly type: "runtime_request.updated" }
      > =>
        event.type === "runtime_request.updated" &&
        event.runtimeRequest.status === "pending" &&
        predicate(event.runtimeRequest, event.threadId),
      "pending runtime_request.updated",
    ).pipe(Effect.map((event) => event.runtimeRequest));

  const eventsOf = <Type extends ProviderAdapter.ProviderAdapterEvent["type"]>(
    type: Type,
  ): ReadonlyArray<Extract<ProviderAdapter.ProviderAdapterEvent, { readonly type: Type }>> =>
    recorded.filter(
      (event): event is Extract<ProviderAdapter.ProviderAdapterEvent, { readonly type: Type }> =>
        event.type === type,
    );

  const assistantText = (turn?: Pick<TurnHandle, "runId" | "threadId">): string => {
    const latestMessages = new Map<string, string>();
    for (const event of recorded) {
      if (event.type !== "message.updated" || event.message.role !== "assistant") continue;
      if (turn !== undefined) {
        if (event.message.threadId !== turn.threadId) continue;
        if (event.message.runId !== null && event.message.runId !== turn.runId) continue;
      }
      latestMessages.set(event.message.id, event.message.text);
    }
    if (latestMessages.size > 0) return [...latestMessages.values()].join("\n");
    syncDerivedMaps();
    const itemTexts: Array<string> = [];
    for (const item of latestTurnItemsById.values()) {
      if (item.type !== "assistant_message") continue;
      if (turn !== undefined && item.runId !== turn.runId) continue;
      itemTexts.push(item.text);
    }
    return itemTexts.join("\n");
  };

  let nextThreadIndex = 0;

  const ensureThread: AdapterHarness["ensureThread"] = Effect.fn("AdapterHarness.ensureThread")(
    function* (threadOptions = {}) {
      const index = ++nextThreadIndex;
      const threadId =
        threadOptions.threadId ??
        (index === 1 ? defaultThreadId : ThreadId.make(`${defaultThreadId}:${index}`));
      const modelSelection = threadOptions.modelSelection ?? defaultModelSelection;
      const policy = runtimePolicy({
        ...defaultRuntimePolicy,
        ...threadOptions.runtimePolicy,
      });
      const initialProviderThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy: policy,
        providerSessionId,
        ...(threadOptions.title === undefined ? {} : { title: threadOptions.title }),
        ...(threadOptions.existingProviderThread === undefined
          ? {}
          : { existingProviderThread: threadOptions.existingProviderThread }),
        ...(threadOptions.forceNewNativeThread === undefined
          ? {}
          : { forceNewNativeThread: threadOptions.forceNewNativeThread }),
      });

      let currentProviderThread = initialProviderThread;
      let appliedProviderThreadEventIndex = recorded.length - 1;
      const setAuthoritativeProviderThread = (next: OrchestrationV2ProviderThread) => {
        currentProviderThread = next;
        appliedProviderThreadEventIndex = recorded.length - 1;
      };
      const refreshProviderThread = () => {
        syncDerivedMaps();
        for (let i = appliedProviderThreadEventIndex + 1; i < recorded.length; i += 1) {
          const event = recorded[i]!;
          if (
            event.type === "provider_thread.updated" &&
            event.providerThread.id === currentProviderThread.id
          ) {
            currentProviderThread = event.providerThread;
          }
        }
        appliedProviderThreadEventIndex = recorded.length - 1;
        return currentProviderThread;
      };

      const thread = appThread({
        threadId,
        modelSelection,
        now,
        ...(threadOptions.title === undefined ? {} : { title: threadOptions.title }),
        runtimeMode: policy.runtimeMode,
        interactionMode: policy.interactionMode,
        worktreePath: policy.cwd,
        activeProviderThreadId: initialProviderThread.id,
      });

      let ordinalCounter = 0;
      let steerCounter = 0;

      const buildTurnInput = (
        text: string,
        turnOptions: StartTurnOptions = {},
      ): {
        readonly input: ProviderAdapter.ProviderAdapterTurnInput;
        readonly runOrdinal: number;
        readonly providerTurnOrdinal: number;
      } => {
        const latest = turnOptions.providerThread ?? refreshProviderThread();
        const ordinal = turnOptions.runOrdinal ?? ++ordinalCounter;
        if (ordinal > ordinalCounter) {
          ordinalCounter = ordinal;
        }
        const providerTurnOrdinal = turnOptions.providerTurnOrdinal ?? ordinal;
        const runId = turnOptions.runId ?? RunId.make(`run:${threadId}:${ordinal}`);
        const attemptId =
          turnOptions.attemptId ?? RunAttemptId.make(`attempt:${threadId}:${ordinal}`);
        const rootNodeId = turnOptions.rootNodeId ?? NodeId.make(`node:${threadId}:${ordinal}`);
        const messageId = turnOptions.messageId ?? MessageId.make(`message:${threadId}:${ordinal}`);
        const turnModel = turnOptions.modelSelection ?? modelSelection;
        const turnPolicy = runtimePolicy({ ...policy, ...turnOptions.runtimePolicy });
        const input: ProviderAdapter.ProviderAdapterTurnInput = {
          appThread: thread,
          threadId,
          runId,
          runOrdinal: ordinal,
          providerTurnOrdinal,
          attemptId,
          rootNodeId,
          providerThread: latest,
          message: turnMessage(text, {
            messageId,
            ...(turnOptions.attachments === undefined
              ? {}
              : { attachments: turnOptions.attachments }),
            ...(turnOptions.attachedTexts === undefined
              ? {}
              : { attachedTexts: turnOptions.attachedTexts }),
            ...(turnOptions.createdBy === undefined ? {} : { createdBy: turnOptions.createdBy }),
            ...(turnOptions.creationSource === undefined
              ? {}
              : { creationSource: turnOptions.creationSource }),
            ...(turnOptions.scheduledTaskId === undefined
              ? {}
              : { scheduledTaskId: turnOptions.scheduledTaskId }),
            ...(turnOptions.senderThreadId === undefined
              ? {}
              : { senderThreadId: turnOptions.senderThreadId }),
            ...(turnOptions.carriedSteerMessageIds === undefined
              ? {}
              : { carriedSteerMessageIds: turnOptions.carriedSteerMessageIds }),
          }),
          modelSelection: turnModel,
          runtimePolicy: turnPolicy,
          ...(turnOptions.appContext === undefined ? {} : { appContext: turnOptions.appContext }),
          ...(turnOptions.inlineContextLength === undefined
            ? {}
            : { inlineContextLength: turnOptions.inlineContextLength }),
          ...(turnOptions.onPromptOffer === undefined
            ? {}
            : { onPromptOffer: turnOptions.onPromptOffer }),
          ...(turnOptions.bareCommand === undefined
            ? {}
            : { bareCommand: turnOptions.bareCommand }),
          ...(turnOptions.nativeThreadHasTurns === undefined
            ? {}
            : { nativeThreadHasTurns: turnOptions.nativeThreadHasTurns }),
          ...(turnOptions.restartContinuationOfRunId === undefined
            ? {}
            : { restartContinuationOfRunId: turnOptions.restartContinuationOfRunId }),
        };
        return { input, runOrdinal: ordinal, providerTurnOrdinal };
      };

      const makeTurnHandle = (
        input: ProviderAdapter.ProviderAdapterTurnInput,
        runOrdinal: number,
        providerTurnOrdinal: number,
      ): TurnHandle => {
        const findTurnIdSync = (): ProviderTurnId | undefined => {
          for (let index = recorded.length - 1; index >= 0; index -= 1) {
            const event = recorded[index]!;
            if (
              event.type === "provider_turn.updated" &&
              event.providerTurn.providerThreadId === input.providerThread.id &&
              event.providerTurn.runAttemptId === input.attemptId
            ) {
              return event.providerTurn.id;
            }
            if (
              event.type === "turn.terminal" &&
              event.providerThreadId === input.providerThread.id &&
              event.runOrdinal === runOrdinal
            ) {
              return event.providerTurnId;
            }
          }
          return undefined;
        };
        const resolveTurnId = Effect.sync(findTurnIdSync);

        const awaitStarted = (): Effect.Effect<
          OrchestrationV2ProviderTurn,
          AdapterHarnessWaitError
        > =>
          awaitEvent(
            (
              event,
            ): event is Extract<
              ProviderAdapter.ProviderAdapterEvent,
              { readonly type: "provider_turn.updated" }
            > =>
              event.type === "provider_turn.updated" &&
              event.providerTurn.providerThreadId === input.providerThread.id &&
              event.providerTurn.runAttemptId === input.attemptId,
            `provider_turn.updated (thread=${input.providerThread.id}, attempt=${input.attemptId})`,
          ).pipe(Effect.map((event) => event.providerTurn));

        const resolveOrAwaitTurnId = (
          explicit: ProviderTurnId | undefined,
        ): Effect.Effect<ProviderTurnId, AdapterHarnessWaitError> => {
          if (explicit !== undefined) return Effect.succeed(explicit);
          return resolveTurnId.pipe(
            Effect.filterOrElse(
              (discovered): discovered is ProviderTurnId => discovered !== undefined,
              () => awaitStarted().pipe(Effect.map((turn) => turn.id)),
            ),
          );
        };

        return {
          threadId,
          runId: input.runId,
          attemptId: input.attemptId,
          rootNodeId: input.rootNodeId,
          messageId: input.message.messageId,
          runOrdinal,
          providerTurnOrdinal,
          providerThread: input.providerThread,
          input,
          providerTurnId: resolveTurnId,
          awaitStarted,
          awaitTerminal: () => awaitTerminal({ runOrdinal, providerThread: input.providerThread }),
          interrupt: (interruptOptions = {}) =>
            resolveOrAwaitTurnId(interruptOptions.providerTurnId).pipe(
              Effect.flatMap((providerTurnId) =>
                session.interruptTurn({
                  providerThread: refreshProviderThread(),
                  providerTurnId,
                  ...(interruptOptions.requestRuntimeRestart === undefined
                    ? {}
                    : { requestRuntimeRestart: interruptOptions.requestRuntimeRestart }),
                }),
              ),
            ),
          steer: (steerText, steerOptions = {}) =>
            resolveOrAwaitTurnId(steerOptions.providerTurnId).pipe(
              Effect.flatMap((providerTurnId) => {
                const messageId =
                  steerOptions.messageId ??
                  MessageId.make(`message:${threadId}:steer:${++steerCounter}`);
                return session
                  .steerTurn({
                    threadId,
                    runId: input.runId,
                    providerThread: refreshProviderThread(),
                    providerTurnId,
                    message: turnMessage(steerText, {
                      messageId,
                      attachedTexts: steerOptions.attachedTexts,
                    }),
                    ...(steerOptions.requeuedIfUnread === undefined
                      ? {}
                      : { requeuedIfUnread: steerOptions.requeuedIfUnread }),
                    ...(steerOptions.modelSelection === undefined
                      ? {}
                      : { modelSelection: steerOptions.modelSelection }),
                    ...(steerOptions.appContext === undefined
                      ? {}
                      : { appContext: steerOptions.appContext }),
                  })
                  .pipe(Effect.as(messageId));
              }),
            ),
          awaitRequest: (predicate) =>
            awaitRequest((request, eventThreadId) => {
              if (eventThreadId !== undefined && eventThreadId !== threadId) return false;
              const knownTurnId = findTurnIdSync();
              const belongsToTurn =
                request.nodeId === input.rootNodeId ||
                (knownTurnId !== undefined && request.providerTurnId === knownTurnId);
              if (!belongsToTurn) return false;
              syncDerivedMaps();
              const latest = latestRequestsById.get(request.id);
              if ((latest?.status ?? request.status) !== "pending") return false;
              return predicate === undefined || predicate(request);
            }),
          respond: (response) =>
            session.respondToRuntimeRequest(response).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  respondedRequestIds.add(response.requestId);
                }),
              ),
            ),
        };
      };

      const startTurn: ThreadHandle["startTurn"] = Effect.fn("AdapterHarness.startTurn")(function* (
        text,
        turnOptions = {},
      ) {
        const built = buildTurnInput(text, turnOptions);
        yield* session.startTurn(built.input);
        return makeTurnHandle(built.input, built.runOrdinal, built.providerTurnOrdinal);
      });

      const handle: ThreadHandle = {
        threadId,
        currentProviderThread: refreshProviderThread,
        appThread: thread,
        startTurn,
        turn: (text, turnOptions) =>
          startTurn(text, turnOptions).pipe(
            Effect.flatMap((turn) =>
              turn.awaitTerminal().pipe(Effect.map((terminal) => ({ turn, terminal }))),
            ),
          ),
        resume: (resumeOptions = {}) =>
          session
            .resumeThread({
              providerThread: refreshProviderThread(),
              threadId,
              modelSelection: resumeOptions.modelSelection ?? modelSelection,
              runtimePolicy: runtimePolicy({ ...policy, ...resumeOptions.runtimePolicy }),
              ...(resumeOptions.importedNativeSession === undefined
                ? {}
                : { importedNativeSession: resumeOptions.importedNativeSession }),
              ...(resumeOptions.restartContinuationRunId === undefined
                ? {}
                : { restartContinuationRunId: resumeOptions.restartContinuationRunId }),
            })
            .pipe(
              Effect.tap((resumed) =>
                Effect.sync(() => {
                  setAuthoritativeProviderThread(resumed);
                }),
              ),
            ),
        rollback: (target, providerThreadTurns) => {
          syncDerivedMaps();
          const latest = refreshProviderThread();
          const turns =
            providerThreadTurns ??
            [...latestProviderTurnsById.values()].filter(
              (candidate) => candidate.providerThreadId === latest.id,
            );
          return session
            .rollbackThread({
              providerThread: latest,
              target: target ?? {
                type: "thread_start",
                checkpointId: CheckpointId.make(`checkpoint:${threadId}:0`),
                appRunOrdinal: 0,
              },
              providerThreadTurns: turns,
            })
            .pipe(
              Effect.tap((snapshot) =>
                Effect.sync(() => {
                  setAuthoritativeProviderThread(snapshot.providerThread);
                }),
              ),
            );
        },
        fork: (forkOptions = {}) => {
          syncDerivedMaps();
          const latest = refreshProviderThread();
          const turns =
            forkOptions.sourceProviderTurns ??
            [...latestProviderTurnsById.values()].filter(
              (candidate) => candidate.providerThreadId === latest.id,
            );
          return session.forkThread({
            sourceProviderThread: latest,
            sourceProviderTurns: turns,
            targetThreadId:
              forkOptions.targetThreadId ?? ThreadId.make(`${threadId}:fork:${index}`),
            ...(forkOptions.providerTurnId === undefined
              ? {}
              : { providerTurnId: forkOptions.providerTurnId }),
            ...(forkOptions.modelSelection === undefined
              ? {}
              : { modelSelection: forkOptions.modelSelection }),
            ...(forkOptions.runtimePolicy === undefined
              ? {}
              : { runtimePolicy: runtimePolicy({ ...policy, ...forkOptions.runtimePolicy }) }),
          });
        },
        applyModel: (model) => {
          const nextSelection: ModelSelection =
            typeof model === "string" ? { instanceId: modelSelection.instanceId, model } : model;
          if (session.applyModelSelection === undefined) {
            return Effect.fail(
              new ProviderAdapter.ProviderAdapterProtocolError({
                driver: adapter.driver,
                detail: `${adapter.driver} session does not implement applyModelSelection`,
              }),
            );
          }
          return session.applyModelSelection({
            providerThread: refreshProviderThread(),
            modelSelection: nextSelection,
          });
        },
        applyTitle: (title) => {
          if (session.applyThreadTitle === undefined) {
            return Effect.fail(
              new ProviderAdapter.ProviderAdapterProtocolError({
                driver: adapter.driver,
                detail: `${adapter.driver} session does not implement applyThreadTitle`,
              }),
            );
          }
          return session.applyThreadTitle({
            providerThread: refreshProviderThread(),
            title,
          });
        },
        compact: Effect.fn("AdapterHarness.compact")(function* (
          text = "/compact",
          compactOptions = {},
        ) {
          if (session.compactThread === undefined) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver: adapter.driver,
              detail: `${adapter.driver} session does not implement compactThread`,
            });
          }
          const built = buildTurnInput(text, compactOptions);
          yield* session.compactThread(built.input);
          return makeTurnHandle(built.input, built.runOrdinal, built.providerTurnOrdinal);
        }),
        readSnapshot: () => session.readThreadSnapshot({ providerThread: refreshProviderThread() }),
      };

      return handle;
    },
  );

  const assertCanonicalInvariants: AdapterHarness["assertCanonicalInvariants"] = (
    invariantOptions = {},
  ) =>
    Effect.suspend(() => {
      syncDerivedMaps();
      const violations: Array<string> = [];
      const seenTerminals = new Set<string>();
      const terminalsByProviderTurnId = new Map<string, TurnTerminalEvent>();
      for (const [index, event] of recorded.entries()) {
        if (event.driver !== adapter.driver) {
          violations.push(
            `event[${index}] (${event.type}) has driver="${event.driver}", expected "${adapter.driver}"`,
          );
        }
        if (event.type === "turn.terminal") {
          const key = `${event.providerThreadId}:${event.providerTurnId}`;
          if (seenTerminals.has(key)) {
            violations.push(`duplicate turn.terminal emitted for ${key}`);
          }
          seenTerminals.add(key);
          terminalsByProviderTurnId.set(event.providerTurnId, event);
          if (event.status === "failed" && event.failure === null) {
            violations.push(`turn.terminal for ${key} has status="failed" with null failure`);
          }
          if (event.status !== "failed" && event.failure !== null) {
            violations.push(`turn.terminal for ${key} has non-failed status with non-null failure`);
          }
        }
      }
      if (!invariantOptions.allowUnsettledRequests && seenTerminals.size > 0) {
        const providerTurnIdByNodeId = new Map<string, ProviderTurnId>();
        for (const turn of latestProviderTurnsById.values()) {
          providerTurnIdByNodeId.set(turn.nodeId, turn.id);
        }
        for (const request of latestRequestsById.values()) {
          if (request.status !== "pending" || respondedRequestIds.has(request.id)) {
            continue;
          }
          const owningTurnId =
            request.providerTurnId ?? providerTurnIdByNodeId.get(request.nodeId) ?? null;
          if (owningTurnId !== null) {
            const owningTerminal = terminalsByProviderTurnId.get(owningTurnId);
            if (owningTerminal === undefined) {
              continue;
            }
            if ((owningTerminal.retainedRuntimeRequestIds ?? []).includes(request.id)) {
              continue;
            }
          } else {
            const retainedByAnyTerminal = [...terminalsByProviderTurnId.values()].some((terminal) =>
              (terminal.retainedRuntimeRequestIds ?? []).includes(request.id),
            );
            if (retainedByAnyTerminal) {
              continue;
            }
          }
          violations.push(
            `runtime request ${request.id} (${request.kind}) remained pending and unanswered after turn.terminal without being in retainedRuntimeRequestIds`,
          );
        }
      }
      if (violations.length > 0) {
        return Effect.fail(
          new AdapterHarnessInvariantError({
            violations,
            eventSummary: summarizeAdapterEvents(recorded),
          }),
        );
      }
      return Effect.void;
    });

  return {
    adapter,
    session,
    capabilities: session.providerSession.capabilities,
    defaultThreadId,
    defaultModelSelection,
    defaultRuntimePolicy,
    ensureThread,
    events: () => recorded.slice(),
    eventsOf,
    assistantText,
    turnItems: (turn) => {
      syncDerivedMaps();
      const items = [...latestTurnItemsById.values()];
      return turn === undefined
        ? items
        : items.filter((item) => item.runId === turn.runId && item.threadId === turn.threadId);
    },
    requests: () => {
      syncDerivedMaps();
      return [...latestRequestsById.values()];
    },
    subagents: () => {
      syncDerivedMaps();
      return [...latestSubagentsById.values()];
    },
    terminals: () => eventsOf("turn.terminal"),
    providerTurns: () => {
      syncDerivedMaps();
      return [...latestProviderTurnsById.values()];
    },
    awaitEvent,
    awaitEventOf,
    awaitMatchingEvent,
    awaitTerminal,
    awaitRequest,
    awaitStreamExit: () => Deferred.await(streamExitDeferred),
    assertCanonicalInvariants,
    formatEventLog: () => summarizeAdapterEvents(recorded),
  };
});
