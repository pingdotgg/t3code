import {
  CommandId,
  ProviderSessionId,
  type ProviderThreadId,
  type ProviderTurnId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2PromptSuggestion,
  OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2RestartCancelledBackgroundWork as Work,
  type OrchestrationV2ReviewAssignment,
  type OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { type ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { withWorkspaceProcessStart } from "../workspace/workspaceLease.ts";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { normalizeModelMetricLabel } from "../observability/Attributes.ts";
import {
  providerSessionsTotal,
  providerTurnDuration,
  providerTurnsTotal,
  withMetrics,
} from "../observability/Metrics.ts";
import { ProviderWorkspaceMissingError } from "../provider/Errors.ts";
import * as WorkspaceGuard from "../workspace/WorkspaceGuardService.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ServerSettings from "../serverSettings.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ReviewAssignmentRegistry from "../mcp/ReviewAssignmentRegistry.ts";
import { RESTRICTED_REVIEW_DRIVERS } from "../mcp/ReviewAssignmentRegistry.ts";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import * as SessionHostService from "../sessionHost/SessionHostService.ts";
import { UpdateShutdownState } from "../cloud/updateHandoff.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import { awaitingProviderThreadId, cancelledTurnItemWork } from "./RestartBackgroundNote.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import {
  endOrphanedNativeSubagent,
  endRunlessRootTurns,
} from "@t3tools/provider-core/server/subagentProjection";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  type BackgroundWorkStop,
  cancelledRosterTaskWork,
  isAwaitedWork,
  isSettledRun,
  lostBackgroundWorkRecord,
  lostWorkRecordRun,
} from "./RestartBackgroundNote.ts";
import { endDeadNativeSubagent } from "@t3tools/provider-core/server/subagentProjection";

const DEFAULT_IDLE_TIMEOUT_MS = 2 * 60 * 1000;
// Without native resume, a released session comes back as a summary of the thread, so it stays longer.
const NO_NATIVE_RESUME_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_MAX_IDLE_PIN_MS = 4 * 60 * 60 * 1000;
const RELEASE_SCOPE_CLOSE_TIMEOUT_MS = 30 * 1000;
/** Past adapters' own 10 s stop fallbacks, so they settle first when the provider answers at all. */
export const PROVIDER_INTERRUPT_TIMEOUT_MS = 15 * 1000;

const busyTurnPrefix = (providerThreadId: ProviderThreadId) => `${providerThreadId}#`;
const busyTurnKey = (providerThreadId: ProviderThreadId, runOrdinal: number) =>
  `${busyTurnPrefix(providerThreadId)}${runOrdinal}`;
const BUSY_LOAD_PREFIX = "#load:";
interface OwnBusyTurns {
  readonly providerThreadIds: ReadonlyArray<ProviderThreadId>;
  readonly throughRunOrdinal: number;
}
const isOwnBusyTurn = (turnKey: string, own: OwnBusyTurns) =>
  own.providerThreadIds.some((id) => {
    const prefix = busyTurnPrefix(id);
    return (
      turnKey.startsWith(prefix) && Number(turnKey.slice(prefix.length)) <= own.throughRunOrdinal
    );
  });
const UNLOAD_THREAD_TIMEOUT_MS = 10 * 1000;
// Providers can announce a retry and never resume. Longer than any adapter's own stall handling.
const PROVIDER_RETRY_STALL_TIMEOUT = Duration.minutes(15);
type ProviderErrorItem = Extract<OrchestrationV2TurnItem, { readonly type: "error" }>;
type ProviderRetryItem = ProviderErrorItem & {
  readonly providerTurnId: ProviderTurnId;
  readonly providerThreadId: ProviderThreadId;
  readonly retry: NonNullable<ProviderErrorItem["retry"]>;
};
/** Suggestions outlive their sessions, so keep only the most recently updated threads. */
const MAX_PROMPT_SUGGESTIONS = 256;
const WORKING_RUN_STATUSES: ReadonlySet<string> = new Set([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

/** Matches planDelegatedCompletionDelivery: true while a delegated task's result still wakes the thread. */
export const delegatedTaskWillWake = (records: {
  readonly thread: Pick<OrchestrationV2AppThread, "archivedAt" | "deletedAt">;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "delegatedCompletion">>;
  readonly subagents: ReadonlyArray<
    Pick<OrchestrationV2Subagent, "origin" | "status" | "runId" | "completionDelivery">
  >;
}): boolean =>
  records.thread.archivedAt === null &&
  records.thread.deletedAt === null &&
  records.subagents.some((task) => {
    const run = records.runs.find((candidate) => candidate.id === task.runId);
    const delivery = task.completionDelivery?.state;
    return (
      task.origin === "app_owned" &&
      isOrchestrationV2WorkActive(task.status) &&
      run !== undefined &&
      (run.delegatedCompletion?.disposition ?? "open") === "open" &&
      delivery !== "acknowledged" &&
      delivery !== "delivered" &&
      delivery !== "disposed"
    );
  });

export const ProviderSessionReleaseReason = Schema.Literals([
  "idle_timeout",
  "runtime_error",
  "manual_shutdown",
  "server_shutdown",
]);
export type ProviderSessionReleaseReason = typeof ProviderSessionReleaseReason.Type;

// Tool calls that only a live provider process can end.
const releasedToolCallTypes: ReadonlyArray<OrchestrationV2TurnItem["type"]> = [
  "command_execution",
  "dynamic_tool",
];
const lostWorkItemTypes: ReadonlyArray<OrchestrationV2TurnItem["type"]> = [
  ...releasedToolCallTypes,
  "subagent",
];
const lostTurnItemStatuses: ReadonlyArray<OrchestrationV2TurnItem["status"]> = [
  "interrupted",
  "failed",
  "cancelled",
];
const activeTurnItemStatuses: ReadonlyArray<OrchestrationV2TurnItem["status"]> = [
  "pending",
  "running",
  "waiting",
];

export class ProviderSessionOpenError extends Schema.TaggedError<ProviderSessionOpenError>()(
  "ProviderSessionOpenError",
  {
    instanceId: ProviderInstanceId,
    providerSessionId: ProviderSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    if (WorkspaceGuard.isWorkspaceGitTimeout(this.cause)) return this.cause.message;
    return `Failed to open provider instance ${this.instanceId} session ${this.providerSessionId}.`;
  }
}

export class ProviderSessionLookupError extends Schema.TaggedError<ProviderSessionLookupError>()(
  "ProviderSessionLookupError",
  {
    providerSessionId: ProviderSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to look up provider session ${this.providerSessionId}.`;
  }
}

export class ProviderSessionCloseError extends Schema.TaggedError<ProviderSessionCloseError>()(
  "ProviderSessionCloseError",
  {
    providerSessionId: ProviderSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to close provider session ${this.providerSessionId}.`;
  }
}

export class ProviderSessionReleaseError extends Schema.TaggedError<ProviderSessionReleaseError>()(
  "ProviderSessionReleaseError",
  {
    providerSessionId: ProviderSessionId,
    reason: ProviderSessionReleaseReason,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to release provider session ${this.providerSessionId}.`;
  }
}

export class ProviderSessionDetachDrainError extends Schema.TaggedError<ProviderSessionDetachDrainError>()(
  "ProviderSessionDetachDrainError",
  { providerSessionId: ProviderSessionId },
) {
  override get message(): string {
    return `Output held for provider session ${this.providerSessionId} could not be stored before it detached.`;
  }
}

export class ProviderSessionActivityError extends Schema.TaggedError<ProviderSessionActivityError>()(
  "ProviderSessionActivityError",
  {
    providerSessionId: ProviderSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to update provider session activity for ${this.providerSessionId}.`;
  }
}

export const ProviderSessionManagerV2Error = Schema.Union([
  ProviderSessionOpenError,
  ProviderWorkspaceMissingError,
  ProviderSessionLookupError,
  ProviderSessionCloseError,
  ProviderSessionReleaseError,
  ProviderSessionActivityError,
]);
export type ProviderSessionManagerV2Error = typeof ProviderSessionManagerV2Error.Type;

export interface ProviderSessionManagerV2Shape {
  readonly shutdown: Effect.Effect<void>;
  readonly open: (input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly modelSelection: ModelSelection;
    readonly runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
    readonly resumeFromSession?: OrchestrationV2ProviderSession;
    readonly initialNativeThreadId?: string;
    readonly initialProviderItemIdentityVersion?: 2;
    readonly initialPinnedSystemInstructions?: ProviderAdapter.ProviderAdapterV2OpenSessionInput["initialPinnedSystemInstructions"];
    /** Take over the process a session host kept running through a planned update. */
    readonly adoptRunningProcess?: true;
  }) => Effect.Effect<
    ProviderAdapter.ProviderAdapterV2SessionRuntime,
    ProviderSessionManagerV2Error
  >;
  readonly get: (
    providerSessionId: ProviderSessionId,
  ) => Effect.Effect<
    Option.Option<ProviderAdapter.ProviderAdapterV2SessionRuntime>,
    ProviderSessionManagerV2Error
  >;
  readonly reserveIdleCredentialBinding: (
    instanceIds: ReadonlyArray<ProviderInstanceId>,
    options?: { readonly requireDisconnected?: boolean },
  ) => Effect.Effect<boolean, never, Scope.Scope>;
  readonly occupiedWorkspaces: Effect.Effect<ReadonlyArray<string>>;
  readonly isLive: (providerSessionId: ProviderSessionId) => Effect.Effect<boolean>;
  readonly close: (
    providerSessionId: ProviderSessionId,
  ) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  readonly closeInstance: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  readonly release: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly reason: ProviderSessionReleaseReason;
    readonly detail?: string;
  }) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  readonly detach: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
    readonly detail?: string;
    readonly revokeMcpCredential?: boolean;
  }) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  /**
   * Releases the session unless, at the moment of removal, a turn is busy on it other than one
   * of `ownProviderThreadIds` from a run up to `throughRunOrdinal`. Checked atomically with turn
   * starts. Succeeds with whether it was released.
   */
  readonly releaseUnlessBusy: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly ownProviderThreadIds: ReadonlyArray<ProviderThreadId>;
    readonly throughRunOrdinal: number;
    /** Keeps the session when it succeeds with true, checked atomically with the removal. */
    readonly keepIf?: Effect.Effect<boolean>;
    readonly reason: ProviderSessionReleaseReason;
    readonly detail?: string;
  }) => Effect.Effect<boolean, ProviderSessionManagerV2Error>;
  /**
   * Releases the session as failed when its runtime sent no event for `silentForMs`, checked
   * atomically with its removal. Succeeds with whether it was released.
   */
  readonly releaseIfSilent: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly silentForMs: number;
    readonly detail: string;
  }) => Effect.Effect<boolean, ProviderSessionManagerV2Error>;
  /**
   * Other threads with a run or background work on this session's shared process; empty when
   * it serves one thread.
   */
  readonly otherWorkingThreads: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
  }) => Effect.Effect<ReadonlyArray<ThreadId>>;
  /**
   * Forgets that the thread has this provider thread loaded, so its next resume reaches the
   * adapter. Leaves the attachment, idle unload and MCP credential alone, unlike detach.
   */
  readonly forgetLoadedProviderThread: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly modelSelection: ModelSelection;
    readonly runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
  }) => Effect.Effect<void>;
  /**
   * Unloads the provider thread from this server's other live sessions of its driver that serve
   * no turn of the thread, waiting for each process to let go. Codex accounts share one sessions
   * folder, so a process left holding the thread keeps its writer lock against every other
   * account. Succeeds with whether any session finished the unload.
   */
  readonly releaseProviderThreadElsewhere: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
    readonly providerThread: OrchestrationV2ProviderThread;
  }) => Effect.Effect<boolean>;
  /** The thread's latest predicted next prompt, then each replacement. */
  readonly subscribePromptSuggestion: (
    threadId: ThreadId,
  ) => Stream.Stream<OrchestrationV2PromptSuggestion>;
  /**
   * Lets a session host keep this session's process through a planned update. Undefined when no
   * session uses the process or its runtime cannot drain, so the process is stopped instead.
   */
  readonly prepareDetachForUpdate: (
    providerSessionId: string,
  ) => Effect.Effect<SessionDetachPreparation | undefined>;
  /**
   * Waits until the first `emittedEvents` events of the runtime named by `emitterId` are stored.
   * False when a subscriber could not store them; true at once when that runtime is gone or goes
   * while this waits, since nothing is left to store.
   */
  readonly awaitEventsStored: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly emitterId: string;
    readonly emittedEvents: number;
  }) => Effect.Effect<boolean>;
}

export interface SessionDetachPreparation {
  /** Every thread the process serves. */
  readonly threadIds: ReadonlyArray<ThreadId>;
  /**
   * Completes once every event from output the session already got is persisted. Fails when one
   * could not be, or when the session closes first.
   */
  readonly drain: Effect.Effect<void, ProviderSessionDetachDrainError>;
}

export class ProviderSessionManagerV2 extends Context.Service<
  ProviderSessionManagerV2,
  ProviderSessionManagerV2Shape
>()("t3/orchestration-v2/ProviderSessionManager/ProviderSessionManagerV2") {}

interface LiveSessionEntry {
  readonly attachedThreadIds: ReadonlySet<ThreadId>;
  readonly loadedProviderThreadKeyByThread: ReadonlyMap<ThreadId, string>;
  /** null marks an unknown catalog; undefined means MCP refresh is not configured. */
  readonly openedWithLinkedEnvironments: boolean | null | undefined;
  readonly linkedEnvironmentsByThread: ReadonlyMap<ThreadId, boolean | null>;
  /** Scope revocation to recorded credential ids so superseded sessions cannot revoke replacements opened before detach. */
  readonly mcpCredentialIdByThread: ReadonlyMap<ThreadId, string>;
  readonly supportsMultipleProviderThreads: boolean;
  readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
  readonly exposedRuntime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
  readonly eventSubscribers: Ref.Ref<
    ReadonlyMap<number, Queue.Queue<ProviderSessionEventSignal, Cause.Done>>
  >;
  readonly requestEventPermit: Semaphore.Semaphore;
  readonly scope: Scope.Closeable;
  readonly idleGeneration: number;
  readonly busyTurns: ReadonlySet<string>;
  readonly idleFiber: Fiber.Fiber<void, never> | null;
  readonly pinnedSinceMs: number | null;
  /** Keyed by native thread: a fresh session leaves the replaced one to unload on its own timer. */
  readonly idleThreadUnloads: ReadonlyMap<ProviderThreadId, IdleThreadUnload>;
  /** When the runtime opened or last sent an event, command output included. */
  readonly lastProviderEventAtMs: Ref.Ref<number>;
  /** A process taken over after a planned update, which lacks this server's MCP token and instructions. */
  readonly adoptedProcess: boolean;
  /** How many runtime events the event pump has finished with, dropped ones included. */
  readonly handledEvents: SubscriptionRef.SubscriptionRef<number>;
  /** Done once the session's scope closes; the pump then stops and handledEvents stays put. */
  readonly closed: Deferred.Deferred<void>;
}

interface IdleThreadUnload {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly generation: number;
  readonly fiber: Fiber.Fiber<void, never> | null;
}

type ProviderSessionEventSignal =
  | { readonly type: "event"; readonly event: ProviderAdapter.ProviderAdapterV2Event }
  | {
      readonly type: "failure";
      readonly cause: Cause.Cause<ProviderAdapter.ProviderAdapterV2Error>;
    }
  /** True once the subscriber has handled and stored every earlier event or stopped reading. */
  | { readonly type: "barrier"; readonly passed: Deferred.Deferred<boolean> };

export interface ProviderSessionManagerV2LayerOptions {
  readonly idleTimeoutMs?: number;
  readonly maxIdlePinMs?: number;
  readonly configureMcp?: boolean;
}

function releaseStatusFor(
  reason: ProviderSessionReleaseReason,
): OrchestrationV2ProviderSession["status"] {
  return reason === "runtime_error" ? "error" : "stopped";
}

function releasedRuntimeRequestStatusFor(
  reason: ProviderSessionReleaseReason,
): OrchestrationV2RuntimeRequest["status"] {
  return reason === "manual_shutdown" || reason === "server_shutdown" ? "cancelled" : "expired";
}

/**
 * How a release that ends the process explains the background work it stops, and whether the chat
 * that waits on that work is woken: only when nobody asked for the release. An idle close does not
 * wake a run that was itself woken for lost work: quiet work its agent restarts would be closed
 * and woken again, unattended.
 */
const RELEASED_BACKGROUND_WORK: Record<
  Exclude<ProviderSessionReleaseReason, "server_shutdown">,
  { readonly cause: BackgroundWorkStop; readonly wakes: "always" | "once" | "never" }
> = {
  idle_timeout: { cause: "session-idle", wakes: "once" },
  runtime_error: { cause: "session-failed", wakes: "always" },
  manual_shutdown: { cause: "session-closed", wakes: "never" },
};

function sessionKey(providerSessionId: ProviderSessionId): string {
  return String(providerSessionId);
}

function sessionScopedArtifactThreadId(
  event: ProviderAdapter.ProviderAdapterV2Event,
): ThreadId | undefined {
  switch (event.type) {
    case "provider_thread.updated":
      return event.sessionScoped === true
        ? (event.providerThread.appThreadId ?? undefined)
        : undefined;
    case "runtime_request.updated":
      return event.runtimeRequest.providerTurnId === null ? event.threadId : undefined;
    case "node.updated":
      return event.node.runId === null && event.node.runtimeRequestId !== null
        ? event.node.threadId
        : undefined;
    case "turn_item.updated":
      if (event.turnItem.type === "command_execution")
        return event.sessionScoped === true ? event.turnItem.threadId : undefined;
      return event.turnItem.runId === null &&
        (event.turnItem.type === "approval_request" || event.turnItem.type === "user_input_request")
        ? event.turnItem.threadId
        : undefined;
    default:
      return undefined;
  }
}

function providerThreadRuntimeKey(
  providerThread: Parameters<
    ProviderAdapter.ProviderAdapterV2SessionRuntime["resumeThread"]
  >[0]["providerThread"],
): string {
  const nativeThreadRef = providerThread.nativeThreadRef;
  return nativeThreadRef === null
    ? String(providerThread.id)
    : `${nativeThreadRef.driver}:${nativeThreadRef.nativeId}`;
}

function isLoadKeyFor(
  loadKey: string | undefined,
  providerThread: Parameters<typeof providerThreadRuntimeKey>[0],
): boolean {
  return (
    loadKey === undefined ||
    (JSON.parse(loadKey) as { providerThread: string }).providerThread ===
      providerThreadRuntimeKey(providerThread)
  );
}

function providerThreadLoadKey(input: {
  readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
  readonly providerThread: Parameters<
    ProviderAdapter.ProviderAdapterV2SessionRuntime["resumeThread"]
  >[0]["providerThread"];
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
}): string {
  const modelSelection =
    input.modelSelection === undefined
      ? undefined
      : (input.runtime.normalizeThreadLoadModelSelection?.(input.modelSelection) ??
        input.modelSelection);
  return JSON.stringify({
    providerThread: providerThreadRuntimeKey(input.providerThread),
    modelSelection: modelSelection ?? null,
    runtimePolicy: input.runtimePolicy ?? null,
  });
}

export const layerWithOptions = (
  options: ProviderSessionManagerV2LayerOptions = {},
): Layer.Layer<
  ProviderSessionManagerV2,
  never,
  | CommandOutputHub.CommandOutputHub
  | EventSink.EventSinkV2
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | McpSessionRegistry.McpSessionRegistry
  | ProjectionStore.ProjectionStoreV2
  | ProviderEventIngestor.ProviderEventIngestorV2
  | ProviderAdapterRegistry.ProviderAdapterRegistryV2
  | ProviderInstallationGate.ProviderInstallationGate
> =>
  Layer.effect(
    ProviderSessionManagerV2,
    Effect.gen(function* () {
      const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
      const fileSystem = yield* FileSystem.FileSystem;
      const mcpSessionRegistry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      // Optional so servers without the read broker refuse every restricted review.
      const reviewAssignments = yield* Effect.serviceOption(
        ReviewAssignmentRegistry.ReviewAssignmentRegistry,
      );
      /** Unreadable settings must preserve explicit browser-access opt-outs. */
      const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
      const projectService = yield* Effect.serviceOption(ProjectService.ProjectService);
      // Replay harnesses run without Git checkouts; the server runtime always provides the guard.
      const workspaceGuard = yield* Effect.serviceOption(WorkspaceGuard.WorkspaceGuard);
      const eventSink = yield* EventSink.EventSinkV2;
      const commandOutput = yield* CommandOutputHub.CommandOutputHub;
      const promptSuggestionStore = yield* SubscriptionRef.make<
        ReadonlyMap<ThreadId, NonNullable<OrchestrationV2PromptSuggestion>>
      >(new Map());
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const providerEventIngestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const agentScope = yield* AgentScope;
      const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
      // Labs flag, read live: Codex per turn (its shared session outlives a toggle), Claude per query.
      // Unreadable settings keep it off.
      const promptSuggestionsEnabled = Option.isNone(serverSettings)
        ? Effect.succeed(false)
        : serverSettings.value.getSettings.pipe(
            Effect.map((settings) => settings.promptSuggestionsEnabled),
            Effect.orElseSucceed(() => false),
          );
      // Read per turn, so the feedback instruction follows the setting without a restart.
      const agentFeedbackMode = Option.isNone(serverSettings)
        ? Effect.succeed("off" as const)
        : serverSettings.value.getSettings.pipe(
            Effect.map((settings) => settings.agentFeedback.mode),
            Effect.orElseSucceed(() => "off" as const),
          );
      const agentAccessSettings = Effect.fn("ProviderSessionManagerV2.agentAccessSettings")(
        function* (threadId: ThreadId) {
          if (Option.isNone(serverSettings)) return { browser: true, device: false };
          return yield* Effect.gen(function* () {
            const settings = yield* serverSettings.value.getSettings;
            const thread = yield* projectionStore.getThread(threadId);
            const entries = Object.values(settings.projectSettingsOverrides);
            const browserOverridden = entries.some(
              (entry) => entry.enableAgentBrowserAccess !== undefined,
            );
            const deviceOverridden = entries.some(
              (entry) => entry.enableAgentDeviceAccess !== undefined,
            );
            if (browserOverridden || deviceOverridden) {
              const project = Option.isSome(projectService)
                ? yield* projectService.value.getById(thread.projectId)
                : Option.none();
              if (Option.isNone(project))
                return {
                  browser: browserOverridden ? false : settings.enableAgentBrowserAccess,
                  device:
                    settings.enableDeviceSupport &&
                    !deviceOverridden &&
                    settings.enableAgentDeviceAccess,
                };
            }
            const effective = resolveProjectSettings(settings, thread.projectId).settings;
            return {
              browser: effective.enableAgentBrowserAccess,
              device: settings.enableDeviceSupport && effective.enableAgentDeviceAccess,
            };
          }).pipe(
            Effect.catch((cause) =>
              Effect.logWarning(
                "Could not resolve agent access; withholding browser and device tools.",
                { threadId, cause },
              ).pipe(Effect.as({ browser: false, device: false })),
            ),
          );
        },
      );
      const readLinkedEnvironments = Effect.gen(function* () {
        if (options.configureMcp === false || Option.isNone(serverSettings)) return undefined;
        return yield* serverSettings.value.getSettings.pipe(
          Effect.map((settings) => settings.linkedEnvironmentsEnabled),
          Effect.orElseSucceed(() => null),
        );
      });
      const layerScope = yield* Effect.scope;
      // Group signals stop providers before restart capture; drop post-signal events so recovery owns that state.
      const shutdownSignal = { received: false };
      const onShutdownSignal = () => {
        shutdownSignal.received = true;
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          process.on("SIGINT", onShutdownSignal);
          process.on("SIGTERM", onShutdownSignal);
        }),
        () =>
          Effect.sync(() => {
            process.off("SIGINT", onShutdownSignal);
            process.off("SIGTERM", onShutdownSignal);
          }),
      );
      const sessions = yield* Ref.make(new Map<string, LiveSessionEntry>());
      const sessionHostOption = yield* Effect.serviceOption(SessionHostService.SessionHostService);
      const isPlannedUpdateShutdown = Option.match(
        yield* Effect.serviceOption(UpdateShutdownState),
        { onNone: () => Effect.succeed(false), onSome: (state) => state.isPlannedUpdateShutdown },
      );
      const isEntryDetachedForUpdate = (entry: LiveSessionEntry): Effect.Effect<boolean> => {
        if (Option.isNone(sessionHostOption)) return Effect.succeed(false);
        const sessionHost = sessionHostOption.value;
        return Effect.gen(function* () {
          if (
            yield* sessionHost.isProviderSessionDetachedForUpdate(entry.runtime.providerSessionId)
          ) {
            return true;
          }
          for (const threadId of entry.attachedThreadIds) {
            if (yield* sessionHost.isThreadDetachedForUpdate(threadId)) {
              return true;
            }
          }
          return false;
        });
      };
      const changingCredentials = new Set<ProviderInstanceId>();
      const scopeWorkspaces = new Map<Scope.Closeable, string>();
      const openingSessions = new Set<{ readonly instanceId: ProviderInstanceId }>();
      const reserveIdleCredentialBinding = Effect.fn(
        "ProviderSessionManager.reserveIdleCredentialBinding",
      )(function* (
        ids: ReadonlyArray<ProviderInstanceId>,
        options?: { readonly requireDisconnected?: boolean },
      ) {
        const affected = new Set(ids);
        const entries = [...Ref.getUnsafe(sessions).values()].filter((entry) =>
          affected.has(entry.runtime.instanceId),
        );
        if (
          (options?.requireDisconnected === true && entries.length > 0) ||
          entries.some((entry) => entry.busyTurns.size > 0) ||
          ids.some((id) => changingCredentials.has(id)) ||
          [...openingSessions].some((session) => affected.has(session.instanceId))
        )
          return false;
        for (const id of ids) changingCredentials.add(id);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            for (const id of ids) changingCredentials.delete(id);
          }),
        );
        for (const { runtime } of entries) {
          if (runtime.hasPendingBackgroundWork && (yield* runtime.hasPendingBackgroundWork))
            return false;
        }
        return true;
      }, Effect.uninterruptible);

      const trackOpeningSession =
        (input: Parameters<ProviderSessionManagerV2Shape["open"]>[0]) =>
        <A, E, R>(open: Effect.Effect<A, E, R>) =>
          Effect.acquireUseRelease(
            Effect.suspend(() => {
              const instanceId = input.modelSelection.instanceId;
              if (changingCredentials.has(instanceId))
                return Effect.fail(
                  new ProviderSessionOpenError({
                    instanceId,
                    providerSessionId: input.providerSessionId,
                    cause: "Provider sign-in is changing. Try again after it finishes.",
                  }),
                );
              const opening = { instanceId };
              openingSessions.add(opening);
              return Effect.succeed(opening);
            }),
            () => open,
            (opening) =>
              Effect.sync(() => {
                openingSessions.delete(opening);
              }),
          );

      // Retry per released entry; reusing ids must not lose cleanup for earlier threads.
      const releaseRecordRetries = yield* FiberSet.make();
      const nextSubscriberId = yield* Ref.make(0);
      const sessionOpen = yield* KeyedLock.make<ProviderSessionId>();
      const threadAttachment = yield* KeyedLock.make<string>();
      const threadAttachmentKey = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
      }) => `${input.providerSessionId}\u0000${input.threadId}`;
      /**
       * Unloads a thread the session no longer serves and waits for its process to let go, so the
       * thread's next turn can start on another process. Under the owner's attachment lock, an
       * attached turn keeps its thread loaded and a later attach waits. Succeeds with whether the
       * unload finished.
       */
      const unloadUnservedThread = (input: {
        readonly key: string;
        readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
        readonly ownerThreadId: ThreadId;
        readonly providerThread: OrchestrationV2ProviderThread;
        readonly failureEvent: string;
      }) =>
        threadAttachment.withLock(
          threadAttachmentKey({
            providerSessionId: input.runtime.providerSessionId,
            threadId: input.ownerThreadId,
          }),
          Effect.gen(function* () {
            const entry = (yield* Ref.get(sessions)).get(input.key);
            const unloadThread = entry?.exposedRuntime.unloadThread;
            if (
              entry?.runtime !== input.runtime ||
              entry.attachedThreadIds.has(input.ownerThreadId) ||
              unloadThread === undefined
            ) {
              return false;
            }
            return yield* unloadThread({
              providerThread: input.providerThread,
              awaitRelease: true,
            }).pipe(
              Effect.timeout(UNLOAD_THREAD_TIMEOUT_MS),
              Effect.as(true),
              Effect.catchCause((cause) =>
                Effect.logWarning(input.failureEvent, {
                  providerSessionId: input.runtime.providerSessionId,
                  threadId: input.ownerThreadId,
                  providerThreadId: input.providerThread.id,
                  cause,
                }).pipe(Effect.as(false)),
              ),
            );
          }),
        );
      const idleTimeoutFor = (runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime) =>
        Math.max(
          1,
          options.idleTimeoutMs ??
            (runtime.providerSession.capabilities.turns.supportsNativeResume === true
              ? DEFAULT_IDLE_TIMEOUT_MS
              : NO_NATIVE_RESUME_IDLE_TIMEOUT_MS),
        );
      const maxIdlePinMs = Math.max(0, options.maxIdlePinMs ?? DEFAULT_MAX_IDLE_PIN_MS);
      interface PreparedMcpCredential {
        readonly mcpCredentialId: string | undefined;
        readonly issued: boolean;
      }
      /** ACP and OpenCode consume credentials during openSession; reserve them against revocation until publication. */
      const mcpCredentialReservations = new Map<string, number>();
      const mcpReservationKey = (threadId: ThreadId, mcpCredentialId: string) =>
        `${threadId}\0${mcpCredentialId}`;
      const reserveMcpCredential = (threadId: ThreadId, mcpCredentialId: string) => {
        const key = mcpReservationKey(threadId, mcpCredentialId);
        mcpCredentialReservations.set(key, (mcpCredentialReservations.get(key) ?? 0) + 1);
      };
      const dropMcpCredentialReservation = (threadId: ThreadId, mcpCredentialId: string) => {
        const key = mcpReservationKey(threadId, mcpCredentialId);
        const count = mcpCredentialReservations.get(key) ?? 0;
        if (count <= 1) {
          mcpCredentialReservations.delete(key);
        } else {
          mcpCredentialReservations.set(key, count - 1);
        }
      };
      const isMcpCredentialReserved = (threadId: ThreadId, mcpCredentialId: string) =>
        (mcpCredentialReservations.get(mcpReservationKey(threadId, mcpCredentialId)) ?? 0) > 0;
      const mcpPrepareLock = yield* KeyedLock.make<ThreadId>();
      /**
       * A restricted review never reuses or shares a credential: each prepare opens the assignment's
       * session and issues a credential that reaches only its read tool.
       */
      const prepareReviewMcpSession = Effect.fn("ProviderSessionManagerV2.prepareReviewMcpSession")(
        function* (input: {
          readonly threadId: ThreadId;
          readonly providerInstanceId: ProviderInstanceId;
          readonly assignment: OrchestrationV2ReviewAssignment;
          /** The thread that delegated the review, which must hold the assignment. */
          readonly owner: ThreadId | undefined;
        }) {
          const refuse = (reason: string) =>
            Effect.fail(new McpProviderSession.ReviewAssignmentRefusedError({ reason }));
          if (options.configureMcp === false || Option.isNone(reviewAssignments)) {
            return yield* refuse("assignment isolation is unavailable on this server");
          }
          const driver = yield* registry.get(input.providerInstanceId).pipe(
            Effect.map((adapter) => adapter.driver),
            Effect.orElseSucceed(() => undefined),
          );
          if (driver === undefined || !RESTRICTED_REVIEW_DRIVERS.has(driver)) {
            return yield* refuse("this provider cannot verify its session before inference");
          }
          const owner = input.owner;
          if (owner === undefined) return yield* refuse("the review has no delegating thread");
          const assignments = reviewAssignments.value;
          return yield* mcpPrepareLock.withLock(
            input.threadId,
            // A prepare that fails or is interrupted leaves no workspace, credential or reservation.
            Effect.uninterruptibleMask((restore) => {
              let opened = false;
              let revoked = false;
              const rollback = Effect.gen(function* () {
                if (revoked) {
                  // Everything issued since the revoke is this prepare's, so a thread revoke removes it.
                  yield* mcpSessionRegistry.revokeThread(input.threadId);
                  yield* mcpSessions.clear(input.threadId);
                }
                if (opened) yield* closeReviewSession(input.threadId);
              });
              return Effect.gen(function* () {
                // Bounded file work, uninterruptible so the rollback always knows the session opened.
                const session = yield* assignments.openSession({
                  threadId: input.threadId,
                  handle: input.assignment.handle,
                  owner,
                  providerInstanceId: input.providerInstanceId,
                });
                opened = true;
                const credential = yield* restore(
                  Effect.gen(function* () {
                    revoked = true;
                    yield* mcpSessionRegistry.revokeThread(input.threadId);
                    const issued = yield* mcpSessionRegistry.issue({
                      threadId: input.threadId,
                      providerInstanceId: input.providerInstanceId,
                      browserToolsAvailable: false,
                      capabilities: new Set(),
                      subagent: true,
                      reviewAssignment: session,
                    });
                    yield* mcpSessions.set(issued.config);
                    return issued;
                  }),
                );
                reserveMcpCredential(input.threadId, credential.config.providerSessionId);
                return {
                  mcpCredentialId: credential.config.providerSessionId,
                  issued: true,
                } satisfies PreparedMcpCredential;
              }).pipe(Effect.onError(() => rollback));
            }),
          );
        },
      );
      /**
       * Every driver's turn passes here, so a review whose isolated session is not in place never
       * reaches a model, whatever the attach step swallowed.
       */
      const requireReviewSession = Effect.fn("ProviderSessionManagerV2.requireReviewSession")(
        function* (driver: ProviderDriverKind, input: ProviderAdapter.ProviderAdapterV2TurnInput) {
          const issued = (yield* mcpSessions.read(input.threadId))?.reviewAssignment?.handle;
          const handles = new Set([
            input.runtimePolicy.reviewAssignment?.handle,
            input.appThread.reviewAssignment?.handle,
            issued,
          ]);
          if (handles.size === 1 && handles.has(undefined)) return;
          const reason = !RESTRICTED_REVIEW_DRIVERS.has(driver)
            ? "this provider cannot verify its session before inference"
            : handles.size !== 1
              ? "the assignment's isolated session is not in place"
              : undefined;
          if (reason === undefined) return;
          return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
            driver,
            threadId: input.threadId,
            providerThreadId: input.providerThread.id,
            runId: input.runId,
            cause: new McpProviderSession.ReviewAssignmentRefusedError({ reason }),
          });
        },
      );
      /** A caller that knows the thread's policy passes its assignment; the projection backs it up. */
      const prepareMcpSession = Effect.fn("ProviderSessionManagerV2.prepareMcpSession")(function* (
        threadId: ThreadId,
        providerInstanceId: ProviderInstanceId,
        declaredAssignment?: OrchestrationV2ReviewAssignment,
      ) {
        const thread = Option.getOrUndefined(
          yield* projectionStore.getThread(threadId).pipe(Effect.option),
        );
        const assignment = declaredAssignment ?? thread?.reviewAssignment;
        if (assignment !== undefined) {
          return yield* prepareReviewMcpSession({
            threadId,
            providerInstanceId,
            assignment,
            owner: thread?.lineage.parentThreadId ?? undefined,
          });
        }
        return yield* prepareOrdinaryMcpSession(threadId, providerInstanceId);
      });
      /** Serialize prepares per thread so concurrent rotations cannot revoke each other's credentials. */
      const prepareOrdinaryMcpSession = (
        threadId: ThreadId,
        providerInstanceId: ProviderInstanceId,
      ): Effect.Effect<PreparedMcpCredential> =>
        options.configureMcp === false
          ? mcpSessions
              .clear(threadId)
              .pipe(Effect.as<PreparedMcpCredential>({ mcpCredentialId: undefined, issued: false }))
          : mcpPrepareLock.withLock(
              threadId,
              Effect.gen(function* () {
                // Live providers build MCP clients once; reuse credentials across workspace handoffs.
                const { browser: browserToolsAvailable, device: deviceToolsAvailable } =
                  yield* agentAccessSettings(threadId);
                const capabilities = new Set<
                  import("../mcp/McpInvocationContext.ts").McpCapability
                >(["orchestration", "worktree", "pull-requests", "issues"]);
                if (browserToolsAvailable) capabilities.add("preview");
                if (deviceToolsAvailable) capabilities.add("device");
                const backgroundWait = yield* registry.get(providerInstanceId).pipe(
                  Effect.flatMap((adapter) => adapter.getCapabilities()),
                  Effect.map((adapter) => adapter.tools.supportsBackgroundWait === true),
                  Effect.option,
                );
                if (Option.getOrElse(backgroundWait, () => false)) {
                  capabilities.add("background-wait");
                }
                const subagent = yield* projectionStore.getThread(threadId).pipe(
                  Effect.map((thread) => thread.lineage.relationshipToParent === "subagent"),
                  Effect.orElseSucceed(() => false),
                );
                const existing = yield* mcpSessions.read(threadId);
                if (existing !== undefined) {
                  // Reserve before async validation so release cannot revoke between validation and reservation.
                  reserveMcpCredential(threadId, existing.providerSessionId);
                  const rawToken = existing.authorizationHeader.replace(/^Bearer\s+/, "");
                  // Interrupted resolution must release the reservation before the caller learns of it.
                  const resolved = yield* mcpSessionRegistry
                    .resolve(rawToken)
                    .pipe(
                      Effect.onInterrupt(() =>
                        Effect.sync(() =>
                          dropMcpCredentialReservation(threadId, existing.providerSessionId),
                        ),
                      ),
                    );
                  if (
                    resolved !== undefined &&
                    // A review credential reaches only its assignment, never ordinary tools.
                    !resolved.capabilities.has("review-assignment") &&
                    resolved.assignment === undefined &&
                    resolved.thread.threadId === threadId &&
                    resolved.thread.providerInstanceId === providerInstanceId &&
                    resolved.capabilities.has("preview") === browserToolsAvailable &&
                    resolved.capabilities.has("device") === deviceToolsAvailable &&
                    // A failed capability read cannot tell that the live credential is wrong.
                    (Option.isNone(backgroundWait) ||
                      resolved.capabilities.has("background-wait") === backgroundWait.value) &&
                    // A credential issued while the lineage read failed is replaced once it works.
                    (resolved.thread.subagent === true) === subagent
                  ) {
                    return { mcpCredentialId: existing.providerSessionId, issued: false };
                  }
                  dropMcpCredentialReservation(threadId, existing.providerSessionId);
                }
                yield* mcpSessionRegistry.revokeThread(threadId);
                const credential = yield* mcpSessionRegistry.issue({
                  threadId,
                  providerInstanceId,
                  browserToolsAvailable,
                  capabilities,
                  subagent,
                });
                yield* mcpSessions.set({
                  ...credential.config,
                  hasPendingWake: projectionStore
                    .getThreadRecords(threadId, ["runs", "subagents"])
                    .pipe(
                      Effect.map(delegatedTaskWillWake),
                      Effect.orElseSucceed(() => false),
                    ),
                });
                reserveMcpCredential(threadId, credential.config.providerSessionId);
                return { mcpCredentialId: credential.config.providerSessionId, issued: true };
              }),
            );
      const closeReviewSession = (threadId: ThreadId) =>
        Option.isNone(reviewAssignments)
          ? Effect.void
          : reviewAssignments.value.closeSession(threadId);
      /** A taken-over process still holds the raw token of the credential restored for its thread. */
      const prepareAdoptedMcpSession = Effect.fn("ProviderSessionManager.prepareAdoptedMcpSession")(
        function* (input: {
          readonly threadId: ThreadId;
          readonly providerSessionId: ProviderSessionId;
          readonly instanceId: ProviderInstanceId;
        }) {
          if (options.configureMcp === false) {
            return { mcpCredentialId: undefined, issued: false } satisfies PreparedMcpCredential;
          }
          const restored = yield* mcpSessionRegistry.restoredCredentialForThread(input.threadId);
          if (restored._tag === "Unusable") {
            return yield* new ProviderSessionOpenError({
              instanceId: input.instanceId,
              providerSessionId: input.providerSessionId,
              cause: restored.reason,
            });
          }
          if (restored._tag === "None") {
            return { mcpCredentialId: undefined, issued: false } satisfies PreparedMcpCredential;
          }
          reserveMcpCredential(input.threadId, restored.mcpCredentialId);
          return {
            mcpCredentialId: restored.mcpCredentialId,
            issued: false,
          } satisfies PreparedMcpCredential;
        },
      );
      const clearMcpSession = (threadId: ThreadId, mcpCredentialId?: string) =>
        mcpCredentialId === undefined
          ? mcpSessionRegistry.revokeThread(threadId).pipe(
              Effect.tap(() => mcpSessions.clear(threadId)),
              Effect.tap(() => closeReviewSession(threadId)),
            )
          : mcpSessionRegistry.revokeProviderSession(mcpCredentialId).pipe(
              Effect.tap(() =>
                Effect.gen(function* () {
                  if ((yield* mcpSessions.read(threadId))?.providerSessionId === mcpCredentialId) {
                    yield* mcpSessions.clear(threadId);
                    yield* closeReviewSession(threadId);
                  }
                }),
              ),
            );

      const subscriberReleaseCleanup = new WeakMap<
        Queue.Queue<ProviderSessionEventSignal, Cause.Done>,
        Effect.Effect<void>
      >();
      // A dropped barrier vouches only for events its reader took, so it fails behind a dropped
      // event, or behind events a reader took and never confirmed storing.
      const passUnreadBarriers = (
        signals: ReadonlyArray<ProviderSessionEventSignal>,
        unconfirmedBefore: boolean,
      ) =>
        Effect.suspend(() => {
          let unstoredBefore = unconfirmedBefore;
          return Effect.forEach(
            signals,
            (signal) => {
              if (signal.type === "event") unstoredBefore = true;
              return signal.type === "barrier"
                ? Deferred.succeed(signal.passed, !unstoredBefore)
                : Effect.void;
            },
            { discard: true },
          );
        });

      const publishToSubscribers = (
        subscribers: Ref.Ref<
          ReadonlyMap<number, Queue.Queue<ProviderSessionEventSignal, Cause.Done>>
        >,
        signal: ProviderSessionEventSignal,
      ) =>
        Ref.get(subscribers).pipe(
          Effect.flatMap((current) =>
            Effect.forEach(current.values(), (queue) => Queue.offer(queue, signal), {
              discard: true,
            }),
          ),
        );

      const failSubscribers = Effect.fn("ProviderSessionManager.failSubscribers")(function* (
        entry: LiveSessionEntry,
        detail: string,
        afterDrain: Effect.Effect<void>,
        cause?: Cause.Cause<ProviderAdapter.ProviderAdapterV2Error>,
        detachedThreadId?: ThreadId,
      ) {
        const error = new ProviderAdapter.ProviderAdapterEventStreamError({
          driver: entry.runtime.driver,
          providerSessionId: entry.runtime.providerSessionId,
          raisedByT3: true,
          ...(detachedThreadId === undefined ? {} : { detachedThreadId }),
          cause: detail,
        });
        const subscribers = yield* Ref.getAndSet(entry.eventSubscribers, new Map());
        yield* Effect.forEach(
          subscribers.values(),
          (queue) => {
            subscriberReleaseCleanup.set(queue, afterDrain);
            return Queue.offer(queue, {
              type: "failure",
              cause: cause ?? Cause.fail(error),
            });
          },
          { discard: true },
        );
      });

      // Server shutdown interrupts subscribers rather than ending them: a
      // cleanly ended stream without a terminal fails its run, while an
      // interrupted one leaves run settlement to restart recovery.
      const interruptSubscribers = Effect.fn("ProviderSessionManager.interruptSubscribers")(
        function* (entry: LiveSessionEntry) {
          const subscribers = yield* Ref.getAndSet(entry.eventSubscribers, new Map());
          yield* Effect.forEach(
            subscribers.values(),
            // An interrupted reader confirms nothing more, so no barrier it never reached passes.
            (queue) =>
              Queue.clear(queue).pipe(
                Effect.flatMap((signals) => passUnreadBarriers(signals, true)),
                Effect.andThen(Queue.interrupt(queue)),
              ),
            { discard: true },
          );
        },
      );

      // Server shutdown intentionally clears them; a provider-announced Stop
      // must let consumers drain them before the stream completes.
      const endSubscribers = Effect.fn("ProviderSessionManager.endSubscribers")(function* (
        entry: LiveSessionEntry,
        afterDrain: Effect.Effect<void>,
      ) {
        const subscribers = yield* Ref.getAndSet(entry.eventSubscribers, new Map());
        yield* Effect.forEach(
          subscribers.values(),
          (queue) => {
            subscriberReleaseCleanup.set(queue, afterDrain);
            return Queue.end(queue);
          },
          { discard: true },
        );
      });

      const cancelIdleFiber = (fiber: Fiber.Fiber<void, never> | null) =>
        fiber === null ? Effect.void : Fiber.interrupt(fiber).pipe(Effect.ignore);

      const writeProviderSessionEvents = Effect.fn(
        "ProviderSessionManager.writeProviderSessionEvents",
      )(function* (input: {
        readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
        readonly threadIds: Iterable<ThreadId>;
        readonly type: "provider-session.attached" | "provider-session.updated";
        readonly payload: OrchestrationV2ProviderSession;
      }) {
        const now = yield* DateTime.now;
        const events = yield* Effect.forEach(input.threadIds, (threadId) =>
          Effect.gen(function* () {
            return {
              id: yield* idAllocator.allocate.event(),
              type: input.type,
              threadId,
              driver: input.runtime.driver,
              providerInstanceId: input.runtime.instanceId,
              occurredAt: now,
              payload: input.payload,
            } satisfies OrchestrationV2DomainEvent;
          }),
        );
        if (events.length > 0) {
          yield* eventSink.write({ events });
        }
      });

      const writeReleasedSessionEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedSessionEvents",
      )(function* (input: {
        readonly entry: LiveSessionEntry;
        readonly reason: ProviderSessionReleaseReason;
        readonly detail?: string;
      }) {
        const now = yield* DateTime.now;
        const payload: OrchestrationV2ProviderSession = {
          ...input.entry.runtime.providerSession,
          status: releaseStatusFor(input.reason),
          ...(input.entry.runtime.providerSession.extensionStatuses === undefined
            ? {}
            : { extensionStatuses: [] }),
          updatedAt: now,
          lastError:
            input.reason === "runtime_error" ? (input.detail ?? "Provider runtime failed.") : null,
        };
        yield* writeProviderSessionEvents({
          runtime: input.entry.runtime,
          threadIds: input.entry.attachedThreadIds,
          type: "provider-session.updated",
          payload,
        });
      });

      // A detach removes its thread before releasing, but that thread's records still need releasing.
      const releasedThreadIds = (input: {
        readonly entry: LiveSessionEntry;
        readonly detachedThreadId?: ThreadId;
      }) => {
        const threadIds = new Set(input.entry.attachedThreadIds);
        if (input.detachedThreadId !== undefined) threadIds.add(input.detachedThreadId);
        return threadIds;
      };

      const writeReleasedRuntimeRequestEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedRuntimeRequestEvents",
      )(function* (input: {
        readonly entry: LiveSessionEntry;
        readonly reason: ProviderSessionReleaseReason;
        readonly releasedAt: DateTime.Utc;
        readonly detachedThreadId?: ThreadId;
      }) {
        const providerSessionId = input.entry.runtime.providerSessionId;
        const now = yield* DateTime.now;
        const status = releasedRuntimeRequestStatusFor(input.reason);
        const reason =
          input.reason === "runtime_error"
            ? "Provider session failed before this runtime request was resolved."
            : "Provider session was closed before this runtime request was resolved.";

        const events: Array<OrchestrationV2DomainEvent> = [];
        for (const threadId of releasedThreadIds(input)) {
          const projection = yield* projectionStore.getThreadRecords(
            threadId,
            ["runtimeRequests"],
            { runtimeRequestStatuses: ["pending"] },
          );
          const releasedRequests = projection.runtimeRequests.filter(
            (request) =>
              request.status === "pending" &&
              request.responseCapability.type === "live" &&
              request.responseCapability.providerSessionId === providerSessionId &&
              DateTime.isLessThanOrEqualTo(request.createdAt, input.releasedAt) &&
              // Shutdown reconciliation decides which questions can survive the lost callback.
              !(input.reason === "server_shutdown" && request.kind === "user_input"),
          );

          if (releasedRequests.length === 0) continue;
          const records = yield* projectionStore.getThreadRecords(
            threadId,
            ["nodes", "turnItems"],
            {
              nodeIds: releasedRequests.map((request) => request.nodeId),
              turnItemRequestIds: releasedRequests.map((request) => request.id),
              turnItemTypes: ["approval_request", "user_input_request"],
            },
          );
          for (const request of releasedRequests) {
            events.push({
              id: yield* idAllocator.allocate.event(),
              type: "runtime-request.updated",
              threadId,
              nodeId: request.nodeId,
              driver: input.entry.runtime.driver,
              occurredAt: now,
              payload: {
                ...request,
                status,
                responseCapability: {
                  type: "not_resumable",
                  reason,
                },
                resolvedAt: now,
              },
            });

            const requestNode = records.nodes.find((node) => node.id === request.nodeId);
            if (requestNode !== undefined) {
              events.push({
                id: yield* idAllocator.allocate.event(),
                type: "node.updated",
                threadId,
                ...(requestNode.runId === null ? {} : { runId: requestNode.runId }),
                nodeId: requestNode.id,
                driver: input.entry.runtime.driver,
                occurredAt: now,
                payload: {
                  ...requestNode,
                  status: input.reason === "runtime_error" ? "failed" : "cancelled",
                  completedAt: now,
                },
              });
            }

            const turnItem = records.turnItems.find(
              (item) =>
                (item.type === "approval_request" || item.type === "user_input_request") &&
                item.requestId === request.id,
            );
            if (turnItem !== undefined) {
              events.push({
                id: yield* idAllocator.allocate.event(),
                type: "turn-item.updated",
                threadId,
                ...(turnItem.runId === null ? {} : { runId: turnItem.runId }),
                ...(turnItem.nodeId === null ? {} : { nodeId: turnItem.nodeId }),
                driver: input.entry.runtime.driver,
                occurredAt: now,
                payload: {
                  ...turnItem,
                  status: input.reason === "runtime_error" ? "failed" : "cancelled",
                  completedAt: now,
                  updatedAt: now,
                },
              });
            }
          }
        }

        if (events.length > 0) {
          yield* eventSink.write({ events });
        }
      });

      // Read the session's provider threads as soon as it leaves the live map, before a
      // replacement reports its own tasks. Keep OpenCode's background work: its background
      // subagents share a server and can outlive the session.
      const readReleasedProviderThreads = Effect.fn(
        "ProviderSessionManager.readReleasedProviderThreads",
      )(
        function* (input: {
          readonly entry: LiveSessionEntry;
          readonly reason: ProviderSessionReleaseReason;
          readonly detachedThreadId?: ThreadId;
        }) {
          if (
            input.reason === "server_shutdown" ||
            input.entry.runtime.backgroundTasksEndWithProcess !== true
          ) {
            return [];
          }
          const { runtime } = input.entry;
          const providerSessionId = input.entry.runtime.providerSessionId;
          const released = [];
          for (const threadId of releasedThreadIds(input)) {
            const projection = yield* projectionStore.getThreadRecords(threadId, [
              "providerThreads",
            ]);
            // Read before subscribers fail: a run's consumer may end this work first.
            const openItems =
              input.reason === "runtime_error" && projection.providerThreads.length > 0
                ? (yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
                    turnItemTypes: lostWorkItemTypes,
                    turnItemStatuses: activeTurnItemStatuses,
                  })).turnItems
                : [];
            for (const providerThread of projection.providerThreads) {
              const roster = providerThread.pendingBackgroundTasks ?? [];
              // No roster lists them, so only the process can tell; they end with it as well.
              const subagents =
                runtime.runningBackgroundSubagents === undefined ||
                providerThread.driver !== runtime.driver
                  ? []
                  : yield* runtime
                      .runningBackgroundSubagents(providerThread)
                      .pipe(Effect.catchCause(() => Effect.succeed([])));
              const runsItsWork =
                subagents.length > 0 ||
                providerThread.providerSessionId === providerSessionId ||
                (runtime.hasPendingBackgroundWorkForThread !== undefined &&
                  providerThread.driver === runtime.driver &&
                  (yield* runtime
                    .hasPendingBackgroundWorkForThread(providerThread)
                    .pipe(Effect.catchCause(() => Effect.succeed(false)))));
              if (!runsItsWork) continue;
              const noteLostWork =
                input.reason === "runtime_error" && providerThread.ownerNodeId === null;
              released.push({
                threadId,
                providerSessionId,
                providerThreadId: providerThread.id,
                tasks: [...roster, ...subagents],
                recordedByRelease: new Set<string>(),
                driver: providerThread.driver,
                taskIds: new Set(
                  (providerThread.pendingBackgroundTasks ?? []).map((task) => task.taskId),
                ),
                lostTasks: noteLostWork ? (providerThread.pendingBackgroundTasks ?? []) : [],
                lostItems: noteLostWork
                  ? openItems.filter(
                      (item) =>
                        item.providerThreadId === providerThread.id &&
                        (item.type !== "subagent" || item.origin === "provider_native"),
                    )
                  : [],
              });
            }
          }
          return released;
        },
        (effect, input) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.provider-session-release-roster-read-failed", {
                providerSessionId: input.entry.runtime.providerSessionId,
                cause,
              }).pipe(Effect.as([])),
            ),
          ),
      );
      type ReleasedProviderThread = Effect.Success<
        ReturnType<typeof readReleasedProviderThreads>
      >[number];

      // The run that last ran on a released thread records what the release stopped. Work this
      // release recorded itself still decides the wake.
      const releasedWorkRecord = Effect.fnUntraced(function* (input: {
        readonly reason: keyof typeof RELEASED_BACKGROUND_WORK;
        readonly threadId: ThreadId;
        readonly providerSessionId: ProviderSessionId;
        readonly providerThread: OrchestrationV2ProviderThread;
        readonly runs: ReadonlyArray<OrchestrationV2Run>;
        readonly stopped: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
        readonly recordedByRelease: ReadonlySet<string>;
        readonly now: DateTime.Utc;
      }) {
        const isOwn = (entry: { readonly id?: string | undefined }) =>
          entry.id !== undefined && input.recordedByRelease.has(entry.id);
        // The process that ended on its own may have reported this work a moment earlier.
        const recorded = new Set(
          input.runs.flatMap((candidate) =>
            (candidate.restartCancelledBackgroundWork ?? []).map((entry) => entry.id),
          ),
        );
        const work = input.stopped
          .map(cancelledRosterTaskWork)
          .filter((entry) => isOwn(entry) || !recorded.has(entry.id));
        const unrecorded = work.filter((entry) => !recorded.has(entry.id));
        const run =
          input.runs.find((candidate) =>
            (candidate.restartCancelledBackgroundWork ?? []).some(isOwn),
          ) ??
          (input.providerThread.ownerNodeId !== null
            ? undefined
            : lostWorkRecordRun(input.runs, input.providerThread.id));
        if (run === undefined || work.length === 0) {
          return { events: [], effects: [], recorded: [] };
        }
        const { cause, wakes } = RELEASED_BACKGROUND_WORK[input.reason];
        const base = {
          threadId: input.threadId,
          runId: run.id,
          driver: input.providerThread.driver,
          providerInstanceId: run.providerInstanceId,
          occurredAt: input.now,
        };
        const allocateEventId = idAllocator.allocate.event();
        const record =
          unrecorded.length === 0
            ? undefined
            : lostBackgroundWorkRecord({ run, cause, work: unrecorded, now: input.now });
        const events: ReadonlyArray<OrchestrationV2DomainEvent> =
          record === undefined
            ? []
            : [
                {
                  ...base,
                  id: yield* allocateEventId,
                  type: "run.background-work-cancelled",
                  payload: {
                    runId: run.id,
                    restartCancelledBackgroundWork: record.restartCancelledBackgroundWork,
                  },
                },
                ...(record.notice === undefined
                  ? []
                  : [
                      {
                        ...base,
                        id: yield* allocateEventId,
                        type: "turn-item.updated" as const,
                        ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
                        payload: record.notice,
                      },
                    ]),
              ];
        // The wake rides the roster's write: the session is already stopped, so a restart
        // would not find this chat by itself.
        const wokenFor = input.runs.find(
          (candidate) => candidate.id === run.restartContinuationOfRunId,
        );
        const wake =
          wakes !== "never" &&
          work.some(isAwaitedWork) &&
          isSettledRun(run) &&
          !(
            wakes === "once" &&
            wokenFor !== undefined &&
            isSettledRun(wokenFor) &&
            (wokenFor.restartCancelledBackgroundWork ?? []).some(isAwaitedWork)
          );
        return {
          events,
          effects: wake
            ? [
                EffectOutbox.restartContinuationEffect({
                  commandId: CommandId.make(`command:background-work-lost:${run.id}`),
                  threadId: input.threadId,
                  sourceRunId: run.id,
                }),
              ]
            : [],
          recorded: unrecorded.flatMap((entry) => (entry.id === undefined ? [] : [entry.id])),
        };
      });

      // Recorded before the session's scope closes, which can take 30 seconds, so a turn that
      // opens a session meanwhile builds its prompt with it. The roster and the wake wait for the
      // close: events the closing process already queued could put a cleared roster back.
      const recordReleasedBackgroundWork = (
        released: ReadonlyArray<ReleasedProviderThread>,
        reason: ProviderSessionReleaseReason,
      ) =>
        Effect.forEach(released, (entry) =>
          reason === "server_shutdown"
            ? Effect.succeed(entry)
            : Effect.gen(function* () {
                for (let attempt = 0; attempt < 3; attempt++) {
                  const projection = yield* projectionStore.getThreadRecords(entry.threadId, [
                    "providerThreads",
                    "runs",
                  ]);
                  const providerThread = projection.providerThreads.find(
                    (candidate) => candidate.id === entry.providerThreadId,
                  );
                  if (providerThread === undefined) return entry;
                  const record = yield* releasedWorkRecord({
                    reason,
                    threadId: entry.threadId,
                    providerSessionId: entry.providerSessionId,
                    providerThread,
                    runs: projection.runs,
                    stopped: entry.tasks,
                    recordedByRelease: entry.recordedByRelease,
                    now: yield* DateTime.now,
                  });
                  if (record.events.length === 0) return entry;
                  const { committed } = yield* eventSink.writeIfProviderThreadUnchanged({
                    expected: providerThread,
                    events: record.events,
                  });
                  if (committed) {
                    return { ...entry, recordedByRelease: new Set(record.recorded) };
                  }
                }
                return entry;
              }).pipe(
                // The roster's own write after the close records it then.
                Effect.catchCause((cause) =>
                  Effect.logWarning("orchestration-v2.provider-session-release-record-failed", {
                    providerSessionId: entry.providerSessionId,
                    providerThreadId: entry.providerThreadId,
                    cause,
                  }).pipe(Effect.as(entry)),
                ),
              ),
        );

      // The closed process cannot report its background subagents' end either, and the release
      // already ended its subscribers. Ended here, like the roster, or they show as running.
      const endReleasedSubagents = Effect.fnUntraced(function* (input: {
        readonly threadId: ThreadId;
        readonly providerSessionId: ProviderSessionId;
        readonly stopped: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
        readonly now: DateTime.Utc;
      }) {
        const nativeTaskIds = new Set(
          input.stopped.flatMap((task) => (task.kind === "subagent" ? [task.taskId] : [])),
        );
        if (nativeTaskIds.size === 0) return [];
        const open = ["pending", "running", "waiting"] as const;
        const projection = yield* projectionStore.getThreadRecords(
          input.threadId,
          ["nodes", "subagents", "turnItems"],
          { turnItemTypes: ["subagent"], turnItemStatuses: open },
        );
        const endedChildThreadIds = new Set<ThreadId>();
        const events: Array<OrchestrationV2DomainEvent> = [];
        for (const item of projection.turnItems) {
          if (item.type !== "subagent" || !nativeTaskIds.has(item.nativeItemRef?.nativeId ?? ""))
            continue;
          events.push(
            ...(yield* endDeadNativeSubagent({
              projection,
              subagent: item,
              status: "cancelled",
              now: input.now,
              emitted: events,
              allocateEventId: () => idAllocator.allocate.event(),
              readChildThread: (childThreadId) =>
                projectionStore
                  .getThreadRecords(
                    childThreadId,
                    ["nodes", "providerTurns", "subagents", "turnItems"],
                    { turnItemRunIds: [null], turnItemStatuses: open },
                  )
                  .pipe(
                    Effect.catchTags({
                      ProjectionStoreThreadNotFoundError: () => Effect.succeed(null),
                    }),
                  ),
              endedChildThreadIds,
            })),
          );
        }
        return events;
      });

      // Tool calls the dead process started never report an end either, and run finalization
      // keeps them open for a late result. Items started after the release belong to a
      // replacement session.
      const writeReleasedToolCallEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedToolCallEvents",
      )(function* (released: ReleasedProviderThread, releasedAt: DateTime.Utc) {
        const { threadId, providerSessionId, providerThreadId, driver } = released;
        const readCutOff = projectionStore
          .getThreadRecords(threadId, ["turnItems"], {
            turnItemTypes: releasedToolCallTypes,
            turnItemStatuses: activeTurnItemStatuses,
          })
          .pipe(
            Effect.map((projection) =>
              projection.turnItems.filter(
                (item) =>
                  item.providerThreadId === providerThreadId &&
                  DateTime.isLessThanOrEqualTo(item.startedAt ?? item.updatedAt, releasedAt),
              ),
            ),
          );
        // One write per item: a late completion from the dead session's queued events rejects
        // only the interrupt of its own item, and that item then is no longer open. Read again
        // after each pass: queued events can also store more cut-off items.
        let pending = yield* readCutOff;
        for (let pass = 0; pass < 3 && pending.length > 0; pass++) {
          const { nodes } = yield* projectionStore.getThreadRecords(threadId, ["nodes"], {
            nodeIds: pending.flatMap((item) => (item.nodeId === null ? [] : [item.nodeId])),
          });
          for (const item of pending) {
            const now = yield* DateTime.now;
            const node = nodes.find((candidate) => candidate.id === item.nodeId);
            const events: Array<OrchestrationV2DomainEvent> = [];
            if (node !== undefined && isOrchestrationV2WorkActive(node.status)) {
              events.push({
                id: yield* idAllocator.allocate.event(),
                type: "node.updated",
                threadId,
                ...(node.runId === null ? {} : { runId: node.runId }),
                nodeId: node.id,
                driver,
                occurredAt: now,
                payload: { ...node, status: "interrupted", completedAt: now },
              });
            }
            events.push({
              id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
              type: "turn-item.updated",
              threadId,
              ...(item.runId === null ? {} : { runId: item.runId }),
              ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
              driver,
              occurredAt: now,
              payload: { ...item, status: "interrupted", completedAt: now, updatedAt: now },
            });
            yield* eventSink.writeIfTurnItemUnchanged({ expected: item, events });
          }
          pending = yield* readCutOff;
        }
        if (pending.length === 0) return;
        yield* Effect.logWarning("orchestration-v2.provider-session-release-tool-call-conflict", {
          providerSessionId,
          providerThreadId,
          openToolCalls: pending.length,
        });
      });

      // Background native subagents die with the process too, often after their run completed,
      // so run finalization does not end them. One started or resumed after the release belongs
      // to a replacement session.
      const writeReleasedSubagentEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedSubagentEvents",
      )(function* (released: ReleasedProviderThread, releasedAt: DateTime.Utc) {
        const { threadId, providerSessionId, providerThreadId, driver } = released;
        const readCutOff = Effect.gen(function* () {
          const { subagents, turnItems } = yield* projectionStore.getThreadRecords(
            threadId,
            ["subagents", "turnItems"],
            {
              omitSettledSubagents: true,
              turnItemTypes: ["subagent"],
              turnItemStatuses: activeTurnItemStatuses,
            },
          );
          const cutOff = subagents.filter((subagent) => {
            if (
              subagent.origin !== "provider_native" ||
              subagent.driver !== driver ||
              !isOrchestrationV2WorkActive(subagent.status) ||
              DateTime.isGreaterThan(subagent.startedAt ?? subagent.updatedAt, releasedAt)
            ) {
              return false;
            }
            // Record and item are written together; a record without a live item lost its end.
            const item = turnItems.find(
              (candidate) => candidate.type === "subagent" && candidate.subagentId === subagent.id,
            );
            return item === undefined || item.providerThreadId === providerThreadId;
          });
          return { subagents: cutOff, turnItems };
        });
        let pending = yield* readCutOff;
        for (let pass = 0; pass < 3 && pending.subagents.length > 0; pass++) {
          const { nodes } = yield* projectionStore.getThreadRecords(threadId, ["nodes"], {
            nodeIds: pending.subagents.map((subagent) => subagent.id),
          });
          const projection = { ...pending, nodes };
          for (const subagent of pending.subagents) {
            const now = yield* DateTime.now;
            const allocateEventId = () => idAllocator.allocate.event();
            const events = yield* endOrphanedNativeSubagent({
              projection,
              subagentId: subagent.id,
              status: "interrupted",
              now,
              emitted: [],
              allocateEventId,
            });
            if (subagent.childThreadId !== null) {
              const child = yield* projectionStore
                .getThreadRecords(subagent.childThreadId, ["nodes", "providerTurns", "turnItems"], {
                  turnItemRunIds: [null],
                  turnItemStatuses: activeTurnItemStatuses,
                })
                .pipe(
                  Effect.catchTags({
                    ProjectionStoreThreadNotFoundError: () => Effect.succeed(null),
                  }),
                );
              if (child !== null) {
                events.push(
                  ...(yield* endRunlessRootTurns({
                    threadId: subagent.childThreadId,
                    providerInstanceId: subagent.providerInstanceId,
                    projection: child,
                    status: "interrupted",
                    now,
                    emitted: events,
                    allocateEventId,
                  })),
                );
              }
            }
            // A late update from the dead session's queued events or a resume rejects only this write.
            yield* eventSink.writeIfSubagentUnchanged({ expected: subagent, events });
          }
          pending = yield* readCutOff;
        }
        if (pending.subagents.length === 0) return;
        yield* Effect.logWarning("orchestration-v2.provider-session-release-subagent-conflict", {
          providerSessionId,
          providerThreadId,
          openSubagents: pending.subagents.length,
        });
      });

      // Like restart recovery: an unexpected exit records the work it cancelled on the run that
      // started it and wakes that run, so the agent restarts awaited work instead of waiting on it.
      const writeReleasedWorkNote = Effect.fn("ProviderSessionManager.writeReleasedWorkNote")(
        function* (
          released: Pick<
            ReleasedProviderThread,
            "threadId" | "providerSessionId" | "providerThreadId" | "lostTasks" | "lostItems"
          > & {
            readonly cause: BackgroundWorkStop;
            readonly wakes?: boolean;
          },
        ) {
          const { threadId, providerSessionId, lostTasks, lostItems, cause } = released;
          const wakes = released.wakes ?? true;
          if (lostTasks.length === 0 && lostItems.length === 0) return;
          const { providerThreads, runs, turnItems } = yield* projectionStore.getThreadRecords(
            threadId,
            ["providerThreads", "runs", "turnItems"],
            { turnItemTypes: lostWorkItemTypes, turnItemStatuses: lostTurnItemStatuses },
          );
          // Either this release or the run's consumer ended it; a late completion means it finished.
          const lostItemIds = new Set(lostItems.map((item) => item.id));
          const lost = [
            ...lostTasks.map((task) => ({
              providerThreadId: released.providerThreadId,
              work: cancelledRosterTaskWork(task),
            })),
            ...turnItems.flatMap((item) => {
              const work = lostItemIds.has(item.id) ? cancelledTurnItemWork(item) : undefined;
              const providerThreadId = awaitingProviderThreadId(item, runs);
              return work === undefined || providerThreadId == null
                ? []
                : [{ providerThreadId, work }];
            }),
          ];
          const workByRun = new Map<RunId, { run: OrchestrationV2Run; work: Array<Work> }>();
          for (const { providerThreadId, work } of lost) {
            const run = lostWorkRecordRun(runs, providerThreadId);
            if (run === undefined) continue;
            const entry = workByRun.get(run.id) ?? { run, work: [] };
            entry.work.push(work);
            workByRun.set(run.id, entry);
          }
          if (workByRun.size === 0) return;
          const now = yield* DateTime.now;
          const events: Array<OrchestrationV2DomainEvent> = [];
          const effects: Array<EffectOutbox.PendingOrchestrationEffectV2> = [];
          if (lostTasks.length > 0) {
            const lostTaskIds = new Set(lostTasks.map((task) => task.taskId));
            const providerThread = providerThreads.find(
              (candidate) => candidate.id === released.providerThreadId,
            );
            const tasks = providerThread?.pendingBackgroundTasks ?? [];
            const remaining = tasks.filter((task) => !lostTaskIds.has(task.taskId));
            if (providerThread !== undefined && remaining.length !== tasks.length) {
              events.push({
                id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
                type: "provider-thread.updated",
                threadId,
                driver: providerThread.driver,
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...providerThread,
                  pendingBackgroundTasks: remaining,
                  updatedAt: now,
                },
              });
            }
          }
          for (const { run, work } of workByRun.values()) {
            const record = lostBackgroundWorkRecord({ run, cause, work, now });
            events.push({
              id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
              type: "run.background-work-cancelled",
              threadId,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: now,
              payload: {
                runId: run.id,
                restartCancelledBackgroundWork: record.restartCancelledBackgroundWork,
              },
            });
            if (record.notice !== undefined) {
              events.push({
                id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
                type: "turn-item.updated",
                threadId,
                runId: run.id,
                ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: record.notice,
              });
            }
            if (wakes) {
              effects.push({
                id: `effect:restart-continuation:${run.id}`,
                commandId: CommandId.make(`command:provider-exit-continuation:${run.id}`),
                threadId,
                request: {
                  type: "provider-runtime.continue",
                  sourceRunId: run.id,
                  cause: "provider_exit",
                },
              });
            }
          }
          yield* eventSink.writeWithEffects({ events, effects });
        },
      );

      // Dead processes cannot report task endings; stale rosters keep threads Waiting. What the
      // release stopped is recorded in the roster's own write unless it was recorded before.
      const writeReleasedBackgroundWorkEvents = (
        released: ReadonlyArray<ReleasedProviderThread>,
        releasedAt: DateTime.Utc,
        reason: ProviderSessionReleaseReason,
      ) =>
        // Shutdown releases no roster here: restart recovery reconciles it.
        reason === "server_shutdown"
          ? Effect.void
          : Effect.forEach(
              released,
              ({
                threadId,
                providerSessionId,
                providerThreadId,
                tasks: stopped,
                recordedByRelease,
              }) =>
                Effect.gen(function* () {
                  const taskIds = new Set(stopped.map((task) => task.taskId));
                  for (let attempt = 0; attempt < 3; attempt++) {
                    const projection = yield* projectionStore.getThreadRecords(threadId, [
                      "providerThreads",
                      "runs",
                    ]);
                    const providerThread = projection.providerThreads.find(
                      (candidate) => candidate.id === providerThreadId,
                    );
                    if (providerThread === undefined) return;
                    const tasks = providerThread.pendingBackgroundTasks ?? [];
                    const remaining = tasks.filter((task) => !taskIds.has(task.taskId));
                    const now = yield* DateTime.now;
                    // Recorded from what the process ran when it was released: its replacement
                    // may already have stored its own empty roster.
                    const record = yield* releasedWorkRecord({
                      reason,
                      threadId,
                      providerSessionId,
                      providerThread,
                      runs: projection.runs,
                      stopped,
                      recordedByRelease,
                      now,
                    });
                    const cleared: ReadonlyArray<OrchestrationV2DomainEvent> =
                      remaining.length === tasks.length
                        ? []
                        : [
                            {
                              id: yield* idAllocator.allocate.event(),
                              type: "provider-thread.updated",
                              threadId,
                              driver: providerThread.driver,
                              providerInstanceId: providerThread.providerInstanceId,
                              occurredAt: now,
                              payload: {
                                ...providerThread,
                                pendingBackgroundTasks: remaining,
                                updatedAt: now,
                              },
                            },
                          ];
                    const ended = yield* endReleasedSubagents({
                      threadId,
                      providerSessionId,
                      stopped,
                      now,
                    });
                    if (
                      cleared.length === 0 &&
                      record.events.length === 0 &&
                      record.effects.length === 0 &&
                      ended.length === 0
                    )
                      return;
                    const { committed } = yield* eventSink.writeIfProviderThreadUnchanged({
                      expected: providerThread,
                      events: [...cleared, ...record.events, ...ended],
                      effects: record.effects,
                    });
                    if (committed) return;
                  }
                  yield* Effect.logWarning(
                    "orchestration-v2.provider-session-release-roster-conflict",
                    {
                      providerSessionId,
                      providerThreadId,
                    },
                  );
                }),
              { discard: true },
            ).pipe(
              Effect.andThen(
                Effect.forEach(
                  released,
                  (thread) =>
                    writeReleasedToolCallEvents(thread, releasedAt).pipe(
                      Effect.andThen(writeReleasedSubagentEvents(thread, releasedAt)),
                      Effect.andThen(
                        writeReleasedWorkNote({
                          ...thread,
                          lostTasks: [],
                          cause: RELEASED_BACKGROUND_WORK[reason].cause,
                          wakes: RELEASED_BACKGROUND_WORK[reason].wakes !== "never",
                        }),
                      ),
                    ),
                  { discard: true },
                ),
              ),
            );

      const writeReleaseRecords = (input: {
        readonly entry: LiveSessionEntry;
        readonly reason: ProviderSessionReleaseReason;
        readonly detail?: string;
        readonly releasedProviderThreads: ReadonlyArray<ReleasedProviderThread>;
        readonly releasedAt: DateTime.Utc;
        readonly detachedThreadId?: ThreadId;
        readonly replaced: boolean;
      }) =>
        Effect.all(
          [
            input.replaced
              ? Effect.succeed(Exit.void)
              : Effect.exit(writeReleasedSessionEvents(input)),
            Effect.exit(
              writeReleasedRuntimeRequestEvents(input).pipe(
                input.entry.requestEventPermit.withPermits(1),
              ),
            ),
            Effect.exit(
              writeReleasedBackgroundWorkEvents(
                input.releasedProviderThreads,
                input.releasedAt,
                input.reason,
              ),
            ),
          ],
          { concurrency: 1 },
        ).pipe(Effect.flatMap(Exit.asVoidAll));

      // Retry after removal from the live map; later releases cannot clear stale ready sessions and approvals.
      const retryReleaseRecords = (
        input: Omit<Parameters<typeof writeReleaseRecords>[0], "replaced">,
      ) => {
        const providerSessionId = input.entry.runtime.providerSessionId;
        const attempt = Effect.gen(function* () {
          const exit = yield* Effect.exit(
            sessionOpen.withLock(
              providerSessionId,
              Effect.gen(function* () {
                const replaced = (yield* Ref.get(sessions)).has(sessionKey(providerSessionId));
                yield* writeReleaseRecords({ ...input, replaced });
              }),
            ),
          );
          if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return yield* exit;
          yield* Effect.logWarning("orchestration-v2.provider-session-release-records-failed", {
            providerSessionId,
            cause: exit.cause,
          });
          // SQL commit failures are defects; retry every cause except interruption.
          return yield* Effect.fail(exit.cause);
        });
        return attempt.pipe(
          Effect.retry({
            schedule: Schedule.exponential("1 second").pipe(
              Schedule.modifyDelay(({ duration }) =>
                Effect.succeed(Duration.min(duration, Duration.seconds(30))),
              ),
            ),
          }),
          Effect.delay("1 second"),
          FiberSet.run(releaseRecordRetries),
        );
      };

      const logReleaseFailure =
        (providerSessionId: ProviderSessionId) =>
        <E, R>(release: Effect.Effect<void, E, R>) =>
          release.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.provider-session-release-failed", {
                providerSessionId,
                cause,
              }),
            ),
          );

      // A request the event pump is persisting for this runtime lands before
      // the cutoff, and once the entry is gone the pump persists no more for
      // it.
      const removeLiveEntry = Effect.fn("ProviderSessionManager.removeLiveEntry")(
        function* (input: {
          readonly providerSessionId: ProviderSessionId;
          readonly onlyIfIdleGeneration?: number;
          readonly keepIfBusyOtherThan?: OwnBusyTurns;
          readonly keepIf?: Effect.Effect<boolean>;
          readonly keepIfEventAfterMs?: number;
        }): Effect.fn.Return<readonly [Option.Option<LiveSessionEntry>, DateTime.Utc]> {
          const key = sessionKey(input.providerSessionId);
          const candidate = (yield* Ref.get(sessions)).get(key);
          if (candidate === undefined) {
            return [Option.none<LiveSessionEntry>(), yield* DateTime.now] as const;
          }
          const remove = (keepRequested: boolean) =>
            Effect.zip(
              Ref.modify(sessions, (current) => {
                const existing = current.get(key);
                if (existing !== candidate) {
                  return [existing === undefined ? "gone" : "changed", current] as const;
                }
                if (
                  input.onlyIfIdleGeneration !== undefined &&
                  (existing.busyTurns.size > 0 ||
                    existing.idleGeneration !== input.onlyIfIdleGeneration)
                ) {
                  return ["kept", current] as const;
                }
                const own = input.keepIfBusyOtherThan;
                if (
                  keepRequested ||
                  (own !== undefined &&
                    [...existing.busyTurns].some(
                      // A load only holds off idle release: a stop does not wait for one, and a
                      // working sibling keeps the session through otherWorkingThreads or keepIf.
                      (turnKey) =>
                        !turnKey.startsWith(BUSY_LOAD_PREFIX) && !isOwnBusyTurn(turnKey, own),
                    ))
                ) {
                  if (own === undefined) return ["kept", current] as const;
                  // The caller settled its own turns; one whose end never arrives must not keep
                  // the session from going idle once the turn it was kept for ends.
                  const kept = new Map(current);
                  kept.set(key, {
                    ...existing,
                    busyTurns: new Set(
                      [...existing.busyTurns].filter((turnKey) => !isOwnBusyTurn(turnKey, own)),
                    ),
                  });
                  return ["kept", kept] as const;
                }
                if (
                  input.keepIfEventAfterMs !== undefined &&
                  Ref.getUnsafe(existing.lastProviderEventAtMs) > input.keepIfEventAfterMs
                ) {
                  return ["kept", current] as const;
                }
                const updated = new Map(current);
                updated.delete(key);
                return ["removed", updated] as const;
              }),
              DateTime.now,
            );
          const [outcome, releasedAt] = yield* (input.keepIf ?? Effect.succeed(false)).pipe(
            Effect.flatMap(remove),
            candidate.requestEventPermit.withPermits(1),
          );
          if (outcome === "changed") return yield* removeLiveEntry(input);
          return [
            outcome === "removed" ? Option.some(candidate) : Option.none<LiveSessionEntry>(),
            releasedAt,
          ] as const;
        },
      );

      // A close that outlives its deadline goes on, and shutdown waits for it: Effect detaches a
      // closing scope from its parent, so closing sessionScopes alone would let a session's processes
      // outlive the server's teardown.
      const lateScopeCloses = new Set<Fiber.Fiber<Exit.Exit<void>>>();

      // Scope close can wedge on a misbehaving adapter finalizer (e.g. a
      // provider process that never yields its message stream).
      const closeScopeWithin = Effect.fn("ProviderSessionManager.closeScopeWithin")(function* (
        scope: Scope.Closeable,
        annotations: { readonly providerSessionId?: ProviderSessionId; readonly reason: string },
      ) {
        // scope-close-awaited: joined below, and a late close is tracked in lateScopeCloses.
        const closeFiber = yield* Scope.close(scope, Exit.void).pipe(
          Effect.tap(() => Effect.sync(() => scopeWorkspaces.delete(scope))),
          Effect.exit,
          Effect.forkDetach({ startImmediately: true }),
        );
        const closeExit = yield* Fiber.join(closeFiber).pipe(
          Effect.timeoutOption(RELEASE_SCOPE_CLOSE_TIMEOUT_MS),
        );
        if (Option.isNone(closeExit)) {
          yield* Effect.logWarning("orchestration-v2.provider-session-scope-close-timeout", {
            ...annotations,
            timeoutMs: RELEASE_SCOPE_CLOSE_TIMEOUT_MS,
          });
          lateScopeCloses.add(closeFiber);
          yield* Fiber.join(closeFiber).pipe(
            Effect.flatMap((exit) =>
              Exit.isFailure(exit)
                ? Effect.logWarning("orchestration-v2.provider-session-scope-close-failed", {
                    ...annotations,
                    cause: exit.cause,
                  })
                : Effect.logInfo(
                    "orchestration-v2.provider-session-scope-close-completed-late",
                    annotations,
                  ),
            ),
            Effect.ensuring(Effect.sync(() => lateScopeCloses.delete(closeFiber))),
            Effect.forkDetach,
          );
        }
        return closeExit;
      });

      const releaseEntry = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly reason: ProviderSessionReleaseReason;
        readonly detail?: string;
        readonly detachedThreadId?: ThreadId;
        readonly cancelIdleFiber?: boolean;
        readonly onlyIfIdleGeneration?: number;
        readonly keepIfBusyOtherThan?: OwnBusyTurns;
        readonly keepIf?: Effect.Effect<boolean>;
        readonly keepIfEventAfterMs?: number;
        readonly gracefulSubscribers?: boolean;
        readonly eventStreamCause?: Cause.Cause<ProviderAdapter.ProviderAdapterV2Error>;
      }) =>
        Effect.acquireUseRelease(
          removeLiveEntry(input),
          ([entry, releasedAt]) =>
            Option.match(entry, {
              onNone: () => Effect.void,
              onSome: (entry) =>
                Effect.gen(function* () {
                  const detachedForUpdate =
                    input.reason === "server_shutdown" && (yield* isEntryDetachedForUpdate(entry));
                  if (detachedForUpdate) {
                    if (input.cancelIdleFiber !== false) {
                      yield* cancelIdleFiber(entry.idleFiber);
                    }
                    yield* interruptSubscribers(entry);
                    yield* closeScopeWithin(entry.scope, {
                      providerSessionId: input.providerSessionId,
                      reason: input.reason,
                    });
                    return;
                  }
                  const detachedThread =
                    input.detachedThreadId === undefined
                      ? {}
                      : { detachedThreadId: input.detachedThreadId };
                  const releasedProviderThreads = yield* recordReleasedBackgroundWork(
                    yield* readReleasedProviderThreads({
                      entry,
                      reason: input.reason,
                      ...detachedThread,
                    }),
                    input.reason,
                  );
                  if (input.cancelIdleFiber !== false) {
                    yield* cancelIdleFiber(entry.idleFiber);
                  }
                  // Queued events can persist tool calls after the release-time scan.
                  const afterDrain = Effect.forEach(
                    releasedProviderThreads,
                    (thread) =>
                      writeReleasedToolCallEvents(thread, releasedAt).pipe(
                        Effect.andThen(writeReleasedSubagentEvents(thread, releasedAt)),
                      ),
                    { discard: true },
                  ).pipe(logReleaseFailure(input.providerSessionId));
                  if (input.gracefulSubscribers === true) {
                    yield* endSubscribers(entry, afterDrain);
                  } else if (input.reason === "server_shutdown") {
                    yield* interruptSubscribers(entry);
                  } else {
                    yield* failSubscribers(
                      entry,
                      input.detail ?? `Provider session released: ${input.reason}.`,
                      afterDrain,
                      input.eventStreamCause,
                      input.detachedThreadId,
                    );
                  }
                  const closeExit = yield* closeScopeWithin(entry.scope, {
                    providerSessionId: input.providerSessionId,
                    reason: input.reason,
                  });
                  const records = {
                    entry,
                    reason: input.reason,
                    ...(input.detail === undefined ? {} : { detail: input.detail }),
                    releasedProviderThreads,
                    releasedAt,
                    ...detachedThread,
                  };
                  const recorded = yield* Effect.exit(
                    writeReleaseRecords({ ...records, replaced: false }),
                  );
                  if (Exit.isFailure(recorded)) {
                    yield* retryReleaseRecords(records);
                    return yield* recorded;
                  }
                  if (Option.isSome(closeExit) && Exit.isFailure(closeExit.value)) {
                    return yield* Effect.failCause(closeExit.value.cause);
                  }
                }).pipe(
                  withMetrics({
                    counter: providerSessionsTotal,
                    attributes: {
                      provider: entry.runtime.driver,
                      operation: "release",
                      reason: input.reason,
                    },
                  }),
                ),
            }),
          ([entry]) =>
            Option.match(entry, {
              onNone: () => Effect.void,
              onSome: Effect.fn("ProviderSessionManager.revokeReleasedMcpCredentials")(
                function* (entry) {
                  if (
                    input.reason === "server_shutdown" &&
                    (yield* isEntryDetachedForUpdate(entry))
                  ) {
                    return;
                  }
                  // Revoke recorded credentials after process death, except those held by live replacements.
                  const current = yield* Ref.get(sessions);
                  yield* Effect.forEach(
                    entry.mcpCredentialIdByThread,
                    ([threadId, mcpCredentialId]) => {
                      // Only holders of this credential may prevent its revocation; stale credentials must not leak it.
                      const heldElsewhere =
                        isMcpCredentialReserved(threadId, mcpCredentialId) ||
                        Array.from(current.values()).some(
                          (other) =>
                            other !== entry &&
                            (other.attachedThreadIds.has(threadId) ||
                              other.mcpCredentialIdByThread.get(threadId) === mcpCredentialId),
                        );
                      return heldElsewhere
                        ? Effect.void
                        : clearMcpSession(threadId, mcpCredentialId);
                    },
                    { discard: true },
                  );
                },
              ),
            }),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.fail(
              new ProviderSessionReleaseError({
                providerSessionId: input.providerSessionId,
                reason: input.reason,
                cause,
              }),
            ),
          ),
        );

      // Untraced: each caller is its own traced method.
      const releaseEntryAndReport = Effect.fnUntraced(function* (
        input: Parameters<typeof releaseEntry>[0],
      ) {
        const key = sessionKey(input.providerSessionId);
        const before = (yield* Ref.get(sessions)).get(key);
        yield* releaseEntry(input);
        // Scope, not presence: open can install a replacement under the same id meanwhile, and
        // a kept entry is rewritten with the same scope.
        return before !== undefined && (yield* Ref.get(sessions)).get(key)?.scope !== before.scope;
      });

      // A release expires an open approval or question, and the provider's
      // background tasks die with its process. A failed read counts as both.
      const unfinishedLiveRecords = (entry: LiveSessionEntry) => {
        const providerSessionId = entry.runtime.providerSessionId;
        return Effect.forEach(entry.attachedThreadIds, (threadId) =>
          projectionStore.getThreadRecords(threadId, ["runtimeRequests", "providerThreads"], {
            runtimeRequestStatuses: ["pending"],
          }),
        ).pipe(
          Effect.map((projections) => ({
            openRequest: projections.some((projection) =>
              projection.runtimeRequests.some(
                (request) =>
                  request.responseCapability.type === "live" &&
                  request.responseCapability.providerSessionId === providerSessionId,
              ),
            ),
            backgroundTasks: projections.some((projection) =>
              projection.providerThreads.some(
                (providerThread) =>
                  providerThread.providerSessionId === providerSessionId &&
                  (providerThread.pendingBackgroundTasks ?? []).length > 0,
              ),
            ),
          })),
          Effect.orElseSucceed(() => ({ openRequest: true, backgroundTasks: true })),
        );
      };

      const releaseIfStillIdle = Effect.fn("ProviderSessionManager.releaseIfStillIdle")(
        function* (input: {
          readonly providerSessionId: ProviderSessionId;
          readonly generation: number;
        }): Effect.fn.Return<void> {
          const current = yield* Ref.get(sessions);
          const key = sessionKey(input.providerSessionId);
          const entry = current.get(key);
          if (
            entry === undefined ||
            entry.busyTurns.size > 0 ||
            entry.idleGeneration !== input.generation
          ) {
            return;
          }
          // Capture runtime identity before yielding; replacements can reuse the session id.
          const probedRuntime = entry.runtime;
          const hasPendingWork =
            // Background work is the adapter's to report; a stale projection must not pin for hours.
            (yield* unfinishedLiveRecords(entry)).openRequest ||
            (probedRuntime.hasPendingBackgroundWork === undefined
              ? false
              : yield* probedRuntime.hasPendingBackgroundWork.pipe(
                  Effect.catchCause(() => Effect.succeed(false)),
                )) ||
            // Closing now would skip the archive of a child whose parent has not taken its result.
            Option.isSome(
              yield* Effect.findFirst(entry.idleThreadUnloads.values(), ({ threadId }) =>
                delegatedChildArchive(threadId).pipe(
                  Effect.map((child) => child === "awaiting_delivery"),
                ),
              ),
            );
          if (hasPendingWork) {
            const now = yield* Clock.currentTimeMillis;
            const pinnedSinceMs = entry.pinnedSinceMs ?? now;
            if (now - pinnedSinceMs < maxIdlePinMs) {
              const shouldContinuePin = yield* Ref.modify(sessions, (latest) => {
                const latestEntry = latest.get(key);
                if (
                  latestEntry === undefined ||
                  latestEntry.busyTurns.size > 0 ||
                  latestEntry.idleGeneration !== input.generation ||
                  latestEntry.runtime !== probedRuntime
                ) {
                  return [false, latest] as const;
                }
                const updated = new Map(latest);
                updated.set(key, { ...latestEntry, pinnedSinceMs });
                return [true, updated] as const;
              });
              if (!shouldContinuePin) {
                return;
              }
              yield* Effect.logInfo("orchestration-v2.driver-session.idle-release-deferred", {
                providerSessionId: input.providerSessionId,
                pinnedForMs: now - pinnedSinceMs,
              });
              // Recheck on this fiber; scheduleIdleReleaseInternal would interrupt it and self-deadlock.
              yield* Effect.sleep(Duration.millis(idleTimeoutFor(probedRuntime)));
              return yield* releaseIfStillIdle(input);
            }
            yield* Effect.logWarning("orchestration-v2.driver-session.idle-release-pin-expired", {
              providerSessionId: input.providerSessionId,
              pinnedForMs: now - pinnedSinceMs,
            });
          }
          // Closing skips the threads' own idle unloads, so archive delivered children first.
          yield* Effect.forEach(
            entry.idleThreadUnloads,
            ([providerThreadId, pending]) =>
              unloadIdleThread({
                providerSessionId: input.providerSessionId,
                threadId: pending.threadId,
                providerThreadId,
                generation: pending.generation,
                archiveOnly: true,
              }),
            { discard: true },
          );
          // Adapter probes yield; guard busyTurns and idleGeneration atomically when removing the entry.
          yield* releaseEntry({
            providerSessionId: input.providerSessionId,
            reason: "idle_timeout",
            cancelIdleFiber: false,
            onlyIfIdleGeneration: input.generation,
            // A request whose persist outlasted the probe above lands before this check.
            ...(hasPendingWork
              ? {}
              : {
                  keepIf: unfinishedLiveRecords(entry).pipe(
                    Effect.map((records) => records.openRequest),
                  ),
                }),
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.driver-session.idle-release-failed", {
                providerSessionId: input.providerSessionId,
                cause,
              }),
            ),
          );
          const kept = (yield* Ref.get(sessions)).get(key);
          if (
            !hasPendingWork &&
            kept?.runtime === probedRuntime &&
            kept.idleGeneration === input.generation
          ) {
            yield* Effect.sleep(Duration.millis(idleTimeoutFor(probedRuntime)));
            return yield* releaseIfStillIdle(input);
          }
        },
      );

      const withActivityError = <A, E, R>(
        providerSessionId: ProviderSessionId,
        effect: Effect.Effect<A, E, R>,
      ): Effect.Effect<A, ProviderSessionActivityError, R> =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.fail(
              new ProviderSessionActivityError({
                providerSessionId,
                cause,
              }),
            ),
          ),
        );

      // Provider activity restarts the pin budget, so background work that keeps
      // reporting progress (a long Claude workflow) is never cut off; only work
      // that went silent for maxIdlePinMs is released. Progress events can be
      // frequent, so keep this untraced.
      const scheduleIdleReleaseInternal = Effect.fnUntraced(function* (
        providerSessionId: ProviderSessionId,
        options?: { readonly providerActivity?: boolean },
      ) {
        const key = sessionKey(providerSessionId);
        const current = yield* Ref.get(sessions);
        const entry = current.get(key);
        if (entry === undefined || entry.busyTurns.size > 0) {
          return;
        }

        yield* cancelIdleFiber(entry.idleFiber);
        const generation = entry.idleGeneration + 1;
        const idleFiber = yield* Effect.sleep(Duration.millis(idleTimeoutFor(entry.runtime))).pipe(
          Effect.andThen(releaseIfStillIdle({ providerSessionId, generation })),
          Effect.forkIn(layerScope),
        );
        yield* Ref.update(sessions, (latest) => {
          const latestEntry = latest.get(key);
          if (latestEntry === undefined || latestEntry.busyTurns.size > 0) {
            return latest;
          }
          const updated = new Map(latest);
          updated.set(key, {
            ...latestEntry,
            idleGeneration: generation,
            idleFiber,
            ...(options?.providerActivity === true ? { pinnedSinceMs: null } : {}),
          });
          return updated;
        });
      });

      const scheduleIdleRelease = (providerSessionId: ProviderSessionId) =>
        withActivityError(providerSessionId, scheduleIdleReleaseInternal(providerSessionId));

      const touchActivity = (
        providerSessionId: ProviderSessionId,
        options?: { readonly providerActivity?: boolean },
      ) =>
        withActivityError(
          providerSessionId,
          scheduleIdleReleaseInternal(providerSessionId, options),
        );

      const attachThread = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
      }) =>
        withActivityError(
          input.providerSessionId,
          Ref.modify(sessions, (current) => {
            const entry = current.get(sessionKey(input.providerSessionId));
            if (entry === undefined || entry.attachedThreadIds.has(input.threadId)) {
              return [undefined, current] as const;
            }
            const updated = new Map(current);
            updated.set(sessionKey(input.providerSessionId), {
              ...entry,
              attachedThreadIds: new Set([...entry.attachedThreadIds, input.threadId]),
            });
            return [entry.runtime, updated] as const;
          }),
        );

      const removeThreadAttachment = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
      }) =>
        Ref.update(sessions, (current) => {
          const key = sessionKey(input.providerSessionId);
          const entry = current.get(key);
          if (
            entry === undefined ||
            entry.runtime !== input.runtime ||
            !entry.attachedThreadIds.has(input.threadId)
          ) {
            return current;
          }
          const attachedThreadIds = new Set(entry.attachedThreadIds);
          attachedThreadIds.delete(input.threadId);
          const loadedProviderThreadKeyByThread = new Map(entry.loadedProviderThreadKeyByThread);
          loadedProviderThreadKeyByThread.delete(input.threadId);
          const linkedEnvironmentsByThread = new Map(entry.linkedEnvironmentsByThread);
          linkedEnvironmentsByThread.delete(input.threadId);
          const updated = new Map(current);
          updated.set(key, {
            ...entry,
            attachedThreadIds,
            loadedProviderThreadKeyByThread,
            linkedEnvironmentsByThread,
          });
          return updated;
        });

      const isProviderThreadLoaded = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly providerThreadKey: string;
      }) =>
        Ref.get(sessions).pipe(
          Effect.map(
            (current) =>
              current
                .get(sessionKey(input.providerSessionId))
                ?.loadedProviderThreadKeyByThread.get(input.threadId) === input.providerThreadKey,
          ),
        );

      const forgetProviderThreadLoaded = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
      }) =>
        Ref.update(sessions, (current) => {
          const key = sessionKey(input.providerSessionId);
          const entry = current.get(key);
          if (
            entry?.runtime !== input.runtime ||
            !entry.loadedProviderThreadKeyByThread.has(input.threadId)
          ) {
            return current;
          }
          const loadedProviderThreadKeyByThread = new Map(entry.loadedProviderThreadKeyByThread);
          loadedProviderThreadKeyByThread.delete(input.threadId);
          return new Map(current).set(key, { ...entry, loadedProviderThreadKeyByThread });
        });

      /** Pass the setting read before a native load; cache hits keep the earlier record. */
      const markProviderThreadLoaded = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly providerThreadKey: string;
        readonly linkedEnvironments: boolean | null | undefined;
      }) =>
        Ref.update(sessions, (current) => {
          const key = sessionKey(input.providerSessionId);
          const entry = current.get(key);
          if (entry === undefined) {
            return current;
          }
          const loadedProviderThreadKeyByThread = new Map(entry.loadedProviderThreadKeyByThread);
          loadedProviderThreadKeyByThread.set(input.threadId, input.providerThreadKey);
          const linkedEnvironmentsByThread = new Map(entry.linkedEnvironmentsByThread);
          if (
            input.linkedEnvironments !== undefined &&
            !linkedEnvironmentsByThread.has(input.threadId)
          ) {
            linkedEnvironmentsByThread.set(input.threadId, input.linkedEnvironments);
          }
          const updated = new Map(current);
          updated.set(key, {
            ...entry,
            loadedProviderThreadKeyByThread,
            linkedEnvironmentsByThread,
          });
          return updated;
        });

      const ensureThreadAttached = <E = never>(input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly providerInstanceId: ProviderInstanceId;
        /** Replaces issuing a credential, as for a process that already runs with one. */
        readonly prepareCredential?: Effect.Effect<PreparedMcpCredential, E>;
      }) =>
        Effect.suspend(() => {
          let attachedTo: ProviderAdapter.ProviderAdapterV2SessionRuntime | undefined;
          let preparedForCleanup: PreparedMcpCredential | undefined;
          let reservationDropped = false;
          const dropReservation = () => {
            if (!reservationDropped && preparedForCleanup?.mcpCredentialId !== undefined) {
              reservationDropped = true;
              dropMcpCredentialReservation(input.threadId, preparedForCleanup.mcpCredentialId);
            }
          };
          // Lock attach through rollback so concurrent attaches cannot observe an attachment about to be undone.
          const attach = Effect.gen(function* () {
            const attached = yield* attachThread(input).pipe(
              // Record without interruption so cleanup undoes only this call's attachment.
              Effect.tap((runtime) => Effect.sync(() => (attachedTo = runtime))),
              Effect.uninterruptible,
            );
            if (attached !== undefined) {
              // A refused review attach rolls back; the adapter then finds no review session and refuses the turn.
              const prepared = yield* (
                input.prepareCredential ??
                prepareMcpSession(input.threadId, input.providerInstanceId).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProviderSessionActivityError({
                        providerSessionId: input.providerSessionId,
                        cause,
                      }),
                  ),
                )
              );
              preparedForCleanup = prepared;
              if (prepared.mcpCredentialId !== undefined) {
                const mcpCredentialId = prepared.mcpCredentialId;
                yield* Ref.update(sessions, (current) => {
                  const key = sessionKey(input.providerSessionId);
                  const entry = current.get(key);
                  if (entry === undefined) return current;
                  const mcpCredentialIdByThread = new Map(entry.mcpCredentialIdByThread);
                  mcpCredentialIdByThread.set(input.threadId, mcpCredentialId);
                  const updated = new Map(current);
                  updated.set(key, { ...entry, mcpCredentialIdByThread });
                  return updated;
                });
              }
              const entry = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
              if (entry !== undefined) {
                yield* withActivityError(
                  input.providerSessionId,
                  writeProviderSessionEvents({
                    runtime: entry.runtime,
                    threadIds: [input.threadId],
                    type: "provider-session.attached",
                    payload: entry.runtime.providerSession,
                  }),
                );
              }
            }
          }).pipe(
            Effect.onError(() =>
              attachedTo === undefined
                ? Effect.void
                : removeThreadAttachment({ ...input, runtime: attachedTo }).pipe(
                    Effect.andThen(
                      Effect.suspend(() => {
                        dropReservation();
                        // Other live processes hold reused MCP credentials; revocation would break their clients.
                        if (preparedForCleanup?.issued !== true) return Effect.void;
                        const mcpCredentialId = preparedForCleanup.mcpCredentialId;
                        const attachedRuntime = attachedTo;
                        return Ref.get(sessions).pipe(
                          Effect.flatMap((current) =>
                            (mcpCredentialId !== undefined &&
                              isMcpCredentialReserved(input.threadId, mcpCredentialId)) ||
                            Array.from(current.values()).some(
                              (other) =>
                                other.runtime !== attachedRuntime &&
                                (other.attachedThreadIds.has(input.threadId) ||
                                  (mcpCredentialId !== undefined &&
                                    other.mcpCredentialIdByThread.get(input.threadId) ===
                                      mcpCredentialId)),
                            )
                              ? Effect.void
                              : clearMcpSession(input.threadId, mcpCredentialId),
                          ),
                        );
                      }),
                    ),
                  ),
            ),
          );
          return threadAttachment
            .withLock(threadAttachmentKey(input), attach)
            .pipe(Effect.ensuring(Effect.sync(dropReservation)));
        });

      // Marks only the entry this runtime belongs to: a released or replaced session must not
      // gain a busy turn that never ends. Succeeds with whether the turn was marked.
      const markBusy = (
        providerSessionId: ProviderSessionId,
        turnKey: string,
        runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
      ) =>
        withActivityError(
          providerSessionId,
          Effect.gen(function* () {
            const key = sessionKey(providerSessionId);
            const marked = yield* Ref.modify(sessions, (current) => {
              const entry = current.get(key);
              if (
                entry === undefined ||
                entry.runtime !== runtime ||
                changingCredentials.has(runtime.instanceId)
              ) {
                return [undefined, current] as const;
              }
              const updated = new Map(current);
              updated.set(key, {
                ...entry,
                busyTurns: new Set(entry.busyTurns).add(turnKey),
                idleFiber: null,
                pinnedSinceMs: null,
              });
              return [{ idleFiber: entry.idleFiber }, updated] as const;
            });
            if (marked === undefined) return false;
            yield* cancelIdleFiber(marked.idleFiber);
            return true;
          }),
        );

      const clearBusy = Effect.fnUntraced(function* (
        providerSessionId: ProviderSessionId,
        turnKey: string,
      ) {
        const key = sessionKey(providerSessionId);
        yield* Ref.update(sessions, (current) => {
          const entry = current.get(key);
          if (entry === undefined) {
            return current;
          }
          const busyTurns = new Set(entry.busyTurns);
          busyTurns.delete(turnKey);
          const updated = new Map(current);
          updated.set(key, {
            ...entry,
            busyTurns,
          });
          return updated;
        });
        yield* scheduleIdleReleaseInternal(providerSessionId);
      });

      const markIdle = (
        providerSessionId: ProviderSessionId,
        providerThreadId: ProviderThreadId,
        runOrdinal: number,
      ) =>
        withActivityError(
          providerSessionId,
          clearBusy(providerSessionId, busyTurnKey(providerThreadId, runOrdinal)).pipe(
            Effect.andThen(scheduleThreadUnload(providerSessionId, providerThreadId)),
          ),
        );

      const hasBusyTurn = (entry: LiveSessionEntry, providerThreadId: ProviderThreadId) => {
        const prefix = busyTurnPrefix(providerThreadId);
        for (const turnKey of entry.busyTurns) {
          if (turnKey.startsWith(prefix)) return true;
        }
        return false;
      };

      const updateIdleThreadUnload = (
        providerSessionId: ProviderSessionId,
        providerThreadId: ProviderThreadId,
        update: (current: IdleThreadUnload | undefined) => IdleThreadUnload | undefined,
      ) =>
        Ref.modify(sessions, (current) => {
          const key = sessionKey(providerSessionId);
          const entry = current.get(key);
          if (entry === undefined) return [undefined, current] as const;
          const previous = entry.idleThreadUnloads.get(providerThreadId);
          const next = update(previous);
          const idleThreadUnloads = new Map(entry.idleThreadUnloads);
          if (next === undefined) idleThreadUnloads.delete(providerThreadId);
          else idleThreadUnloads.set(providerThreadId, next);
          const updated = new Map(current);
          updated.set(key, { ...entry, idleThreadUnloads });
          return [previous, updated] as const;
        });

      /**
       * Called before the thread is resumed or given a turn, so an unload
       * cannot land between a resume that found the thread loaded and the turn
       * that relies on it.
       */
      const holdThreadLoaded = Effect.fn("ProviderSessionManager.holdThreadLoaded")(
        function* (input: {
          readonly providerSessionId: ProviderSessionId;
          readonly threadId: ThreadId;
          readonly providerThread: OrchestrationV2ProviderThread;
        }) {
          const entry = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
          if (
            entry === undefined ||
            !entry.supportsMultipleProviderThreads ||
            entry.exposedRuntime.unloadThread === undefined ||
            input.providerThread.nativeThreadRef === null
          ) {
            return;
          }
          const previous = yield* updateIdleThreadUnload(
            input.providerSessionId,
            input.providerThread.id,
            (current) => ({
              threadId: input.threadId,
              providerThread: input.providerThread,
              generation: (current?.generation ?? 0) + 1,
              fiber: null,
            }),
          );
          yield* cancelIdleFiber(previous?.fiber ?? null);
        },
      );

      const scheduleThreadUnload = Effect.fn("ProviderSessionManager.scheduleThreadUnload")(
        function* (providerSessionId: ProviderSessionId, providerThreadId: ProviderThreadId) {
          const entry = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
          if (entry === undefined || hasBusyTurn(entry, providerThreadId)) return;
          const pending = entry.idleThreadUnloads.get(providerThreadId);
          if (pending === undefined) return;
          const generation = pending.generation + 1;
          const fiber = yield* Effect.sleep(Duration.millis(idleTimeoutFor(entry.runtime))).pipe(
            Effect.andThen(
              unloadIdleThread({
                providerSessionId,
                threadId: pending.threadId,
                providerThreadId,
                generation,
              }),
            ),
            Effect.forkIn(layerScope),
          );
          const previous = yield* updateIdleThreadUnload(
            providerSessionId,
            providerThreadId,
            (current) =>
              current?.generation === pending.generation
                ? { ...current, generation, fiber }
                : current,
          );
          yield* cancelIdleFiber(
            previous?.generation === pending.generation ? previous.fiber : fiber,
          );
        },
      );

      // Provider clients list a delegated child as an ordinary conversation, so a
      // finished one is archived once its parent has the result.
      const delegatedChildArchive = Effect.fn("ProviderSessionManager.delegatedChildArchive")(
        function* (threadId: ThreadId) {
          const { thread, runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
            runStatuses: [],
            includeLatestRun: true,
          });
          // Follow-up tasks name their run; the initial task is the node the child forked from.
          const taskId =
            runs.at(-1)?.delegatedTaskId ??
            (thread.forkedFrom?.type === "node" ? thread.forkedFrom.nodeId : undefined);
          const parentThreadId = thread.lineage.parentThreadId;
          if (parentThreadId === null || taskId === undefined) return undefined;
          const task = (yield* projectionStore.getThreadRecords(parentThreadId, ["subagents"], {
            subagentIds: [taskId],
          })).subagents[0];
          if (
            task?.origin !== "app_owned" ||
            task.childThreadId !== threadId ||
            task.status !== "completed"
          ) {
            return undefined;
          }
          const delivery = task.completionDelivery?.state;
          if (delivery === "pending" || delivery === "claimed") return "awaiting_delivery";
          return delivery === "delivered" || delivery === "acknowledged" ? "ready" : undefined;
        },
        (effect) => effect.pipe(Effect.orElseSucceed(() => undefined)),
      );

      const unloadIdleThread = Effect.fn("ProviderSessionManager.unloadIdleThread")(
        function* (input: {
          readonly providerSessionId: ProviderSessionId;
          readonly threadId: ThreadId;
          readonly providerThreadId: ProviderThreadId;
          readonly generation: number;
          /** Session release unloads only the threads it would archive, and never waits. */
          readonly archiveOnly?: boolean;
        }): Effect.fn.Return<void> {
          const outcome = yield* threadAttachment.withLock(
            threadAttachmentKey(input),
            Effect.gen(function* () {
              const key = sessionKey(input.providerSessionId);
              const entry = (yield* Ref.get(sessions)).get(key);
              const pending = entry?.idleThreadUnloads.get(input.providerThreadId);
              const unloadThread = entry?.exposedRuntime.unloadThread;
              if (
                entry === undefined ||
                pending === undefined ||
                pending.generation !== input.generation ||
                unloadThread === undefined ||
                !entry.attachedThreadIds.has(input.threadId) ||
                hasBusyTurn(entry, pending.providerThread.id)
              ) {
                return "skipped" as const;
              }
              // Unloading kills background terminals; keep threads with pending work loaded.
              const hasPendingWork =
                entry.runtime.hasPendingBackgroundWorkForThread === undefined
                  ? false
                  : yield* entry.runtime
                      .hasPendingBackgroundWorkForThread(pending.providerThread)
                      .pipe(Effect.catchCause(() => Effect.succeed(false)));
              if (hasPendingWork) return { retryAfterMs: idleTimeoutFor(entry.runtime) };
              const child = yield* delegatedChildArchive(input.threadId);
              // Unloading now would miss the archive once the parent takes the result.
              if (child === "awaiting_delivery") {
                return { retryAfterMs: idleTimeoutFor(entry.runtime) };
              }
              const archive = child === "ready";
              if (input.archiveOnly === true && !archive) return "skipped" as const;
              // null when skipped, otherwise whether this native thread is the app thread's loaded one.
              const unloadsLoadedThread = yield* Ref.modify(
                sessions,
                (current): readonly [boolean | null, Map<string, LiveSessionEntry>] => {
                  const latest = current.get(key);
                  if (
                    latest?.runtime !== entry.runtime ||
                    latest.idleThreadUnloads.get(input.providerThreadId)?.generation !==
                      input.generation
                  ) {
                    return [null, current];
                  }
                  const idleThreadUnloads = new Map(latest.idleThreadUnloads);
                  idleThreadUnloads.delete(input.providerThreadId);
                  // A native thread a fresh session replaced is not what the app thread has loaded.
                  const isCurrent = isLoadKeyFor(
                    latest.loadedProviderThreadKeyByThread.get(input.threadId),
                    pending.providerThread,
                  );
                  const loadedProviderThreadKeyByThread = new Map(
                    latest.loadedProviderThreadKeyByThread,
                  );
                  if (isCurrent) loadedProviderThreadKeyByThread.delete(input.threadId);
                  const updated = new Map(current);
                  updated.set(key, {
                    ...latest,
                    loadedProviderThreadKeyByThread,
                    idleThreadUnloads,
                  });
                  return [isCurrent, updated];
                },
              );
              if (unloadsLoadedThread === null) return "skipped" as const;
              const unload = (archiveThread: boolean) =>
                unloadThread({
                  providerThread: pending.providerThread,
                  archive: archiveThread,
                }).pipe(Effect.timeout(UNLOAD_THREAD_TIMEOUT_MS));
              yield* unload(archive).pipe(
                // A failed or timed-out archive may have left the thread loaded.
                Effect.catch((cause) =>
                  archive
                    ? Effect.logWarning("orchestration-v2.driver-session.idle-archive-failed", {
                        providerSessionId: input.providerSessionId,
                        threadId: input.threadId,
                        providerThreadId: pending.providerThread.id,
                        cause,
                      }).pipe(Effect.andThen(unload(false)))
                    : Effect.fail(cause),
                ),
                Effect.tap(() =>
                  Ref.update(sessions, (current) => {
                    const latest = current.get(key);
                    if (latest?.runtime !== entry.runtime || !unloadsLoadedThread) return current;
                    const linkedEnvironmentsByThread = new Map(latest.linkedEnvironmentsByThread);
                    linkedEnvironmentsByThread.delete(input.threadId);
                    return new Map(current).set(key, { ...latest, linkedEnvironmentsByThread });
                  }),
                ),
                Effect.catchCause((cause) =>
                  Effect.logWarning("orchestration-v2.driver-session.idle-unload-failed", {
                    providerSessionId: input.providerSessionId,
                    threadId: input.threadId,
                    providerThreadId: pending.providerThread.id,
                    cause,
                  }),
                ),
              );
              return "unloaded" as const;
            }),
          );
          // Wait outside the lock so the next attach is not blocked.
          if (typeof outcome === "object" && input.archiveOnly !== true) {
            yield* Effect.sleep(Duration.millis(outcome.retryAfterMs));
            return yield* unloadIdleThread(input);
          }
        },
      );

      /** A shared runtime reloads only this idle thread so the others keep their processes. */
      const unloadForLinkedEnvironments = Effect.fn(
        "ProviderSessionManager.unloadForLinkedEnvironments",
      )(function* (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly providerThread: OrchestrationV2ProviderThread;
      }) {
        const key = sessionKey(input.providerSessionId);
        const entry = (yield* Ref.get(sessions)).get(key);
        const loadedWith = entry?.linkedEnvironmentsByThread.get(input.threadId);
        const unloadThread = entry?.runtime.unloadThread;
        if (
          entry === undefined ||
          !entry.supportsMultipleProviderThreads ||
          unloadThread === undefined ||
          loadedWith === undefined ||
          input.providerThread.nativeThreadRef === null
        ) {
          return;
        }
        const linkedEnvironments = yield* readLinkedEnvironments;
        if (typeof linkedEnvironments !== "boolean" || linkedEnvironments === loadedWith) return;
        yield* threadAttachment.withLock(
          threadAttachmentKey(input),
          Effect.gen(function* () {
            if (hasBusyTurn(entry, input.providerThread.id)) return;
            // Unloading ends the thread's background work; a failed probe keeps it loaded too.
            const hasPendingWork =
              entry.runtime.hasPendingBackgroundWorkForThread === undefined
                ? false
                : yield* entry.runtime
                    .hasPendingBackgroundWorkForThread(input.providerThread, {
                      includeSubagents: true,
                    })
                    .pipe(Effect.catchCause(() => Effect.succeed(true)));
            if (hasPendingWork) return;
            // Forget the load first so a timed-out unload still resumes natively next turn.
            const unloading = yield* Ref.modify(sessions, (current) => {
              const latest = current.get(key);
              if (
                latest?.runtime !== entry.runtime ||
                latest.linkedEnvironmentsByThread.get(input.threadId) !== loadedWith ||
                hasBusyTurn(latest, input.providerThread.id)
              ) {
                return [false, current] as const;
              }
              const loadedProviderThreadKeyByThread = new Map(
                latest.loadedProviderThreadKeyByThread,
              );
              loadedProviderThreadKeyByThread.delete(input.threadId);
              return [
                true,
                new Map(current).set(key, { ...latest, loadedProviderThreadKeyByThread }),
              ] as const;
            });
            if (!unloading) return;
            yield* unloadThread({ providerThread: input.providerThread }).pipe(
              Effect.timeout(UNLOAD_THREAD_TIMEOUT_MS),
              Effect.tap(() =>
                Ref.update(sessions, (current) => {
                  const latest = current.get(key);
                  if (latest?.runtime !== entry.runtime) return current;
                  const linkedEnvironmentsByThread = new Map(latest.linkedEnvironmentsByThread);
                  linkedEnvironmentsByThread.delete(input.threadId);
                  return new Map(current).set(key, { ...latest, linkedEnvironmentsByThread });
                }),
              ),
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.driver-session.links-unload-failed", {
                  providerSessionId: input.providerSessionId,
                  threadId: input.threadId,
                  cause,
                }),
              ),
            );
          }),
        );
      });

      /** An exclusive runtime configures MCP at open, so it reopens once nothing would be lost. */
      const releaseForLinkedEnvironments = Effect.fn(
        "ProviderSessionManager.releaseForLinkedEnvironments",
      )(function* (entry: LiveSessionEntry) {
        if (
          entry.supportsMultipleProviderThreads ||
          entry.runtime.canResumeAfterRestart === false ||
          entry.openedWithLinkedEnvironments === undefined ||
          entry.busyTurns.size > 0
        ) {
          return;
        }
        const linkedEnvironments = yield* readLinkedEnvironments;
        if (
          typeof linkedEnvironments !== "boolean" ||
          linkedEnvironments === entry.openedWithLinkedEnvironments
        ) {
          return;
        }
        const providerSessionId = entry.runtime.providerSessionId;
        // Any activity during these reads bumps the generation and keeps the runtime.
        const generation = entry.idleGeneration;
        const hasPendingWork =
          entry.runtime.hasPendingBackgroundWork === undefined
            ? false
            : yield* entry.runtime.hasPendingBackgroundWork.pipe(
                Effect.catchCause(() => Effect.succeed(true)),
              );
        if (hasPendingWork) return;
        yield* releaseEntry({
          providerSessionId,
          reason: "idle_timeout",
          detail: "Linked environments changed; reopening the provider session.",
          onlyIfIdleGeneration: generation,
          // Checked under the request permit so a runless request mid-persist is not cancelled.
          keepIf: unfinishedLiveRecords(entry).pipe(
            Effect.map((records) => records.openRequest || records.backgroundTasks),
          ),
        }).pipe(logReleaseFailure(providerSessionId));
      });

      const observeActivity = <A>(
        providerSessionId: ProviderSessionId,
        activity: Effect.Effect<A, ProviderSessionActivityError>,
      ) =>
        activity.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.driver-session.activity-failed", {
              providerSessionId,
              cause,
            }),
          ),
        );

      let nextLoadId = 0;
      // A load keeps the session busy like a turn: a resume replays the whole transcript, which can
      // outlast the idle timeout on a loaded host, and the turn start waiting on it needs this session.
      const loadNatively = <A, E>(
        runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
        load: Effect.Effect<A, E>,
      ) =>
        Effect.suspend(() => {
          const providerSessionId = runtime.providerSessionId;
          const loadKey = `${BUSY_LOAD_PREFIX}${nextLoadId++}`;
          return Effect.acquireUseRelease(
            observeActivity(providerSessionId, markBusy(providerSessionId, loadKey, runtime)),
            () =>
              readLinkedEnvironments.pipe(
                Effect.flatMap((linkedEnvironments) =>
                  load.pipe(Effect.map((loaded) => ({ loaded, linkedEnvironments }))),
                ),
              ),
            (marked) =>
              marked === true
                ? observeActivity(
                    providerSessionId,
                    withActivityError(providerSessionId, clearBusy(providerSessionId, loadKey)),
                  )
                : Effect.void,
          );
        });

      const makeEventSubscription = Effect.fn("ProviderSessionManager.makeEventSubscription")(
        function* (
          subscribers: Ref.Ref<
            ReadonlyMap<number, Queue.Queue<ProviderSessionEventSignal, Cause.Done>>
          >,
        ): Effect.fn.Return<ProviderAdapter.ProviderAdapterV2EventSubscription> {
          const queue = yield* Queue.unbounded<ProviderSessionEventSignal, Cause.Done>();
          const subscriberId = yield* Ref.getAndUpdate(nextSubscriberId, (value) => value + 1);
          yield* Ref.update(subscribers, (current) => {
            const updated = new Map(current);
            updated.set(subscriberId, queue);
            return updated;
          });
          // Barriers a batching reader took ahead of what it stored, plus, once its stream stops,
          // the ones it left unread: only its release knows whether the events before them stored.
          const heldBarriers = new Set<Deferred.Deferred<boolean>>();
          let unreleasedReadAhead = false;
          // Unread signals are dropped also after the manager ended the queue, and the queue ends so
          // that a barrier offered late is refused rather than left with no reader.
          const stop = (
            settleUnread: (
              signals: ReadonlyArray<ProviderSessionEventSignal>,
            ) => Effect.Effect<void>,
          ) =>
            Ref.update(subscribers, (current) => {
              if (!current.has(subscriberId)) return current;
              const updated = new Map(current);
              updated.delete(subscriberId);
              return updated;
            }).pipe(
              Effect.andThen(Queue.clear(queue)),
              Effect.flatMap(settleUnread),
              Effect.andThen(Queue.end(queue)),
              // Detached so the consumer's run failure is not ordered behind release cleanup.
              Effect.andThen(
                Effect.suspend(() => {
                  const cleanup = subscriberReleaseCleanup.get(queue);
                  subscriberReleaseCleanup.delete(queue);
                  return cleanup === undefined ? Effect.void : Effect.forkDetach(cleanup);
                }),
              ),
            );
          const holdUnread = stop((signals) =>
            Effect.sync(() => {
              for (const signal of signals) {
                if (signal.type === "barrier") heldBarriers.add(signal.passed);
              }
            }),
          );
          // Without the reader's release nothing proves it stored what it read ahead.
          const close = stop((signals) =>
            Effect.suspend(() => {
              const held = [...heldBarriers];
              heldBarriers.clear();
              return Effect.forEach(held, (passed) => Deferred.succeed(passed, false), {
                discard: true,
              }).pipe(Effect.andThen(passUnreadBarriers(signals, unreleasedReadAhead)));
            }),
          );
          // One signal per pull: a barrier is taken only once the reader asks for what follows it.
          // A taken barrier is passed or held before an interrupt can land, so it cannot be lost.
          const takeSignal = (
            onTaken: (signal: ProviderSessionEventSignal) => Effect.Effect<unknown>,
          ) =>
            Effect.uninterruptibleMask((restore) =>
              restore(Queue.take(queue)).pipe(Effect.tap(onTaken)),
            );
          const nextEvent: Effect.Effect<
            ProviderAdapter.ProviderAdapterV2Event,
            ProviderAdapter.ProviderAdapterV2Error | Cause.Done
          > = takeSignal((signal) =>
            signal.type === "barrier" ? Deferred.succeed(signal.passed, true) : Effect.void,
          ).pipe(
            Effect.flatMap((signal) => {
              switch (signal.type) {
                case "event":
                  return Effect.succeed(signal.event);
                case "barrier":
                  return Effect.suspend(() => nextEvent);
                case "failure":
                  return Effect.failCause(signal.cause);
              }
            }),
          );
          type EventOrBarrier = Effect.Effect<
            ProviderAdapter.ProviderAdapterV2Event | ProviderAdapter.ProviderAdapterV2EventBarrier,
            ProviderAdapter.ProviderAdapterV2Error | Cause.Done
          >;
          const nextEventOrBarrier: EventOrBarrier = takeSignal((signal) =>
            Effect.sync(() => {
              unreleasedReadAhead = true;
              if (signal.type === "barrier") heldBarriers.add(signal.passed);
            }),
          ).pipe(
            Effect.flatMap((signal): EventOrBarrier => {
              switch (signal.type) {
                case "event":
                  return Effect.succeed(signal.event);
                case "barrier":
                  return Effect.succeed({
                    type: "event_barrier",
                    pass: (stored: boolean) =>
                      Effect.suspend(() => {
                        heldBarriers.delete(signal.passed);
                        return Deferred.succeed(signal.passed, stored);
                      }).pipe(Effect.asVoid),
                  } satisfies ProviderAdapter.ProviderAdapterV2EventBarrier);
                case "failure":
                  return Effect.failCause(signal.cause);
              }
            }),
          );
          const release = (stored: boolean) =>
            Effect.suspend(() => {
              const left = [...heldBarriers];
              heldBarriers.clear();
              unreleasedReadAhead = false;
              return Effect.forEach(left, (passed) => Deferred.succeed(passed, stored), {
                discard: true,
              });
            });
          return {
            events: Stream.fromEffectRepeat(nextEvent).pipe(Stream.ensuring(close)),
            close,
            withBarriers: {
              events: Stream.fromEffectRepeat(nextEventOrBarrier).pipe(Stream.ensuring(holdUnread)),
              release,
            },
          } satisfies ProviderAdapter.ProviderAdapterV2EventSubscription;
        },
      );

      const decorateRuntime = (
        runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
        eventSubscribers: Ref.Ref<
          ReadonlyMap<number, Queue.Queue<ProviderSessionEventSignal, Cause.Done>>
        >,
      ): ProviderAdapter.ProviderAdapterV2SessionRuntime => {
        const providerSessionId = runtime.providerSessionId;
        const subscribeEvents = makeEventSubscription(eventSubscribers);
        const turnMetrics = (operation: string, model?: string) =>
          withMetrics({
            counter: providerTurnsTotal,
            ...(operation === "send" ? { timer: providerTurnDuration } : {}),
            attributes: {
              provider: runtime.driver,
              operation,
              modelFamily: normalizeModelMetricLabel(model),
            },
          });
        // A start, continuation, compaction or takeover keeps the session busy until its turn.terminal.
        const busyTurn = <E, EBefore = never>(
          input: Pick<
            ProviderAdapter.ProviderAdapterV2TurnInput,
            "threadId" | "providerThread" | "runOrdinal" | "runId"
          >,
          run: () => Effect.Effect<void, E>,
          beforeHold?: Effect.Effect<void, EBefore>,
        ) =>
          observeActivity(
            providerSessionId,
            ensureThreadAttached({
              providerSessionId,
              threadId: input.threadId,
              providerInstanceId: runtime.instanceId,
            }),
          ).pipe(
            Effect.andThen(beforeHold ?? Effect.void),
            // Failed or stopped starts may omit turn.terminal; clear their turns so sessions can idle.
            Effect.andThen(
              holdThreadLoaded({
                providerSessionId,
                threadId: input.threadId,
                providerThread: input.providerThread,
              }),
            ),
            Effect.andThen(
              Effect.acquireUseRelease(
                markBusy(
                  providerSessionId,
                  busyTurnKey(input.providerThread.id, input.runOrdinal),
                  runtime,
                ).pipe(
                  Effect.mapError((cause) =>
                    ProviderAdapter.executionProfileRefusal(runtime.driver, input, cause),
                  ),
                  // A release between attach and markBusy leaves nothing to mark: fail the
                  // start instead of running it on a runtime being torn down.
                  Effect.flatMap((marked) =>
                    marked
                      ? Effect.void
                      : Effect.fail(
                          new ProviderAdapter.ProviderAdapterTurnStartError({
                            driver: runtime.driver,
                            threadId: input.threadId,
                            providerThreadId: input.providerThread.id,
                            runId: input.runId,
                            beforePrompt: true,
                            cause: changingCredentials.has(runtime.instanceId)
                              ? "Provider sign-in is changing. Try again after it finishes."
                              : "The provider session was released while the turn started.",
                          }),
                        ),
                  ),
                ),
                run,
                (_, exit) =>
                  Exit.isFailure(exit)
                    ? observeActivity(
                        providerSessionId,
                        markIdle(providerSessionId, input.providerThread.id, input.runOrdinal),
                      ).pipe(
                        // A failed start can leave its native thread gone (Claude rejecting a
                        // resume), so the next start must ask the adapter to resume it again.
                        Effect.andThen(
                          forgetProviderThreadLoaded({
                            providerSessionId,
                            threadId: input.threadId,
                            runtime,
                          }),
                        ),
                      )
                    : Effect.void,
              ),
            ),
          );
        const { adoptTurn } = runtime;
        return {
          ...runtime,
          // Pi replaces its session snapshot as metadata changes.
          get providerSession() {
            return runtime.providerSession;
          },
          subscribeEvents,
          events: Stream.unwrap(
            subscribeEvents.pipe(Effect.map((subscription) => subscription.events)),
          ),
          ensureThread: (input) =>
            observeActivity(
              providerSessionId,
              ensureThreadAttached({
                providerSessionId,
                threadId: input.threadId,
                providerInstanceId: runtime.instanceId,
              }),
            ).pipe(
              Effect.andThen(loadNatively(runtime, runtime.ensureThread(input))),
              Effect.tap(({ loaded: providerThread, linkedEnvironments }) =>
                markProviderThreadLoaded({
                  providerSessionId,
                  threadId: input.threadId,
                  providerThreadKey: providerThreadLoadKey({
                    runtime,
                    providerThread,
                    modelSelection: input.modelSelection,
                    runtimePolicy: input.runtimePolicy,
                  }),
                  linkedEnvironments,
                }),
              ),
              Effect.map(({ loaded }) => loaded),
            ),
          resumeThread: (input) => {
            const threadId = input.threadId ?? input.providerThread.appThreadId;
            if (threadId === null || threadId === undefined) {
              return runtime.resumeThread(input);
            }
            const providerThreadKey = providerThreadLoadKey({
              runtime,
              providerThread: input.providerThread,
              ...(input.modelSelection === undefined
                ? {}
                : { modelSelection: input.modelSelection }),
              ...(input.runtimePolicy === undefined ? {} : { runtimePolicy: input.runtimePolicy }),
            });
            return observeActivity(
              providerSessionId,
              ensureThreadAttached({
                providerSessionId,
                threadId,
                providerInstanceId: runtime.instanceId,
              }),
            ).pipe(
              Effect.andThen(
                holdThreadLoaded({
                  providerSessionId,
                  threadId,
                  providerThread: input.providerThread,
                }),
              ),
              Effect.andThen(
                unloadForLinkedEnvironments({
                  providerSessionId,
                  threadId,
                  providerThread: input.providerThread,
                }),
              ),
              Effect.andThen(
                isProviderThreadLoaded({ providerSessionId, threadId, providerThreadKey }),
              ),
              Effect.flatMap((loaded) =>
                loaded
                  ? (
                      runtime.loadedThreadNeedsResume?.(input.providerThread) ??
                      Effect.succeed(false)
                    ).pipe(
                      Effect.flatMap((needsResume) =>
                        needsResume
                          ? loadNatively(runtime, runtime.resumeThread(input))
                          : Effect.succeed({
                              loaded: input.providerThread,
                              linkedEnvironments: undefined,
                            }),
                      ),
                    )
                  : loadNatively(runtime, runtime.resumeThread(input)),
              ),
              Effect.tap(({ loaded: providerThread, linkedEnvironments }) =>
                markProviderThreadLoaded({
                  providerSessionId,
                  threadId,
                  providerThreadKey: providerThreadLoadKey({
                    runtime,
                    providerThread,
                    ...(input.modelSelection === undefined
                      ? {}
                      : { modelSelection: input.modelSelection }),
                    ...(input.runtimePolicy === undefined
                      ? {}
                      : { runtimePolicy: input.runtimePolicy }),
                  }),
                  linkedEnvironments,
                }),
              ),
              Effect.map(({ loaded }) => loaded),
            );
          },
          forkThread: (input) =>
            observeActivity(
              providerSessionId,
              ensureThreadAttached({
                providerSessionId,
                threadId: input.targetThreadId,
                providerInstanceId: runtime.instanceId,
              }),
            ).pipe(
              Effect.andThen(loadNatively(runtime, runtime.forkThread(input))),
              Effect.tap(({ loaded: providerThread, linkedEnvironments }) =>
                markProviderThreadLoaded({
                  providerSessionId,
                  threadId: input.targetThreadId,
                  providerThreadKey: providerThreadLoadKey({
                    runtime,
                    providerThread,
                    ...(input.modelSelection === undefined
                      ? {}
                      : { modelSelection: input.modelSelection }),
                    ...(input.runtimePolicy === undefined
                      ? {}
                      : { runtimePolicy: input.runtimePolicy }),
                  }),
                  linkedEnvironments,
                }),
              ),
              Effect.map(({ loaded }) => loaded),
            ),
          startTurn: (input) =>
            busyTurn(
              input,
              () =>
                agentFeedbackMode.pipe(
                  Effect.flatMap((agentFeedback) =>
                    ProviderAdapter.dispatchProviderTurn(
                      runtime,
                      { ...input, agentFeedback },
                      "start",
                    ),
                  ),
                  turnMetrics("send", input.modelSelection.model),
                ),
              requireReviewSession(runtime.driver, input),
            ),
          ...(runtime.resumeTurn === undefined
            ? {}
            : {
                resumeTurn: (input: ProviderAdapter.ProviderAdapterV2ResumeTurnInput) =>
                  busyTurn(input, () =>
                    ProviderAdapter.dispatchProviderResume(runtime, input).pipe(
                      turnMetrics("resume", input.modelSelection.model),
                    ),
                  ),
              }),
          ...(runtime.compactThread === undefined
            ? {}
            : {
                compactThread: (input: ProviderAdapter.ProviderAdapterV2TurnInput) =>
                  busyTurn(input, () =>
                    ProviderAdapter.dispatchProviderTurn(runtime, input, "compact").pipe(
                      turnMetrics("compact", input.modelSelection.model),
                    ),
                  ),
              }),
          ...(adoptTurn === undefined
            ? {}
            : {
                adoptTurn: (input) =>
                  busyTurn(
                    input.turnInput,
                    () =>
                      adoptTurn(input).pipe(
                        turnMetrics("adopt", input.turnInput.modelSelection.model),
                      ),
                    requireReviewSession(runtime.driver, input.turnInput),
                  ),
              }),
          steerTurn: (input) =>
            observeActivity(providerSessionId, touchActivity(providerSessionId)).pipe(
              Effect.andThen(runtime.steerTurn(input).pipe(turnMetrics("steer"))),
            ),
          // A provider starved of memory can stop answering, so no caller may wait on it unbounded.
          interruptTurn: (input) =>
            observeActivity(providerSessionId, touchActivity(providerSessionId)).pipe(
              Effect.andThen(
                runtime.interruptTurn(input).pipe(
                  Effect.timeoutOrElse({
                    duration: PROVIDER_INTERRUPT_TIMEOUT_MS,
                    orElse: () =>
                      Effect.fail(
                        new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
                          driver: runtime.driver,
                          providerThreadId: input.providerThread.id,
                          providerTurnId: input.providerTurnId,
                          timeoutMs: PROVIDER_INTERRUPT_TIMEOUT_MS,
                        }),
                      ),
                  }),
                  turnMetrics("interrupt"),
                ),
              ),
            ),
          respondToRuntimeRequest: (input) =>
            observeActivity(providerSessionId, touchActivity(providerSessionId)).pipe(
              Effect.andThen(
                runtime
                  .respondToRuntimeRequest(input)
                  .pipe(turnMetrics("runtime-request-response")),
              ),
            ),
        };
      };

      const persistProviderSessionUpdate = Effect.fn(
        "ProviderSessionManager.persistProviderSessionUpdate",
      )(
        function* (
          entry: LiveSessionEntry,
          event: Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { readonly type: "provider_session.updated" }
          >,
        ) {
          const current = (yield* Ref.get(sessions)).get(
            sessionKey(entry.runtime.providerSessionId),
          );
          if (current?.runtime !== entry.runtime) {
            return;
          }
          yield* writeProviderSessionEvents({
            runtime: entry.runtime,
            threadIds: current.attachedThreadIds,
            type: "provider-session.updated",
            payload: event.providerSession,
          });
        },
        (effect, entry, _event) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.driver-session.status-persist-failed", {
                providerSessionId: entry.runtime.providerSessionId,
                cause,
              }),
            ),
          ),
      );

      const makeRetryStallWatch = (entry: LiveSessionEntry) => {
        const runningRetries = new Map<ProviderTurnId, ProviderRetryItem>();
        const stalledRetries = new Map<ProviderTurnId, ProviderRetryItem>();
        const stallTimers = new Map<ProviderTurnId, Fiber.Fiber<void>>();
        // Claude and Pi keep the retry row running while a recovered reply streams, so any
        // event on the retry's thread counts as the provider being alive.
        const activeSinceCheck = new Set<ProviderTurnId>();
        const noteThreadActivity = (event: ProviderAdapter.ProviderAdapterV2Event) => {
          if (runningRetries.size === 0) return;
          const threadId =
            event.type === "turn_item.updated"
              ? event.turnItem.threadId
              : event.type === "message.updated"
                ? event.message.threadId
                : event.type === "node.updated"
                  ? event.node.threadId
                  : event.type === "plan.updated"
                    ? event.plan.threadId
                    : undefined;
          if (threadId === undefined) return;
          for (const item of runningRetries.values()) {
            if (item.threadId === threadId) activeSinceCheck.add(item.providerTurnId);
          }
        };
        // Stops the stalled turn; its interrupted terminal is then reported as the retry's failure.
        const stopStalledRetry = Effect.fn("ProviderSessionManager.stopStalledRetry")(
          function* (item: ProviderRetryItem) {
            if (runningRetries.get(item.providerTurnId) !== item) return;
            // The terminal this stop causes must not interrupt the stop itself.
            stallTimers.delete(item.providerTurnId);
            const current = (yield* Ref.get(sessions)).get(
              sessionKey(entry.runtime.providerSessionId),
            );
            if (current?.runtime !== entry.runtime) return;
            const { providerThread } = yield* projectionStore.getProviderControlContext(
              item.threadId,
              { providerThreadId: item.providerThreadId, providerTurnId: item.providerTurnId },
            );
            if (providerThread === undefined || runningRetries.get(item.providerTurnId) !== item)
              return;
            stalledRetries.set(item.providerTurnId, item);
            yield* entry.exposedRuntime
              .interruptTurn({ providerThread, providerTurnId: item.providerTurnId })
              .pipe(
                // A slow stop can still end the turn later, so that terminal keeps the retry failure.
                Effect.catchTags({
                  ProviderAdapterInterruptTimeoutError: (cause) =>
                    Effect.logWarning("orchestration-v2.provider-retry-stall-stop-timed-out", {
                      providerSessionId: entry.runtime.providerSessionId,
                      cause,
                    }),
                }),
              );
          },
          (effect, item) =>
            effect.pipe(
              Effect.catchCause((cause) =>
                Effect.sync(() => stalledRetries.delete(item.providerTurnId)).pipe(
                  Effect.andThen(
                    Effect.logWarning("orchestration-v2.provider-retry-stall-stop-failed", {
                      providerSessionId: entry.runtime.providerSessionId,
                      cause,
                    }),
                  ),
                ),
              ),
            ),
        );
        const stopStallTimer = (providerTurnId: ProviderTurnId) => {
          const fiber = stallTimers.get(providerTurnId);
          stallTimers.delete(providerTurnId);
          activeSinceCheck.delete(providerTurnId);
          return fiber === undefined ? Effect.void : Fiber.interrupt(fiber);
        };
        const trackProviderRetry = (
          event: ProviderAdapter.ProviderAdapterV2Event,
        ): {
          readonly event: ProviderAdapter.ProviderAdapterV2Event;
          readonly armed?: ProviderRetryItem;
          readonly settled?: ProviderTurnId;
        } => {
          noteThreadActivity(event);
          if (event.type === "turn_item.updated") {
            const item = event.turnItem;
            if (
              item.type !== "error" ||
              item.retry === undefined ||
              item.providerTurnId === null ||
              item.providerThreadId === null
            )
              return { event };
            const retryItem = {
              ...item,
              providerTurnId: item.providerTurnId,
              providerThreadId: item.providerThreadId,
              retry: item.retry,
            };
            if (item.status === "running") {
              runningRetries.set(retryItem.providerTurnId, retryItem);
              return { event, armed: retryItem };
            }
            // A stall marker is set only once the stop is sent, so only the terminal clears it.
            runningRetries.delete(retryItem.providerTurnId);
            return { event, settled: retryItem.providerTurnId };
          }
          if (event.type === "provider_turn.updated") {
            if (event.providerTurn.status === "running") return { event };
            runningRetries.delete(event.providerTurn.id);
            const settled = event.providerTurn.id;
            return stalledRetries.has(settled) &&
              (event.providerTurn.status === "interrupted" ||
                event.providerTurn.status === "cancelled")
              ? {
                  event: { ...event, providerTurn: { ...event.providerTurn, status: "failed" } },
                  settled,
                }
              : { event, settled };
          }
          if (event.type !== "turn.terminal") return { event };
          runningRetries.delete(event.providerTurnId);
          const stalled = stalledRetries.get(event.providerTurnId);
          stalledRetries.delete(event.providerTurnId);
          const settled = event.providerTurnId;
          if (
            stalled === undefined ||
            (event.status !== "interrupted" && event.status !== "cancelled")
          )
            return { event, settled };
          return {
            settled,
            event: {
              type: "turn.terminal",
              driver: event.driver,
              providerThreadId: event.providerThreadId,
              providerTurnId: event.providerTurnId,
              runOrdinal: event.runOrdinal,
              failureItemOrdinal: stalled.ordinal,
              failureItemId: stalled.id,
              status: "failed",
              failure: { ...stalled.failure, retryable: false },
              retry: stalled.retry,
              ...(stalled.startedAt === null ? {} : { retryStartedAt: stalled.startedAt }),
              threadDisposition: event.threadDisposition,
              ...(event.retainedRuntimeRequestIds === undefined
                ? {}
                : { retainedRuntimeRequestIds: event.retainedRuntimeRequestIds }),
            },
          };
        };
        return {
          track: trackProviderRetry,
          // Runs for every provider event; spans would be per-event noise. Timers are children
          // of the pump fiber, so a released session takes them down.
          update: Effect.fnUntraced(function* (tracked: ReturnType<typeof trackProviderRetry>) {
            const item = tracked.armed;
            if (item === undefined) {
              if (tracked.settled !== undefined) yield* stopStallTimer(tracked.settled);
              return;
            }
            yield* stopStallTimer(item.providerTurnId);
            const window = Duration.sum(
              PROVIDER_RETRY_STALL_TIMEOUT,
              Duration.millis(item.retry.retryDelayMs ?? 0),
            );
            const timer = yield* Effect.gen(function* () {
              // Only a thread that stayed silent for a whole window has stalled.
              do {
                activeSinceCheck.delete(item.providerTurnId);
                yield* Effect.sleep(window);
              } while (activeSinceCheck.has(item.providerTurnId));
              yield* stopStalledRetry(item);
            }).pipe(Effect.forkChild({ startImmediately: true }));
            stallTimers.set(item.providerTurnId, timer);
          }),
        };
      };

      const startEventPump = Effect.fnUntraced(function* (
        entry: LiveSessionEntry,
        sessionClosed: Deferred.Deferred<void>,
      ) {
        let stoppedByProvider = false;
        let lastSessionStatus = entry.runtime.providerSession.status;
        const retryStalls = makeRetryStallWatch(entry);
        // A session host's process is outside the server's process group, so the signal does not
        // stop it, and a planned update keeps it: its events up to the detach must be persisted.
        const hostedOutsideProcessGroup =
          Option.isSome(sessionHostOption) &&
          (yield* sessionHostOption.value.hostsProviderSession(entry.runtime.providerSessionId));
        const handlePumpedEvent = (
          nativeEvent: ProviderAdapter.ProviderAdapterV2Event,
        ): Effect.Effect<void, ProviderAdapter.ProviderAdapterV2Error> => {
          if (!shutdownSignal.received) return persistPumpedEvent(nativeEvent);
          if (!hostedOutsideProcessGroup) return Effect.void;
          return Effect.flatMap(isPlannedUpdateShutdown, (planned) =>
            planned ? persistPumpedEvent(nativeEvent) : Effect.void,
          );
        };
        const persistPumpedEvent = (
          nativeEvent: ProviderAdapter.ProviderAdapterV2Event,
        ): Effect.Effect<void, ProviderAdapter.ProviderAdapterV2Error> => {
          // Live output bypasses persistence and subscribers so floods cannot delay domain events.
          if (nativeEvent.type === "command_output.delta") {
            return commandOutput.append(nativeEvent);
          }
          // A query process can exit under a live session, after the run's last event.
          if (nativeEvent.type === "background_work.lost") {
            return writeReleasedWorkNote({
              threadId: nativeEvent.threadId,
              providerSessionId: entry.runtime.providerSessionId,
              providerThreadId: nativeEvent.providerThreadId,
              lostTasks: nativeEvent.tasks,
              lostItems: [],
              cause: "process-ended",
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterEventStreamError({
                    driver: entry.runtime.driver,
                    providerSessionId: entry.runtime.providerSessionId,
                    raisedByT3: true,
                    cause,
                  }),
              ),
            );
          }
          if (nativeEvent.type === "prompt_suggestion.updated") {
            return SubscriptionRef.update(promptSuggestionStore, (current) => {
              const next = new Map(current);
              next.delete(nativeEvent.threadId);
              next.set(nativeEvent.threadId, {
                runId: nativeEvent.runId,
                text: nativeEvent.text,
              });
              for (const threadId of next.keys()) {
                if (next.size <= MAX_PROMPT_SUGGESTIONS) break;
                next.delete(threadId);
              }
              return next;
            });
          }
          const tracked = retryStalls.track(nativeEvent);
          const event = tracked.event;
          const armRetryStall = retryStalls.update(tracked);
          const releaseLiveOutput =
            event.type === "turn_item.updated" &&
            event.turnItem.type === "command_execution" &&
            !isOrchestrationV2WorkActive(event.turnItem.status)
              ? commandOutput.finish({
                  threadId: event.turnItem.threadId,
                  itemId: event.turnItem.id,
                })
              : Effect.void;
          // Metadata can change while idle without extending the runtime's lifetime.
          const metadataOnly =
            event.type === "provider_session.updated" &&
            event.providerSession.status === lastSessionStatus;
          if (event.type === "provider_session.updated") {
            lastSessionStatus = event.providerSession.status;
            if (lastSessionStatus === "stopped") stoppedByProvider = true;
          }
          return observeActivity(
            entry.runtime.providerSessionId,
            event.type === "turn.terminal"
              ? markIdle(entry.runtime.providerSessionId, event.providerThreadId, event.runOrdinal)
              : metadataOnly
                ? Effect.void
                : touchActivity(entry.runtime.providerSessionId, { providerActivity: true }),
          ).pipe(
            Effect.andThen(armRetryStall),
            Effect.andThen(
              event.type === "provider_session.updated"
                ? persistProviderSessionUpdate(entry, event)
                : Effect.void,
            ),
            Effect.andThen(
              Effect.gen(function* () {
                if (
                  event.type === "provider_thread.updated" &&
                  event.providerThread.status === "error"
                ) {
                  const threadId = event.providerThread.appThreadId;
                  yield* Ref.update(sessions, (sessions) => {
                    const key = sessionKey(entry.runtime.providerSessionId);
                    const latest = sessions.get(key);
                    if (latest?.runtime !== entry.runtime || threadId === null) return sessions;
                    const loadedProviderThreadKeyByThread = new Map(
                      latest.loadedProviderThreadKeyByThread,
                    );
                    loadedProviderThreadKeyByThread.delete(threadId);
                    return new Map(sessions).set(key, {
                      ...latest,
                      loadedProviderThreadKeyByThread,
                    });
                  });
                }
                // Requests and recovered background commands can arrive before a run subscribes.
                const threadId = sessionScopedArtifactThreadId(event);
                if (threadId !== undefined) {
                  yield* Effect.gen(function* () {
                    const current = (yield* Ref.get(sessions)).get(
                      sessionKey(entry.runtime.providerSessionId),
                    );
                    if (
                      current?.runtime !== entry.runtime ||
                      ((event.type === "provider_thread.updated" ||
                        (event.type === "turn_item.updated" &&
                          event.turnItem.type === "command_execution")) &&
                        !current.attachedThreadIds.has(threadId))
                    )
                      return;
                    yield* providerEventIngestor
                      .ingestNormalized({
                        providerSessionId: entry.runtime.providerSessionId,
                        providerInstanceId: entry.runtime.instanceId,
                        threadId,
                        event,
                      })
                      .pipe(
                        Effect.mapError(
                          (cause) =>
                            new ProviderAdapter.ProviderAdapterEventStreamError({
                              driver: entry.runtime.driver,
                              providerSessionId: entry.runtime.providerSessionId,
                              raisedByT3: true,
                              cause,
                            }),
                        ),
                      );
                  }).pipe(entry.requestEventPermit.withPermits(1));
                  yield* releaseLiveOutput;
                  return;
                }
                yield* publishToSubscribers(entry.eventSubscribers, { type: "event", event });
                yield* releaseLiveOutput;
              }),
            ),
          );
        };
        return yield* entry.runtime.events.pipe(
          Stream.tap(() =>
            Effect.clockWith((clock) =>
              Ref.set(entry.lastProviderEventAtMs, clock.currentTimeMillisUnsafe()),
            ),
          ),
          // Several adapters never end their event stream, and a parked pump retains the whole session.
          Stream.interruptWhen(Deferred.await(sessionClosed)),
          Stream.runForEach((nativeEvent) =>
            Effect.suspend(() => handlePumpedEvent(nativeEvent)).pipe(
              Effect.ensuring(SubscriptionRef.update(entry.handledEvents, (count) => count + 1)),
            ),
          ),
          Effect.exit,
          Effect.flatMap((exit) =>
            Effect.gen(function* () {
              if (shutdownSignal.received) return;
              // The detach for an update ends the stream; the next server takes the process over,
              // so the shutdown owns this session and its run stays running.
              if (yield* isEntryDetachedForUpdate(entry)) return;
              const current = (yield* Ref.get(sessions)).get(
                sessionKey(entry.runtime.providerSessionId),
              );
              if (current?.runtime !== entry.runtime) {
                return;
              }
              if (stoppedByProvider && Exit.isSuccess(exit)) {
                yield* releaseEntry({
                  providerSessionId: entry.runtime.providerSessionId,
                  reason: "manual_shutdown",
                  gracefulSubscribers: true,
                }).pipe(logReleaseFailure(entry.runtime.providerSessionId));
                return;
              }
              // Subscribers read an interrupt as server shutdown, so keep it for that.
              const cause =
                Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
                  ? exit.cause
                  : Cause.fail(
                      new ProviderAdapter.ProviderAdapterEventStreamError({
                        driver: entry.runtime.driver,
                        providerSessionId: entry.runtime.providerSessionId,
                        raisedByT3: true,
                        cause: "Provider event stream ended unexpectedly.",
                      }),
                    );
              // lastError is the thread banner, so it gets the same bounded
              // message as a failed turn; the raw cause survives only in the log.
              yield* Effect.logWarning("orchestration-v2.provider-session-runtime-failed", {
                providerSessionId: entry.runtime.providerSessionId,
                cause,
              });
              yield* releaseEntry({
                providerSessionId: entry.runtime.providerSessionId,
                reason: "runtime_error",
                detail: makeProviderFailure({ cause }).message,
                eventStreamCause: cause,
              }).pipe(logReleaseFailure(entry.runtime.providerSessionId));
            }),
          ),
          Effect.forkIn(layerScope),
        );
      });

      // The pump has handled the first `emitted` events, and every subscriber has stored what it got.
      // A release stops readers early, so `whenReleased` answers once the session leaves the map.
      const awaitEntryEventsStored = Effect.fn("ProviderSessionManager.awaitEntryEventsStored")(
        function* (entry: LiveSessionEntry, emitted: number, whenReleased: boolean) {
          const released = Effect.gen(function* () {
            if (yield* Deferred.isDone(entry.closed)) return true;
            const live = (yield* Ref.get(sessions)).get(
              sessionKey(entry.runtime.providerSessionId),
            );
            return live?.closed !== entry.closed;
          });
          // A closed session's pump has stopped, so the count would never reach `emitted`.
          yield* SubscriptionRef.changes(entry.handledEvents).pipe(
            Stream.takeUntil((handled) => handled >= emitted),
            Stream.interruptWhen(Deferred.await(entry.closed)),
            Stream.runDrain,
          );
          if (yield* released) return whenReleased;
          const barriers = yield* Effect.forEach(
            (yield* Ref.get(entry.eventSubscribers)).values(),
            (queue) =>
              Effect.gen(function* () {
                const passed = yield* Deferred.make<boolean>();
                const queued = yield* Queue.offer(queue, { type: "barrier", passed });
                if (!queued) yield* Deferred.succeed(passed, true);
                return passed;
              }),
          );
          const stored = yield* Effect.forEach(barriers, Deferred.await).pipe(
            Effect.map((passed) => !passed.includes(false)),
            Effect.raceFirst(Deferred.await(entry.closed).pipe(Effect.as(whenReleased))),
          );
          return (yield* released) ? whenReleased : stored;
        },
      );

      const prepareDetachForUpdate: ProviderSessionManagerV2Shape["prepareDetachForUpdate"] =
        Effect.fn("ProviderSessionManager.prepareDetachForUpdate")(function* (providerSessionId) {
          const entry = (yield* Ref.get(sessions)).get(
            sessionKey(ProviderSessionId.make(providerSessionId)),
          );
          const drainForDetach = entry?.runtime.drainForDetach;
          if (entry === undefined || drainForDetach === undefined) return undefined;
          const drain = Effect.gen(function* () {
            const emitted = yield* drainForDetach;
            // A session closed mid-drain has no process left to keep.
            if (!(yield* awaitEntryEventsStored(entry, emitted, false))) {
              return yield* new ProviderSessionDetachDrainError({
                providerSessionId: entry.runtime.providerSessionId,
              });
            }
          });
          return { threadIds: [...entry.attachedThreadIds], drain };
        });

      const awaitEventsStored: ProviderSessionManagerV2Shape["awaitEventsStored"] = Effect.fn(
        "ProviderSessionManager.awaitEventsStored",
      )(function* (input) {
        const entry = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
        // A replacement under the same session id counts from zero, so the count is not its own.
        if (entry === undefined || entry.runtime.emitterId !== input.emitterId) return true;
        return yield* awaitEntryEventsStored(entry, input.emittedEvents, true);
      });

      // Shutdown must fit the launcher's 5 s deadline with up to 15 sessions.
      const sessionScopes = yield* Scope.make("parallel");
      const shutdown = Effect.gen(function* () {
        const activeSessions = [...(yield* Ref.get(sessions)).values()];
        // A close that ran late before shutdown shares the releases' deadline; one a shutdown release
        // gives up on has had its deadline already.
        const earlierLateCloses = [...lateScopeCloses];
        const releaseActiveSessions = Effect.forEach(
          activeSessions,
          (entry) =>
            releaseEntry({
              providerSessionId: entry.runtime.providerSessionId,
              reason: "server_shutdown",
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.driver-session.shutdown-release-failed", {
                  providerSessionId: entry.runtime.providerSessionId,
                  cause,
                }),
              ),
            ),
          { concurrency: "unbounded", discard: true },
        );
        const awaitEarlierLateCloses = Fiber.awaitAll(earlierLateCloses).pipe(
          Effect.timeoutOption(RELEASE_SCOPE_CLOSE_TIMEOUT_MS),
          Effect.flatMap((done) =>
            Option.isNone(done)
              ? Effect.logWarning("orchestration-v2.provider-session-late-scope-closes-timeout", {
                  count: earlierLateCloses.length,
                  timeoutMs: RELEASE_SCOPE_CLOSE_TIMEOUT_MS,
                })
              : Effect.void,
          ),
        );
        yield* Effect.all([releaseActiveSessions, awaitEarlierLateCloses], {
          concurrency: "unbounded",
          discard: true,
        }).pipe(Effect.withSpan("ProviderSessionManager.shutdown"));
      }).pipe(Effect.withSpan("ProviderSessionManager.shutdown"));
      yield* Effect.addFinalizer(() =>
        shutdown.pipe(
          Effect.ensuring(closeScopeWithin(sessionScopes, { reason: "server_shutdown" })),
        ),
      );

      return ProviderSessionManagerV2.of({
        shutdown,
        prepareDetachForUpdate,
        awaitEventsStored,
        reserveIdleCredentialBinding,
        open: (input) =>
          sessionOpen
            .withLock(
              input.providerSessionId,
              Effect.gen(function* () {
                const cwd = input.runtimePolicy.cwd;
                if (cwd !== null) {
                  const workspaceIsDirectory = yield* fileSystem.stat(cwd).pipe(
                    Effect.map((stat) => stat.type === "Directory"),
                    Effect.catch((error) => Effect.succeed(error.reason._tag !== "NotFound")),
                  );
                  if (!workspaceIsDirectory) {
                    return yield* new ProviderWorkspaceMissingError({
                      threadId: input.threadId,
                      cwd,
                    });
                  }
                  // A provider must never start in a folder that lost its checkout: it would run
                  // Git against the enclosing repository.
                  if (Option.isSome(workspaceGuard)) {
                    const thread = yield* projectionStore
                      .getThreadShell(input.threadId)
                      .pipe(Effect.orElseSucceed(() => null));
                    if (thread !== null && thread.worktreePath !== null) {
                      yield* workspaceGuard.value.verify(thread, "session").pipe(
                        Effect.mapError((cause) =>
                          WorkspaceGuard.isWorkspaceGitTimeout(cause)
                            ? new ProviderSessionOpenError({
                                instanceId: input.modelSelection.instanceId,
                                providerSessionId: input.providerSessionId,
                                cause,
                              })
                            : new ProviderWorkspaceMissingError({ threadId: input.threadId, cwd }),
                        ),
                      );
                    }
                  }
                }
                const key = sessionKey(input.providerSessionId);
                if (input.adoptRunningProcess !== true) {
                  const live = (yield* Ref.get(sessions)).get(key);
                  if (live !== undefined) yield* releaseForLinkedEnvironments(live);
                }
                let existing = (yield* Ref.get(sessions)).get(key);
                // Every thread the taken-over process serves is adopted into the one session.
                if (
                  input.adoptRunningProcess === true &&
                  existing !== undefined &&
                  existing.adoptedProcess !== true
                ) {
                  return yield* new ProviderSessionOpenError({
                    instanceId: input.modelSelection.instanceId,
                    providerSessionId: input.providerSessionId,
                    cause:
                      "This provider session is already live; there is no process left to take over.",
                  });
                }
                // A taken-over process only finishes the turns it was running; later turns get a process
                // started with this server's MCP credential and instructions.
                if (
                  input.adoptRunningProcess !== true &&
                  existing?.adoptedProcess === true &&
                  existing.busyTurns.size === 0
                ) {
                  yield* releaseEntry({
                    providerSessionId: input.providerSessionId,
                    reason: "idle_timeout",
                    detail: "The provider process taken over after the update finished its turn.",
                  }).pipe(logReleaseFailure(input.providerSessionId));
                  existing = undefined;
                }
                if (existing !== undefined) {
                  const attached = existing.attachedThreadIds.has(input.threadId);
                  if (
                    input.runtimePolicy.reviewAssignment !== undefined &&
                    [...existing.attachedThreadIds].some((threadId) => threadId !== input.threadId)
                  ) {
                    return yield* new ProviderSessionOpenError({
                      instanceId: input.modelSelection.instanceId,
                      providerSessionId: input.providerSessionId,
                      cause: new McpProviderSession.ReviewAssignmentRefusedError({
                        reason: "a restricted review cannot join a shared provider session",
                      }),
                    });
                  }
                  if (!attached && !existing.supportsMultipleProviderThreads) {
                    return yield* new ProviderSessionOpenError({
                      instanceId: input.modelSelection.instanceId,
                      providerSessionId: input.providerSessionId,
                      cause: `Provider ${existing.runtime.driver} does not support attaching multiple app threads to one session.`,
                    });
                  }
                  if (!attached) yield* agentScope.clear(input.threadId);
                  yield* ensureThreadAttached({
                    providerSessionId: input.providerSessionId,
                    threadId: input.threadId,
                    providerInstanceId: existing.runtime.instanceId,
                    ...(input.adoptRunningProcess === true
                      ? {
                          prepareCredential: prepareAdoptedMcpSession({
                            threadId: input.threadId,
                            providerSessionId: input.providerSessionId,
                            instanceId: existing.runtime.instanceId,
                          }),
                        }
                      : {}),
                  });
                  yield* touchActivity(input.providerSessionId);
                  return existing.exposedRuntime;
                }

                const adapter = yield* registry.get(input.modelSelection.instanceId).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProviderSessionOpenError({
                        instanceId: input.modelSelection.instanceId,
                        providerSessionId: input.providerSessionId,
                        cause,
                      }),
                  ),
                );
                // Only credential setup, the adapter handshake and the attach write may be interrupted, each
                // with its cleanup; elsewhere a session would be left unregistered or without its event pump.
                return yield* Effect.uninterruptibleMask((restore) =>
                  Effect.gen(function* () {
                    const openedWithLinkedEnvironments = yield* readLinkedEnvironments;
                    const prepared = yield* restore(
                      input.adoptRunningProcess === true
                        ? prepareAdoptedMcpSession({
                            threadId: input.threadId,
                            providerSessionId: input.providerSessionId,
                            instanceId: input.modelSelection.instanceId,
                          })
                        : prepareMcpSession(
                            input.threadId,
                            input.modelSelection.instanceId,
                            input.runtimePolicy.reviewAssignment,
                          ).pipe(
                            Effect.mapError(
                              (cause) =>
                                new ProviderSessionOpenError({
                                  instanceId: input.modelSelection.instanceId,
                                  providerSessionId: input.providerSessionId,
                                  cause,
                                }),
                            ),
                          ),
                    );
                    const mcpCredentialId = prepared.mcpCredentialId;
                    let reservationDropped = mcpCredentialId === undefined;
                    const dropReservation = Effect.sync(() => {
                      if (!reservationDropped && mcpCredentialId !== undefined) {
                        reservationDropped = true;
                        dropMcpCredentialReservation(input.threadId, mcpCredentialId);
                      }
                    });
                    const sessionScope = yield* Scope.fork(sessionScopes);
                    const sessionClosed = yield* Deferred.make<void>();
                    yield* Scope.addFinalizer(
                      sessionScope,
                      Deferred.done(sessionClosed, Exit.void),
                    );
                    // A runtime can still own its cwd after removal from the live-session map.
                    if (cwd !== null) scopeWorkspaces.set(sessionScope, cwd);
                    yield* agentScope.clear(input.threadId);
                    const runtime = yield* restore(
                      installationGate
                        .execute(
                          input.modelSelection.instanceId,
                          adapter.openSession({
                            threadId: input.threadId,
                            providerSessionId: input.providerSessionId,
                            modelSelection: input.modelSelection,
                            runtimePolicy: input.runtimePolicy,
                            promptSuggestions: promptSuggestionsEnabled,
                            ...(input.resumeFromSession === undefined
                              ? {}
                              : { resumeFromSession: input.resumeFromSession }),
                            ...(input.initialNativeThreadId === undefined
                              ? {}
                              : { initialNativeThreadId: input.initialNativeThreadId }),
                            ...(input.initialProviderItemIdentityVersion === undefined
                              ? {}
                              : {
                                  initialProviderItemIdentityVersion:
                                    input.initialProviderItemIdentityVersion,
                                }),
                            ...(input.initialPinnedSystemInstructions === undefined
                              ? {}
                              : {
                                  initialPinnedSystemInstructions:
                                    input.initialPinnedSystemInstructions,
                                }),
                            ...(input.adoptRunningProcess === true
                              ? { adoptRunningProcess: true as const }
                              : {}),
                          }),
                        )
                        .pipe(Effect.provideService(Scope.Scope, sessionScope)),
                    ).pipe(
                      // Bound scope close after cleanup; a wedged finalizer must not hold the open lock or interrupter.
                      Effect.onError(() =>
                        dropReservation.pipe(
                          Effect.andThen(
                            prepared.issued
                              ? clearMcpSession(input.threadId, mcpCredentialId)
                              : Effect.void,
                          ),
                          Effect.ensuring(
                            closeScopeWithin(sessionScope, {
                              providerSessionId: input.providerSessionId,
                              reason: "open_failed",
                            }),
                          ),
                        ),
                      ),
                      Effect.mapError(
                        (cause) =>
                          new ProviderSessionOpenError({
                            instanceId: input.modelSelection.instanceId,
                            providerSessionId: input.providerSessionId,
                            cause,
                          }),
                      ),
                      withMetrics({
                        counter: providerSessionsTotal,
                        attributes: { provider: adapter.driver, operation: "open" },
                      }),
                    );
                    const eventSubscribers = yield* Ref.make<
                      ReadonlyMap<number, Queue.Queue<ProviderSessionEventSignal, Cause.Done>>
                    >(new Map());
                    const exposedRuntime = decorateRuntime(runtime, eventSubscribers);
                    const entry: LiveSessionEntry = {
                      attachedThreadIds: new Set([input.threadId]),
                      loadedProviderThreadKeyByThread: new Map(),
                      openedWithLinkedEnvironments,
                      linkedEnvironmentsByThread: new Map(),
                      mcpCredentialIdByThread:
                        mcpCredentialId === undefined
                          ? new Map()
                          : new Map([[input.threadId, mcpCredentialId]]),
                      supportsMultipleProviderThreads:
                        runtime.providerSession.capabilities.sessions
                          .supportsMultipleProviderThreadsPerSession,
                      runtime,
                      exposedRuntime,
                      eventSubscribers,
                      requestEventPermit: yield* Semaphore.make(1),
                      scope: sessionScope,
                      idleGeneration: 0,
                      busyTurns: new Set(),
                      idleFiber: null,
                      pinnedSinceMs: null,
                      idleThreadUnloads: new Map(),
                      lastProviderEventAtMs: yield* Ref.make(yield* Clock.currentTimeMillis),
                      adoptedProcess: input.adoptRunningProcess === true,
                      handledEvents: yield* SubscriptionRef.make(0),
                      closed: sessionClosed,
                    };
                    yield* Ref.update(sessions, (current) => {
                      const updated = new Map(current);
                      updated.set(key, entry);
                      return updated;
                    });
                    yield* dropReservation;
                    yield* restore(
                      withActivityError(
                        input.providerSessionId,
                        writeProviderSessionEvents({
                          runtime,
                          threadIds: [input.threadId],
                          type: "provider-session.attached",
                          payload: runtime.providerSession,
                        }),
                      ),
                    ).pipe(
                      // Release on interruption too; no event pump or idle timer exists to clean up yet.
                      Effect.onError((cause) =>
                        releaseEntry(
                          Cause.hasInterruptsOnly(cause)
                            ? {
                                providerSessionId: input.providerSessionId,
                                reason: "manual_shutdown",
                                detail: "The provider session start was interrupted.",
                              }
                            : {
                                providerSessionId: input.providerSessionId,
                                reason: "runtime_error",
                                detail: "Failed to persist the provider-session attachment.",
                              },
                        ).pipe(logReleaseFailure(input.providerSessionId)),
                      ),
                    );
                    yield* startEventPump(entry, sessionClosed);
                    yield* scheduleIdleRelease(input.providerSessionId);
                    return exposedRuntime;
                  }),
                );
              }),
            )
            .pipe(trackOpeningSession(input), (opening) =>
              withWorkspaceProcessStart(opening, [input.runtimePolicy.cwd]),
            ),
        occupiedWorkspaces: Effect.sync(() => [...scopeWorkspaces.values()]),
        isLive: (providerSessionId) =>
          Ref.get(sessions).pipe(
            Effect.map((current) => current.has(sessionKey(providerSessionId))),
          ),
        get: Effect.fn("ProviderSessionManager.get")(
          function* (providerSessionId) {
            const entry = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
            if (entry === undefined) {
              return Option.none<ProviderAdapter.ProviderAdapterV2SessionRuntime>();
            }
            yield* touchActivity(providerSessionId);
            return Option.some(entry.exposedRuntime);
          },
          (effect, providerSessionId) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderSessionLookupError({
                    providerSessionId,
                    cause,
                  }),
              ),
            ),
        ),
        close: (providerSessionId) =>
          releaseEntry({ providerSessionId, reason: "manual_shutdown" }).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderSessionCloseError({
                  providerSessionId,
                  cause,
                }),
            ),
          ),
        closeInstance: Effect.fn("ProviderSessionManager.closeInstance")(
          function* (instanceId) {
            const active = [...(yield* Ref.get(sessions)).values()].filter(
              (entry) => entry.runtime.instanceId === instanceId,
            );
            const outcomes = yield* Effect.forEach(
              active,
              (entry) =>
                releaseEntry({
                  providerSessionId: entry.runtime.providerSessionId,
                  reason: "manual_shutdown",
                  detail: `Provider instance ${instanceId} logged out.`,
                }).pipe(Effect.exit),
              { concurrency: "unbounded" },
            );
            const failure = outcomes.find(Exit.isFailure);
            if (failure !== undefined && Exit.isFailure(failure)) {
              return yield* Effect.failCause(failure.cause);
            }
          },
          (effect, instanceId) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderSessionCloseError({
                    providerSessionId: ProviderSessionId.make(
                      `provider-session:provider-instance:${instanceId}`,
                    ),
                    cause,
                  }),
              ),
            ),
        ),
        release: releaseEntry,
        releaseUnlessBusy: Effect.fn("ProviderSessionManager.releaseUnlessBusy")(function* (input) {
          const released = yield* releaseEntryAndReport({
            providerSessionId: input.providerSessionId,
            reason: input.reason,
            ...(input.detail === undefined ? {} : { detail: input.detail }),
            keepIfBusyOtherThan: {
              providerThreadIds: input.ownProviderThreadIds,
              throughRunOrdinal: input.throughRunOrdinal,
            },
            ...(input.keepIf === undefined ? {} : { keepIf: input.keepIf }),
          });
          // The stopped turn's markBusy cancelled the idle timer and its markIdle may never come.
          if (!released) yield* scheduleIdleReleaseInternal(input.providerSessionId);
          return released;
        }),
        releaseIfSilent: Effect.fn("ProviderSessionManager.releaseIfSilent")(function* (input) {
          return yield* releaseEntryAndReport({
            providerSessionId: input.providerSessionId,
            reason: "runtime_error",
            detail: input.detail,
            keepIfEventAfterMs: (yield* Clock.currentTimeMillis) - input.silentForMs,
          });
        }),
        otherWorkingThreads: Effect.fn("ProviderSessionManager.otherWorkingThreads")(
          function* (input) {
            const entry = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
            if (entry === undefined || !entry.supportsMultipleProviderThreads) return [];
            return yield* Effect.filter(
              [...entry.attachedThreadIds].filter((threadId) => threadId !== input.threadId),
              (threadId) =>
                // Runs, not the shell's activeRunId: the shell omits silent runs such as idle
                // compaction. Background work outlives its run and still needs the process.
                Effect.zipWith(
                  projectionStore.getThreadRecords(threadId, ["runs"]),
                  projectionStore.getThreadShell(threadId),
                  ({ runs }, shell) =>
                    runs.some((run) => WORKING_RUN_STATUSES.has(run.status)) ||
                    (shell?.pendingBackgroundTasks?.length ?? 0) > 0,
                ).pipe(
                  // An unreadable thread may still be working; never kill it unseen.
                  Effect.orElseSucceed(() => true),
                ),
            );
          },
        ),
        detach: Effect.fn("ProviderSessionManager.detach")(
          function* (input) {
            const key = sessionKey(input.providerSessionId);
            const currentEntry = (yield* Ref.get(sessions)).get(key);
            let detachedProviderThreads: ReadonlyArray<OrchestrationV2ProviderThread> = [];
            if (currentEntry?.supportsMultipleProviderThreads === true) {
              const projection = yield* Effect.option(
                projectionStore.getThreadRecords(input.threadId, [
                  "providerThreads",
                  "providerTurns",
                ]),
              );
              if (Option.isSome(projection)) {
                const providerThreads = new Map(
                  projection.value.providerThreads
                    .filter((thread) => thread.providerSessionId === input.providerSessionId)
                    .map((thread) => [thread.id, thread] as const),
                );
                detachedProviderThreads = [...providerThreads.values()];
                const activeTurns = projection.value.providerTurns.filter(
                  (turn) => turn.status === "running" && providerThreads.has(turn.providerThreadId),
                );
                yield* Effect.forEach(
                  activeTurns,
                  (turn) =>
                    currentEntry.exposedRuntime
                      .interruptTurn({
                        providerThread: providerThreads.get(turn.providerThreadId)!,
                        providerTurnId: turn.id,
                      })
                      .pipe(
                        Effect.catchCause((cause) =>
                          Effect.logWarning(
                            "orchestration-v2.driver-session.detach-interrupt-failed",
                            {
                              providerSessionId: input.providerSessionId,
                              threadId: input.threadId,
                              providerTurnId: turn.id,
                              cause,
                            },
                          ),
                        ),
                      ),
                  { concurrency: 1, discard: true },
                );
              }
            }
            const detachResult = yield* Ref.modify(sessions, (current) => {
              const entry = current.get(key);
              if (entry === undefined || !entry.attachedThreadIds.has(input.threadId)) {
                return [
                  Option.none<{
                    readonly entry: LiveSessionEntry;
                    readonly idleUnloads: ReadonlyArray<IdleThreadUnload>;
                  }>(),
                  current,
                ] as const;
              }
              const attachedThreadIds = new Set(entry.attachedThreadIds);
              attachedThreadIds.delete(input.threadId);
              const loadedProviderThreadKeyByThread = new Map(
                entry.loadedProviderThreadKeyByThread,
              );
              loadedProviderThreadKeyByThread.delete(input.threadId);
              const linkedEnvironmentsByThread = new Map(entry.linkedEnvironmentsByThread);
              linkedEnvironmentsByThread.delete(input.threadId);
              const mcpCredentialIdByThread =
                input.revokeMcpCredential === true
                  ? (() => {
                      const pruned = new Map(entry.mcpCredentialIdByThread);
                      pruned.delete(input.threadId);
                      return pruned;
                    })()
                  : entry.mcpCredentialIdByThread;
              const idleThreadUnloads = new Map(entry.idleThreadUnloads);
              const idleUnloads: Array<IdleThreadUnload> = [];
              for (const [providerThreadId, pending] of entry.idleThreadUnloads) {
                if (pending.threadId !== input.threadId) continue;
                idleThreadUnloads.delete(providerThreadId);
                idleUnloads.push(pending);
              }
              const updatedEntry = {
                ...entry,
                attachedThreadIds,
                loadedProviderThreadKeyByThread,
                linkedEnvironmentsByThread,
                mcpCredentialIdByThread,
                idleThreadUnloads,
              };
              const updated = new Map(current);
              updated.set(key, updatedEntry);
              return [
                Option.some({
                  entry: updatedEntry,
                  idleUnloads,
                }),
                updated,
              ] as const;
            });
            if (Option.isSome(detachResult)) {
              const { idleUnloads } = detachResult.value;
              yield* Effect.forEach(idleUnloads, ({ fiber }) => cancelIdleFiber(fiber), {
                discard: true,
              });
              // An account switch moves a provider thread to its new session before this
              // detach runs, so also unload what this session recorded holding loaded.
              // A thread left loaded keeps Codex's writer lock against the new account.
              detachedProviderThreads = [
                ...new Map(
                  [
                    ...detachedProviderThreads,
                    ...idleUnloads.map(({ providerThread }) => providerThread),
                  ].map((providerThread) => [providerThread.id, providerThread] as const),
                ).values(),
              ];
            }
            const detached = Option.map(detachResult, (result) => result.entry);
            // Plain detaches preserve credentials held by live shared providers across workspace handoffs.
            if (input.revokeMcpCredential === true) {
              yield* clearMcpSession(input.threadId);
            }
            if (Option.isNone(detached)) {
              return;
            }
            if (
              detached.value.attachedThreadIds.size === 0 &&
              !detached.value.supportsMultipleProviderThreads
            ) {
              yield* releaseEntry({
                providerSessionId: input.providerSessionId,
                reason: "manual_shutdown",
                ...(input.detail === undefined ? {} : { detail: input.detail }),
                detachedThreadId: input.threadId,
              });
              return;
            }
            if (
              detached.value.supportsMultipleProviderThreads &&
              detached.value.exposedRuntime.unloadThread !== undefined
            ) {
              // The projection includes native children owned by other app threads; each is
              // unloaded under its owner's lock so an attached child stays loaded.
              for (const providerThread of detachedProviderThreads) {
                if (providerThread.nativeThreadRef === null) continue;
                yield* unloadUnservedThread({
                  key,
                  runtime: detached.value.runtime,
                  ownerThreadId: providerThread.appThreadId ?? input.threadId,
                  providerThread,
                  failureEvent: "orchestration-v2.driver-session.detach-unload-failed",
                });
              }
            }
            yield* scheduleIdleRelease(input.providerSessionId);
          },
          (effect, input) =>
            effect.pipe(
              Effect.catchCause((cause) =>
                Effect.fail(
                  new ProviderSessionReleaseError({
                    providerSessionId: input.providerSessionId,
                    reason: "manual_shutdown",
                    cause,
                  }),
                ),
              ),
            ),
        ),
        forgetLoadedProviderThread: (input) =>
          Ref.update(sessions, (current) => {
            const key = sessionKey(input.providerSessionId);
            const entry = current.get(key);
            // Only the matching load: a different key belongs to a later load of this thread.
            if (
              entry === undefined ||
              entry.loadedProviderThreadKeyByThread.get(input.threadId) !==
                providerThreadLoadKey({ ...input, runtime: entry.runtime })
            ) {
              return current;
            }
            const loadedProviderThreadKeyByThread = new Map(entry.loadedProviderThreadKeyByThread);
            loadedProviderThreadKeyByThread.delete(input.threadId);
            return new Map(current).set(key, { ...entry, loadedProviderThreadKeyByThread });
          }),
        releaseProviderThreadElsewhere: Effect.fn(
          "ProviderSessionManager.releaseProviderThreadElsewhere",
        )(function* (input) {
          const keep = sessionKey(input.providerSessionId);
          const others = [...(yield* Ref.get(sessions)).entries()].filter(
            ([key, entry]) =>
              key !== keep &&
              entry.runtime.driver === input.providerThread.driver &&
              entry.exposedRuntime.unloadThread !== undefined &&
              !entry.attachedThreadIds.has(input.threadId),
          );
          const released = yield* Effect.forEach(
            others,
            ([key, candidate]) =>
              unloadUnservedThread({
                key,
                runtime: candidate.runtime,
                ownerThreadId: input.threadId,
                providerThread: input.providerThread,
                failureEvent: "orchestration-v2.driver-session.release-elsewhere-failed",
              }),
            { concurrency: "unbounded" },
          );
          return released.some(Boolean);
        }),
        // Stored suggestions can outlive a deleted thread, so check the thread before serving one.
        subscribePromptSuggestion: (threadId) =>
          SubscriptionRef.changes(promptSuggestionStore).pipe(
            Stream.map((suggestions) => suggestions.get(threadId) ?? null),
            Stream.changes,
            Stream.mapEffect((suggestion) =>
              suggestion === null
                ? Effect.succeed(null)
                : projectionStore.getThread(threadId).pipe(
                    Effect.map((thread) => (thread.deletedAt === null ? suggestion : null)),
                    Effect.orElseSucceed(() => null),
                  ),
            ),
            Stream.changes,
          ),
      } satisfies ProviderSessionManagerV2Shape);
    }),
  );

export const layer = layerWithOptions();
