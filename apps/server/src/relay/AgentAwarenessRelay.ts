import { makeForegroundWorkTracker } from "../orchestration-v2/foregroundWork.ts";
import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import {
  isBotLaneThreadId,
  isListedThreadLineage,
  type EnvironmentId,
  type OrchestrationV2DomainEvent,
  type Project,
  ThreadId,
} from "@t3tools/contracts";
import {
  RelayApi,
  RelayAgentActivityPublishRateLimitedError,
  RelayAuthInvalidError,
  type RelayAgentActivityPublishProofPayload,
  type RelayAgentActivityWakeProofPayload,
  type RelayAgentActivityState,
} from "@t3tools/contracts/relay";
import {
  type SubagentRequestAwareness,
  projectThreadAwarenessV2,
  subagentUserWait,
  turnItemCanChangeUserWait,
} from "@t3tools/shared/agentAwareness";
import { boundedAdd } from "@t3tools/shared/boundedSet";
import { routineSpan } from "@t3tools/shared/observability";
import { turnItemUpdateCanEndBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import {
  normalizeRelayIssuer,
  RELAY_ACTIVITY_PUBLISH_TYP,
  RELAY_ACTIVITY_WAKE_TYP,
} from "@t3tools/shared/relayJwt";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Semaphore from "effect/Semaphore";
import type { OrchestratorV2Error } from "../orchestration-v2/Orchestrator.ts";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  AGENT_ACTIVITY_PENDING_REMOVALS_SECRET,
  isAgentActivityPublishingEnabledValue,
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "../cloud/config.ts";
import { EnvironmentSigningKey } from "../cloud/environmentKeys.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { isSnoozed } from "../orchestration-v2/ThreadSettlementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { forkParked } from "../serverActivation.ts";

export class AgentAwarenessRelay extends Context.Service<
  AgentAwarenessRelay,
  {
    readonly publishThread: (threadId: ThreadId) => Effect.Effect<void>;
    readonly readActivity: () => Effect.Effect<
      ReadonlyArray<RelayAgentActivityState>,
      | ProjectService.ProjectOperationError
      | OrchestratorV2Error
      | ServerSecretStore.SecretStoreError
    >;
    readonly drain: Effect.Effect<void>;
    readonly requestCatchUp: () => Effect.Effect<void>;
    /** Call once the link's credential is gone, before another link is stored. */
    readonly forgetLink: Effect.Effect<void>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/relay/AgentAwarenessRelay") {}

function eventThreadId(event: OrchestrationV2DomainEvent): ThreadId {
  return event.threadId;
}

function shouldPublishAgentAwarenessEvent(
  event: OrchestrationV2DomainEvent,
  foreground: boolean,
): boolean {
  if (event.type === "thread.created" && event.payload.historyOrigin === "v1_import") {
    return false;
  }
  switch (event.type) {
    case "thread.created":
    case "thread.archived":
    case "thread.unarchived":
    case "thread.deleted":
    case "thread.metadata-updated":
    case "thread.pull-request-link-updated":
    case "thread.pull-request-synced":
    case "thread.issue-synced":
    case "thread.settled":
    case "thread.model-selection-updated":
    case "thread.provider-switched":
    case "run.created":
    case "run.updated":
    case "runtime-request.updated":
    case "subagent.updated":
    case "provider-thread.updated":
      return true;
    // Unsettling must not re-alert a dismissed result.
    case "thread.unsettled":
    case "thread.guest-share-updated":
    case "thread.snoozed":
    case "thread.unsnoozed":
    case "thread.auto-settle-set":
    case "thread.pinned":
    case "thread.unpinned":
    case "thread.pin-reordered":
    case "thread.active-reordered":
    case "thread.tags-updated":
    case "thread.tool-overrides-updated":
    case "thread.visited":
    case "thread.visit-recorded":
    case "thread.marked-unread":
    case "thread.runtime-mode-updated":
    case "thread.interaction-mode-updated":
    case "run.background-work-cancelled":
    case "run.output-submitted":
    case "run-attempt.created":
    case "run-attempt.updated":
    case "node.updated":
    case "provider-session.attached":
    case "provider-session.updated":
    case "provider-session.detached":
    case "provider-turn.updated":
      return false;
    case "turn-item.updated":
      return (
        turnItemCanChangeUserWait(event.payload) ||
        (!foreground && turnItemUpdateCanEndBackgroundWork(event.payload))
      );
    case "message.updated":
    case "plan.updated":
    case "checkpoint-scope.created":
    case "checkpoint.captured":
    case "checkpoint.rollback-requested":
    case "context-handoff.updated":
    case "context-transfer.created":
    case "context-transfer.updated":
      return false;
  }
}

export const makeAgentAwarenessPublishWorker = Effect.fnUntraced(function* <R>(
  publish: (threadId: ThreadId) => Effect.Effect<void, never, R>,
) {
  const queued = new Set<ThreadId>();
  const worker = yield* makeDrainableWorker((threadId: ThreadId) =>
    Effect.sync(() => queued.delete(threadId)).pipe(Effect.andThen(publish(threadId))),
  );
  const enqueue = (threadId: ThreadId) =>
    Effect.suspend(() => {
      if (queued.has(threadId)) return Effect.void;
      // Remove queued IDs when processing starts so publication can queue one later update.
      queued.add(threadId);
      return worker.enqueue(threadId);
    }).pipe(Effect.uninterruptible);
  return { enqueue, drain: worker.drain };
});

function agentAwarenessPublishIdentity(
  state: RelayAgentActivityState | null,
  subagentRequest: SubagentRequestAwareness | null = null,
): string {
  if (state === null) {
    return "null";
  }
  const { updatedAt: _updatedAt, ...meaningfulState } = state;
  // A child's next request reads the same as its last one, but it is a new
  // wait and must reach the phone.
  return JSON.stringify(
    subagentRequest === null ? meaningfulState : [meaningfulState, subagentRequest.requestId],
  );
}

const CLEARED_PUBLISH_IDENTITY = agentAwarenessPublishIdentity(null);

// A published tombstone stays recorded so repeats are skipped, but it is not live state.
function hasLivePublishedState(
  publishedStateByThread: ReadonlyMap<ThreadId, string>,
  threadId: ThreadId,
): boolean {
  const identity = publishedStateByThread.get(threadId);
  return identity !== undefined && identity !== CLEARED_PUBLISH_IDENTITY;
}

function resolveAgentActivityPublishingStartupState(input: {
  readonly relayConfigured: boolean;
  readonly publishEnabled: boolean;
}): "waiting-for-link" | "disabled" | "enabled" {
  if (!input.relayConfigured) {
    return "waiting-for-link";
  }
  return input.publishEnabled ? "enabled" : "disabled";
}

// The relay marks a Live Activity stale 10 minutes after each push, so a long run with no phase
// change must be re-published sooner or iOS shows "Out of date".
const RELAY_AGENT_ACTIVITY_HEARTBEAT_INTERVAL_MS = 4 * 60 * 1000;

// Waiting phases are left out: Android keys alerts by phase and time, so a fresh time would re-alert.
function isHeartbeatPhase(phase: RelayAgentActivityState["phase"] | undefined): boolean {
  return phase === "starting" || phase === "running";
}

function isWaitingPhase(phase: RelayAgentActivityState["phase"] | undefined): boolean {
  return phase === "waiting_for_approval" || phase === "waiting_for_input";
}

// The same wait reads the same apart from the project title, which a rename changes.
function waitIdentity(
  state: RelayAgentActivityState,
  subagentRequest: SubagentRequestAwareness | null,
): string {
  return agentAwarenessPublishIdentity({ ...state, projectTitle: "" }, subagentRequest);
}

const PendingRemovalsJson = Schema.fromJsonString(Schema.Array(ThreadId));
const decodePendingRemovals = Schema.decodeUnknownOption(PendingRemovalsJson);
const encodePendingRemovals = Schema.encodeEffect(PendingRemovalsJson);

const RELAY_AGENT_ACTIVITY_DETAIL_MAX_LENGTH = 160;
const TERMINAL_ACTIVITY_TTL_MS = 15 * 60_000;
const REDACTED_RELAY_AGENT_FAILURE_DETAIL = "The agent run failed.";
const RELAY_AGENT_ACTIVITY_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000] as const;
const isRelayAuthInvalidError = Schema.is(RelayAuthInvalidError);
const isRelayPublishRateLimitedError = Schema.is(RelayAgentActivityPublishRateLimitedError);
// Nothing else re-queues a thread when the network returns, so a lost terminal state is retried until it lands.
const RELAY_AGENT_ACTIVITY_STEADY_RETRY_DELAY_MS = 60_000;
// A 404/410 from the relay wake endpoint means this relay/environment does not support it right now;
// back off exponentially at the environment level instead of retrying every thread or probing hourly forever.
const RELAY_AGENT_ACTIVITY_UNSUPPORTED_COOLDOWN_MS = 60 * 60_000;
const RELAY_AGENT_ACTIVITY_UNSUPPORTED_MAX_COOLDOWN_MS = 24 * 60 * 60_000;
// A transient transport failure is shared by every active thread, so one per-endpoint cooldown
// replaces a burst of concurrent DNS/HTTP attempts.
const RELAY_AGENT_ACTIVITY_TRANSPORT_COOLDOWN_MS = 3_000;
// Subagents and side chats never own a relay row; remember the ones that vanished so a deleted
// child is not mistaken for a top-level thread that still needs its tombstone.
const UNLISTED_THREAD_ID_LIMIT = 4_096;
const DELEGATED_THREAD_ID_PREFIX = "thread:delegated-task:";

function isTransportFailure(value: unknown): boolean {
  return HttpClientError.isHttpClientError(value) && value.reason._tag === "TransportError";
}

function causeHasTransportFailure(cause: Cause.Cause<unknown>): boolean {
  return cause.reasons.some(
    (reason) =>
      (Cause.isFailReason(reason) && isTransportFailure(reason.error)) ||
      (Cause.isDieReason(reason) && isTransportFailure(reason.defect)),
  );
}

function unsupportedWakeStatus(value: unknown): number | null {
  if (!HttpClientError.isHttpClientError(value)) return null;
  const reason = value.reason;
  if (!("response" in reason) || reason.response === undefined) return null;
  const status = reason.response.status;
  return status === 404 || status === 410 ? status : null;
}

function sanitizeRelayAgentActivityState(
  state: RelayAgentActivityState | null,
): RelayAgentActivityState | null {
  if (state === null) {
    return null;
  }
  const { detail: _detail, ...rest } = state;
  const detail = (state.phase === "failed" ? REDACTED_RELAY_AGENT_FAILURE_DETAIL : state.detail)
    ?.trim()
    .slice(0, RELAY_AGENT_ACTIVITY_DETAIL_MAX_LENGTH)
    .trim();
  return {
    ...rest,
    projectTitle: rest.projectTitle.slice(0, 120).trimEnd(),
    threadTitle: rest.threadTitle.slice(0, 120).trimEnd(),
    modelTitle: rest.modelTitle.slice(0, 120).trimEnd(),
    ...(detail ? { detail } : {}),
  };
}

function activityPriority(state: RelayAgentActivityState) {
  if (state.phase === "waiting_for_input" || state.phase === "waiting_for_approval") return 0;
  if (state.phase === "completed" || state.phase === "failed") return 2;
  return 1;
}

function relayEnvironmentClient(token: string) {
  return HttpClient.mapRequest(HttpClientRequest.setHeader("authorization", `Bearer ${token}`));
}

function deliveryStats(
  deliveries: ReadonlyArray<{
    readonly ok: boolean;
    readonly queued?: boolean | undefined;
    readonly kind: string;
    readonly apnsStatus?: number | null;
    readonly apnsReason?: string | null;
  }>,
) {
  let queued = 0;
  let successful = 0;
  let failed = 0;
  const failedReasons: string[] = [];
  const kinds = new Set<string>();

  for (const delivery of deliveries) {
    kinds.add(delivery.kind);
    if (delivery.queued) {
      queued += 1;
      continue;
    }
    if (delivery.ok) {
      successful += 1;
      continue;
    }
    failed += 1;
    failedReasons.push(`${delivery.apnsStatus ?? "transport"}:${delivery.apnsReason ?? "unknown"}`);
  }

  return {
    total: deliveries.length,
    queued,
    successful,
    failed,
    kinds: [...kinds],
    failedReasons,
  };
}

const withRoutineSpans = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.updateService(effect, References.TracerSpanAnnotations, (annotations) => ({
    ...annotations,
    ...routineSpan,
  }));

const makeWakeProof = Effect.fn("AgentAwarenessRelay.makeWakeProof", {
  attributes: routineSpan,
})(function* (input: {
  readonly relayIssuer: string;
  readonly environmentId: EnvironmentId;
  readonly jti: string;
}) {
  const now = yield* DateTime.now;
  const expiresAt = DateTime.add(now, { minutes: 5 });
  const payload = {
    iss: `t3-env:${input.environmentId}`,
    aud: normalizeRelayIssuer(input.relayIssuer),
    sub: input.environmentId,
    jti: input.jti,
    iat: Math.floor(now.epochMilliseconds / 1_000),
    exp: Math.floor(expiresAt.epochMilliseconds / 1_000),
    environmentId: input.environmentId,
  } satisfies RelayAgentActivityWakeProofPayload;
  const signingKey = yield* EnvironmentSigningKey;
  return yield* withRoutineSpans(signingKey.sign({ typ: RELAY_ACTIVITY_WAKE_TYP, payload }));
});

const makePublishProof = Effect.fn("AgentAwarenessRelay.makePublishProof", {
  attributes: routineSpan,
})(function* (input: {
  readonly relayIssuer: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly state: RelayAgentActivityState | null;
  readonly jti: string;
}) {
  const now = yield* DateTime.now;
  const payload = {
    iss: `t3-env:${input.environmentId}`,
    aud: normalizeRelayIssuer(input.relayIssuer),
    sub: input.environmentId,
    jti: input.jti,
    iat: Math.floor(now.epochMilliseconds / 1_000),
    exp: Math.floor(DateTime.add(now, { minutes: 5 }).epochMilliseconds / 1_000),
    environmentId: input.environmentId,
    threadId: input.threadId,
    state: input.state,
  } satisfies RelayAgentActivityPublishProofPayload;
  const signingKey = yield* EnvironmentSigningKey;
  return yield* withRoutineSpans(signingKey.sign({ typ: RELAY_ACTIVITY_PUBLISH_TYP, payload }));
});

function describeThreadShellForAwareness(
  thread: Option.Option<AgentAwarenessThread>,
): Record<string, unknown> {
  if (Option.isNone(thread)) {
    return { found: false };
  }
  const shell = thread.value;
  return {
    found: true,
    status: shell.status,
    activityRunStatus: shell.activityRunStatus ?? null,
    activeRunId: shell.activeRunId ?? null,
    latestRunId: shell.latestRunId ?? null,
    pendingRuntimeRequestKind: shell.pendingRuntimeRequest?.kind ?? null,
    hasActionableProposedPlan: shell.hasActionableProposedPlan,
  };
}

interface SubagentRequest {
  readonly topLevelThreadId: ThreadId;
  readonly requestId: string;
}

interface SubagentAlert {
  readonly requestId: string;
  readonly updatedAt: string;
}

const waitingUser = (thread: AgentAwarenessThread | null) =>
  thread !== null && thread.archivedAt === null ? subagentUserWait(thread) : null;

function resolveAgentAwarenessRelayPublishSnapshot(input: {
  readonly environmentId: EnvironmentId;
  readonly thread: Option.Option<AgentAwarenessThread>;
  readonly project: Option.Option<Project>;
  readonly pendingSubagentRequest: SubagentRequestAwareness | null;
}): {
  readonly projectId: string | null;
  readonly state: RelayAgentActivityState | null;
  /** The child request behind the state's wait, when the parent isn't waiting itself. */
  readonly subagentWait: SubagentRequestAwareness | null;
  readonly reason: "snapshot" | "thread-not-found" | "project-not-found";
} {
  if (Option.isNone(input.thread)) {
    return {
      projectId: null,
      state: null,
      subagentWait: null,
      reason: "thread-not-found",
    };
  }
  if (Option.isNone(input.project)) {
    return {
      projectId: input.thread.value.projectId,
      state: null,
      subagentWait: null,
      reason: "project-not-found",
    };
  }
  const awarenessInput = {
    environmentId: input.environmentId,
    project: input.project.value,
    thread: input.thread.value,
  };
  const state = projectThreadAwarenessV2({
    ...awarenessInput,
    pendingSubagentRequest: input.pendingSubagentRequest,
  });
  const childDrivesWait =
    input.pendingSubagentRequest !== null &&
    state?.phase !== projectThreadAwarenessV2(awarenessInput)?.phase;
  return {
    projectId: input.thread.value.projectId,
    state: snoozedCompletion(input.thread.value, state)
      ? null
      : sanitizeRelayAgentActivityState(state),
    subagentWait: childDrivesWait ? input.pendingSubagentRequest : null,
    reason: "snapshot",
  };
}

// Checked at completion time, so a completion processed after the wake stays silent too.
function snoozedCompletion(
  thread: AgentAwarenessThread,
  state: { readonly phase: string } | null,
): boolean {
  if (state?.phase !== "completed" || thread.latestRunCompletedAt == null) return false;
  const completedAt = DateTime.toEpochMillis(thread.latestRunCompletedAt);
  if (thread.snoozedAt != null && completedAt < DateTime.toEpochMillis(thread.snoozedAt)) {
    return false;
  }
  return isSnoozed(thread, completedAt);
}

function terminalWorkSinceStart(thread: AgentAwarenessThread, startedAt: number): boolean {
  return (
    thread.latestRunCompletedAt != null &&
    DateTime.toEpochMillis(thread.latestRunCompletedAt) > startedAt
  );
}

export function resolveAgentAwarenessRelayActiveThreadIds(input: {
  readonly environmentId: EnvironmentId;
  readonly startedAt: number;
  readonly projects: ReadonlyArray<Pick<Project, "id" | "title">>;
  readonly threads: ReadonlyArray<AgentAwarenessThread>;
}): ReadonlyArray<ThreadId> {
  const projectById = new Map(input.projects.map((project) => [project.id, project]));
  return input.threads
    .filter((thread) => {
      // Publishing a waiting subagent republishes its top-level thread.
      if (subagentUserWait(thread) !== null) return true;
      const project = projectById.get(thread.projectId);
      if (!project) {
        return false;
      }
      const state = projectThreadAwarenessV2({
        environmentId: input.environmentId,
        project,
        thread,
      });
      return (
        state !== null &&
        (state.phase !== "completed" && state.phase !== "failed"
          ? true
          : terminalWorkSinceStart(thread, input.startedAt))
      );
    })
    .map((thread) => thread.id);
}

export interface AgentAwarenessSource {
  readonly threads: Pick<
    ThreadManagement.ThreadManagementService["Service"],
    "getAgentAwarenessSnapshot" | "listActiveShellIndex" | "streamDomainEvents"
  >;
  readonly projects: Pick<ProjectService.ProjectService["Service"], "getById" | "snapshot">;
}

/** @public */
export const makeWithSource = Effect.fn("AgentAwarenessRelay.makeWithSource")(function* ({
  threads,
  projects,
}: AgentAwarenessSource) {
  const httpClient = yield* HttpClient.HttpClient;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const random = yield* SecureRandom.SecureRandom;
  const signingKey = yield* EnvironmentSigningKey;
  const scope = yield* Effect.scope;
  const startedAt = (yield* DateTime.now).epochMilliseconds;
  const catchUpRequests = yield* Queue.dropping<void>(1);
  const activityBootstrap = yield* Semaphore.make(1);
  const activityDetails = new Map<ThreadId, RelayAgentActivityState | null>();
  let activityInitialized = false;
  const unconfirmedWakes = new Set<ThreadId>();
  const catchUpIdle = yield* Latch.make(true);
  const publishedStateByThreadRef = yield* Ref.make(new Map<ThreadId, string>());
  // Threads last published as starting or running, the only ones the heartbeat renews. True once
  // the sweep owes one a re-publish, and until that publish succeeds, so a failed one is retried.
  const heartbeatDueByWorkingThread = new Map<ThreadId, boolean>();
  // A project rename emits no thread event, so the sweep re-reads waiting threads. The thread's time
  // can move without a new wait, so a rename keeps the published time and Android does not re-alert.
  const publishedWaitByThread = new Map<
    ThreadId,
    { readonly identity: string; readonly updatedAt: string }
  >();
  // Android keys alerts by phase and time, so a child's unchanged request keeps
  // its first alert time through parent renames, relinks and the parent's own requests.
  const childAlertByThread = new Map<ThreadId, SubagentAlert>();
  const subagentRequests = new Map<ThreadId, SubagentRequest>();
  // Removals the relay has not confirmed. Persisted because a restart loses the hold and retry
  // timers, and nothing else re-sends a removal; the relay would show the row until its 24 h TTL.
  const pendingRemovals = new Set<ThreadId>(
    yield* secrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET).pipe(
      Effect.map((bytes) =>
        Option.isSome(bytes)
          ? Option.getOrElse(decodePendingRemovals(new TextDecoder().decode(bytes.value)), () => [])
          : [],
      ),
      Effect.orElseSucceed((): ReadonlyArray<ThreadId> => []),
    ),
  );
  const savePendingRemovals = Effect.suspend(() =>
    encodePendingRemovals([...pendingRemovals]),
  ).pipe(
    Effect.flatMap((json) =>
      secrets.set(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET, new TextEncoder().encode(json)),
    ),
    Effect.catch((error) =>
      Effect.logWarning("failed to save pending agent activity removals", { error }),
    ),
  );
  const setPendingRemoval = (threadId: ThreadId, pending: boolean) =>
    Effect.suspend(() => {
      if (pendingRemovals.has(threadId) === pending) return Effect.void;
      if (pending) pendingRemovals.add(threadId);
      else pendingRemovals.delete(threadId);
      return savePendingRemovals;
    });

  const readSecretString = (name: string) =>
    secrets
      .get(name)
      .pipe(
        Effect.map((bytes) =>
          Option.isSome(bytes) ? new TextDecoder().decode(bytes.value) : null,
        ),
      );

  const readRelayConfig = Effect.gen(function* () {
    const [url, issuer, environmentCredential] = yield* Effect.all(
      [
        readSecretString(RELAY_URL_SECRET),
        readSecretString(RELAY_ISSUER_SECRET),
        readSecretString(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
      ],
      { concurrency: "unbounded" },
    );
    return url && environmentCredential
      ? { url, issuer: issuer ?? url, environmentCredential }
      : null;
  });

  const readPublishAgentActivityEnabled = readSecretString(PUBLISH_AGENT_ACTIVITY_SECRET).pipe(
    Effect.map(isAgentActivityPublishingEnabledValue),
  );

  const makeRelayClient = (relayConfig: {
    readonly url: string;
    readonly environmentCredential: string;
  }) =>
    HttpApiClient.makeWith(RelayApi, {
      baseUrl: relayConfig.url,
      httpClient: relayEnvironmentClient(relayConfig.environmentCredential)(httpClient),
    });

  let cachedRelayClient: Effect.Success<ReturnType<typeof makeRelayClient>> | undefined;
  let publishedRelayConfig: NonNullable<Effect.Success<typeof readRelayConfig>> | undefined;
  let unsupportedWakeBlockedUntilNanos: bigint | null = null;
  let transportBlockedUntilNanos: bigint | null = null;
  const unlistedThreadIds = new Set<string>();
  let unsupportedWakeAttempts = 0;
  let unsupportedWakeProbePending = false;
  let unsupportedWakeTimer: Fiber.Fiber<void> | undefined;
  let officialRelayCompatibility = false;
  const clearUnsupportedWake = Effect.gen(function* () {
    officialRelayCompatibility = false;
    unsupportedWakeAttempts = 0;
    unsupportedWakeBlockedUntilNanos = null;
    unsupportedWakeProbePending = false;
    if (unsupportedWakeTimer !== undefined) {
      const timer = unsupportedWakeTimer;
      unsupportedWakeTimer = undefined;
      yield* Fiber.interrupt(timer);
    }
  });

  // Confirm through the same worker so tombstones cannot race live updates; recovery clears the deadline.
  const publishConfirmDeadlines = new Map<ThreadId, number>();
  // Threads whose confirmation holds a completion, so a thread that settles during the hold still alerts.
  const heldCompletions = new Set<ThreadId>();
  let schedulePublishConfirm: (threadId: ThreadId) => Effect.Effect<void> = () => Effect.void;
  // Bumped when the link is forgotten, so nothing armed or in flight under it reaches the next.
  let linkGeneration = 0;
  const publishRetries = new Map<
    ThreadId,
    { readonly attempts: number; timer: Fiber.Fiber<void> | undefined }
  >();
  const cancelPublishRetry = Effect.fnUntraced(function* (threadId: ThreadId) {
    const retry = publishRetries.get(threadId);
    publishRetries.delete(threadId);
    if (retry?.timer !== undefined) yield* Fiber.interrupt(retry.timer);
  });
  const cancelPublishRetries = Effect.suspend(() =>
    Effect.forEach([...publishRetries.keys()], cancelPublishRetry, { discard: true }),
  );
  let schedulePublishRetry: (threadId: ThreadId, minDelayMs?: number) => Effect.Effect<void> = () =>
    Effect.void;
  // A not_authorized rejection is permanent for this credential; relinking stores a new one.
  let rejectedEnvironmentCredential: string | undefined;
  let enqueueTopLevelPublish: (threadId: ThreadId) => Effect.Effect<void> = () => Effect.void;
  const clearActivityDetails = () => {
    activityInitialized = false;
    activityDetails.clear();
  };
  // The relay limits publishes per environment, so a 429 pauses every thread. Threads that change
  // during the pause publish their latest state once when it ends. Monotonic time, like the other
  // cooldowns: a wall clock that jumps back or forward must not extend or shrink the pause.
  let publishPausedUntilNanos: bigint | null = null;
  const pausedThreads = new Set<ThreadId>();
  const pausePublishing = Effect.fnUntraced(function* (
    threadId: ThreadId,
    retryAfterSeconds: number,
  ) {
    pausedThreads.add(threadId);
    yield* cancelPublishRetry(threadId);
    const nowNanos = yield* Clock.monotonicTimeNanos;
    if (publishPausedUntilNanos !== null && nowNanos < publishPausedUntilNanos) return;
    const pausedUntilNanos = nowNanos + BigInt(retryAfterSeconds) * 1_000_000_000n;
    publishPausedUntilNanos = pausedUntilNanos;
    yield* Effect.logWarning("T3 Connect is rate limiting agent activity; pausing publishes", {
      retryAfterSeconds,
    });
    yield* Effect.gen(function* () {
      yield* Effect.sleep(retryAfterSeconds * 1_000);
      // Node timers truncate to milliseconds, so this sleep can wake just before the deadline;
      // sleeping again until the deadline has really passed keeps the retry-after promise.
      let now = yield* Clock.monotonicTimeNanos;
      let early = publishPausedUntilNanos === pausedUntilNanos && now < pausedUntilNanos;
      while (early) {
        const remaining = pausedUntilNanos - now;
        yield* Effect.sleep(Math.max(1, Number((remaining + 999_999n) / 1_000_000n)));
        now = yield* Clock.monotonicTimeNanos;
        early = publishPausedUntilNanos === pausedUntilNanos && now < pausedUntilNanos;
      }
      // A newer pause owns pausedThreads; its timer resumes them instead.
      if (publishPausedUntilNanos !== pausedUntilNanos) return;
      publishPausedUntilNanos = null;
      const threads = [...pausedThreads];
      pausedThreads.clear();
      yield* Effect.forEach(threads, (id) => enqueueTopLevelPublish(id), { discard: true });
    }).pipe(Effect.forkIn(scope));
  });
  const resetPublishedConnection = Effect.gen(function* () {
    publishedRelayConfig = undefined;
    cachedRelayClient = undefined;
    transportBlockedUntilNanos = null;
    yield* clearUnsupportedWake;
    publishConfirmDeadlines.clear();
    heldCompletions.clear();
    unconfirmedWakes.clear();
    yield* activityBootstrap.withPermit(Effect.sync(clearActivityDetails));
    heartbeatDueByWorkingThread.clear();
    publishedWaitByThread.clear();
    yield* Ref.set(publishedStateByThreadRef, new Map());
  });

  const selectRelayConfig = Effect.fn("AgentAwarenessRelay.selectRelayConfig", {
    attributes: routineSpan,
  })(function* (relayConfig: NonNullable<Effect.Success<typeof readRelayConfig>>) {
    if (
      publishedRelayConfig?.url !== relayConfig.url ||
      publishedRelayConfig.issuer !== relayConfig.issuer ||
      publishedRelayConfig.environmentCredential !== relayConfig.environmentCredential
    ) {
      if (publishedRelayConfig !== undefined) yield* resetPublishedConnection;
      publishedRelayConfig = relayConfig;
    }
  });

  const publishLegacyActivity = Effect.fn("AgentAwarenessRelay.publishLegacyActivity")(function* (
    relayConfig: NonNullable<Effect.Success<typeof readRelayConfig>>,
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) {
    if (cachedRelayClient === undefined) cachedRelayClient = yield* makeRelayClient(relayConfig);
    const activity = activityDetails.get(threadId);
    // Keep this allowlist aligned with the compatibility disclosure, not future private fields.
    const state = activity
      ? {
          environmentId: activity.environmentId,
          threadId: activity.threadId,
          projectTitle: activity.projectTitle,
          threadTitle: activity.threadTitle,
          modelTitle: activity.modelTitle,
          phase: activity.phase,
          headline: activity.headline,
          updatedAt: activity.updatedAt,
          deepLink: activity.deepLink,
        }
      : null;
    const proof = yield* makePublishProof({
      relayIssuer: relayConfig.issuer,
      environmentId,
      threadId,
      state,
      jti: yield* random.uuidV4(),
    }).pipe(Effect.provideService(EnvironmentSigningKey, signingKey));
    const response = yield* cachedRelayClient.server
      .publishAgentActivity({
        params: { environmentId, threadId },
        payload: { state, proof },
      })
      .pipe(Effect.timeout("10 seconds"));
    unconfirmedWakes.delete(threadId);
    yield* Effect.logInfo("agent activity compatibility publish completed", {
      environmentId,
      threadId,
      ok: response.ok,
      deliveries: deliveryStats(response.deliveries),
    });
  });

  const wakeEnvironment = Effect.fnUntraced(function* (
    relayConfig: NonNullable<Effect.Success<typeof readRelayConfig>>,
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) {
    const connection = publishedRelayConfig;
    if (cachedRelayClient === undefined) {
      cachedRelayClient = yield* makeRelayClient(relayConfig);
    }
    const relayClient = cachedRelayClient;
    const proof = yield* makeWakeProof({
      relayIssuer: relayConfig.issuer,
      environmentId,
      jti: yield* random.uuidV4(),
    }).pipe(Effect.provideService(EnvironmentSigningKey, signingKey));

    const isOfficialCompatibilityProbe = officialRelayCompatibility;
    const wakeRequest = relayClient.server
      .wakeAgentActivity({ params: { environmentId }, payload: { proof } })
      .pipe(Effect.timeout("10 seconds"));
    const result = yield* (
      isOfficialCompatibilityProbe
        ? wakeRequest.pipe(Effect.provideService(HttpClient.TracerDisabledWhen, () => true))
        : wakeRequest
    ).pipe(Effect.result);
    if (connection !== publishedRelayConfig) return;
    if (result._tag === "Failure") {
      const status = unsupportedWakeStatus(result.failure);
      if (status === null) return yield* result.failure;
      const nextUnsupportedAttempts = unsupportedWakeAttempts + 1;
      const cooldownMs = Math.min(
        RELAY_AGENT_ACTIVITY_UNSUPPORTED_MAX_COOLDOWN_MS,
        RELAY_AGENT_ACTIVITY_UNSUPPORTED_COOLDOWN_MS * 2 ** (nextUnsupportedAttempts - 1),
      );
      yield* clearUnsupportedWake;
      unsupportedWakeAttempts = nextUnsupportedAttempts;
      // Custom relays must never silently downgrade from encrypted wake delivery.
      officialRelayCompatibility =
        status === 404 &&
        normalizeRelayIssuer(relayConfig.url) === "https://relay.t3.codes" &&
        normalizeRelayIssuer(relayConfig.issuer) === "https://relay.t3.codes";
      unsupportedWakeBlockedUntilNanos =
        (yield* Clock.monotonicTimeNanos) + BigInt(cooldownMs) * 1_000_000n;
      unsupportedWakeTimer = yield* Effect.sleep(cooldownMs).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            if (connection !== publishedRelayConfig) return Effect.void;
            unsupportedWakeBlockedUntilNanos = null;
            unsupportedWakeTimer = undefined;
            unsupportedWakeProbePending = true;
            return enqueueTopLevelPublish(threadId);
          }),
        ),
        Effect.forkIn(scope),
      );
      if (!officialRelayCompatibility) {
        unconfirmedWakes.clear();
        yield* cancelPublishRetries;
      }
      const logFields = {
        threadId,
        status,
        cooldownMs,
        officialRelayCompatibility,
      };
      yield* isOfficialCompatibilityProbe && officialRelayCompatibility
        ? Effect.logDebug(
            "agent activity wake endpoint still unavailable; backing off probe",
            logFields,
          )
        : Effect.logWarning(
            "agent activity wake endpoint unavailable; retrying after cooldown",
            logFields,
          );
      if (officialRelayCompatibility)
        yield* publishLegacyActivity(relayConfig, environmentId, threadId);
      return;
    }
    const response = result.success;
    yield* clearUnsupportedWake;
    unconfirmedWakes.delete(threadId);
    yield* Effect.logInfo("agent activity publish completed", {
      environmentId,
      threadId,
      ok: response.ok,
      deliveries: deliveryStats(response.deliveries),
    });
  });

  // Everything published or owed belongs to the link, so the next link must not replay it. This
  // never waits on a publish: unlink has to answer within the CLI's deadline. The rate limit is
  // the environment's, so its deadline stays.
  const forgetLink = Effect.suspend(() => {
    linkGeneration += 1;
    pendingRemovals.clear();
    pausedThreads.clear();
    return Effect.all(
      [
        cancelPublishRetries,
        resetPublishedConnection,
        secrets
          .remove(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET)
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("failed to clear pending agent activity removals", { error }),
            ),
          ),
      ],
      { discard: true },
    );
  }).pipe(Effect.uninterruptible, Effect.withSpan("AgentAwarenessRelay.forgetLink"));

  // Untraced: its sole caller wraps it in the AgentAwarenessRelay.publishThread span.
  const publishThreadUnsafe = Effect.fnUntraced(function* (threadId: ThreadId) {
    const publishAgentActivity = yield* readPublishAgentActivityEnabled;
    if (!publishAgentActivity) {
      yield* cancelPublishRetries;
      yield* resetPublishedConnection;
      yield* Effect.logDebug("agent activity publish skipped; publication disabled", {
        threadId,
      });
      return false;
    }
    const relayConfig = yield* readRelayConfig;
    if (!relayConfig) {
      yield* cancelPublishRetries;
      yield* resetPublishedConnection;
      yield* Effect.logDebug("agent activity publish skipped; relay link credentials unavailable", {
        threadId,
      });
      return false;
    }
    if (relayConfig.environmentCredential === rejectedEnvironmentCredential) {
      yield* cancelPublishRetries;
      yield* Effect.logDebug("agent activity publish skipped; relay rejected this link", {
        threadId,
      });
      return false;
    }
    yield* selectRelayConfig(relayConfig);
    const environmentId = yield* serverEnvironment.getEnvironmentId;

    // Returns whether the caller must keep this thread's retry: a deferred publish has not landed,
    // while a skipped or delivered one has nothing left to retry.
    const publishState = Effect.fn("relay.agent_activity.publish")(function* (input: {
      readonly projectId: string | null;
      readonly state: RelayAgentActivityState | null;
      readonly reason: string;
    }) {
      // A phone can fetch as soon as FCM accepts the wake, before the relay returns its response.
      if (input.state === null && activityInitialized) activityDetails.delete(threadId);
      else activityDetails.set(threadId, input.state);

      const nowNanos = yield* Clock.monotonicTimeNanos;
      // One transport failure is shared by every active thread; a short endpoint cooldown keeps each
      // of them from repeating the same DNS/HTTP attempt, and their own retries land the state after.
      // It precedes the compatibility-wake cooldown so a legacy publish cannot hit the network while
      // the relay transport is known to be down.
      if (transportBlockedUntilNanos !== null && nowNanos < transportBlockedUntilNanos) {
        yield* Effect.logDebug("agent activity publish deferred; relay transport cooling down", {
          environmentId,
          threadId,
          remainingMs: Number((transportBlockedUntilNanos - nowNanos) / 1_000_000n),
        });
        yield* schedulePublishRetry(
          threadId,
          Math.max(1, Math.ceil(Number(transportBlockedUntilNanos - nowNanos) / 1_000_000)),
        );
        return true;
      }
      if (
        unsupportedWakeBlockedUntilNanos !== null &&
        nowNanos < unsupportedWakeBlockedUntilNanos
      ) {
        if (officialRelayCompatibility) {
          yield* publishLegacyActivity(relayConfig, environmentId, threadId);
          return false;
        }
        yield* Effect.logDebug("agent activity wake skipped; endpoint in unsupported cooldown", {
          environmentId,
          threadId,
          remainingMs: Number((unsupportedWakeBlockedUntilNanos - nowNanos) / 1_000_000n),
        });
        return false;
      }

      yield* Effect.logInfo("publishing agent activity for thread", {
        environmentId,
        threadId,
        projectId: input.projectId,
        statePhase: input.state?.phase ?? null,
        hasState: input.state !== null,
        reason: input.reason,
      });

      unconfirmedWakes.add(threadId);
      yield* wakeEnvironment(relayConfig, environmentId, threadId);
      return false;
    });

    // Read only this thread; full shell reads would make each activity event scale with all threads.
    const threadShell = yield* readAwarenessThread(threadId);
    yield* trackSubagentRequest(threadId, threadShell);
    const publishedStateByThread = yield* Ref.get(publishedStateByThreadRef);
    const relayMayHoldRow =
      hasLivePublishedState(publishedStateByThread, threadId) || pendingRemovals.has(threadId);
    if (
      threadShell !== null &&
      (!isListedThreadLineage(threadShell.lineage) || isBotLaneThreadId(threadId))
    ) {
      boundedAdd(unlistedThreadIds, threadId, UNLISTED_THREAD_ID_LIMIT);
      // Subagents and side chats have no relay rows to clear; per-event tombstones would needlessly redeliver user aggregates.
      if (!relayMayHoldRow) return false;
    } else if (
      threadShell === null &&
      (unlistedThreadIds.has(threadId) ||
        isBotLaneThreadId(threadId) ||
        threadId.startsWith(DELEGATED_THREAD_ID_PREFIX)) &&
      !relayMayHoldRow
    ) {
      // A removed subagent leaves no relay row either, so its tombstone would only redeliver aggregates.
      return false;
    }
    const thread =
      threadShell === null || threadShell.archivedAt !== null
        ? Option.none<AgentAwarenessThread>()
        : Option.some(threadShell);
    const project = Option.isSome(thread)
      ? yield* projects.getById(thread.value.projectId)
      : Option.none<Project>();
    const snapshot = resolveAgentAwarenessRelayPublishSnapshot({
      environmentId,
      thread,
      project,
      pendingSubagentRequest: yield* currentSubagentRequestFor(threadId),
    });
    const publishIdentity = agentAwarenessPublishIdentity(snapshot.state, snapshot.subagentWait);
    if (
      (snapshot.state?.phase === "completed" || snapshot.state?.phase === "failed") &&
      !relayMayHoldRow
    ) {
      if (Option.isNone(thread) || !terminalWorkSinceStart(thread.value, startedAt)) return false;
    }
    const heartbeatDue =
      heartbeatDueByWorkingThread.get(threadId) === true &&
      isHeartbeatPhase(snapshot.state?.phase) &&
      publishedStateByThread.get(threadId) === publishIdentity;
    if (
      publishedStateByThread.get(threadId) === publishIdentity &&
      !unconfirmedWakes.has(threadId) &&
      !heartbeatDue &&
      // A held completion settled after an earlier clear still has to alert.
      !(snapshot.state === null && heldCompletions.has(threadId))
    ) {
      // Clear moot deadlines so later transient nulls cannot skip their deferral window.
      publishConfirmDeadlines.delete(threadId);
      heldCompletions.delete(threadId);
      yield* setPendingRemoval(threadId, false);
      yield* Effect.logDebug("agent activity publish skipped; projected state unchanged", {
        environmentId,
        threadId,
        reason: snapshot.reason,
      });
      return false;
    }

    // Confirm tombstones over live state to avoid removing active cards.
    // Confirm completion: a run can end moments before its continuation starts, and the relay
    // alerts on every move into completed.
    const requiresConfirmation = snapshot.state === null || snapshot.state?.phase === "completed";
    if (snapshot.state === null && relayMayHoldRow) yield* setPendingRemoval(threadId, true);
    if (requiresConfirmation) {
      if (snapshot.state?.phase === "completed") heldCompletions.add(threadId);
      const nowMs = (yield* DateTime.now).epochMilliseconds;
      const deadline = publishConfirmDeadlines.get(threadId);
      if (deadline === undefined) {
        publishConfirmDeadlines.set(threadId, nowMs + 5_000);
        yield* Effect.logInfo("agent activity publish deferred pending confirmation", {
          environmentId,
          threadId,
          reason: snapshot.reason,
          statePhase: snapshot.state?.phase ?? null,
          shell: describeThreadShellForAwareness(thread),
        });
        yield* schedulePublishConfirm(threadId);
        return false;
      }
      if (nowMs < deadline) {
        return false;
      }
      yield* Effect.logInfo("agent activity deferred publish confirmed", {
        environmentId,
        threadId,
        reason: snapshot.reason,
        statePhase: snapshot.state?.phase ?? null,
        shell: describeThreadShellForAwareness(thread),
      });
      // Settled during the hold, not resumed: alert the current completion, then clear the card
      // on a new window. Only settlement may hide it; queued or silent runs also project to null.
      const unsettled =
        snapshot.state === null &&
        heldCompletions.has(threadId) &&
        Option.isSome(thread) &&
        thread.value.settledOverride === "settled"
          ? resolveAgentAwarenessRelayPublishSnapshot({
              environmentId,
              thread: Option.some({ ...thread.value, settledOverride: null }),
              project,
              pendingSubagentRequest: null,
            })
          : null;
      if (unsettled?.state?.phase === "completed") {
        const completion = unsettled.state;
        const keepRetry = yield* publishState({
          projectId: unsettled.projectId,
          state: completion,
          reason: unsettled.reason,
        });
        if (keepRetry) return true;
        heldCompletions.delete(threadId);
        publishedWaitByThread.delete(threadId);
        publishConfirmDeadlines.set(threadId, nowMs + 5_000);
        yield* Ref.update(publishedStateByThreadRef, (publishedStates) =>
          new Map(publishedStates).set(threadId, agentAwarenessPublishIdentity(completion)),
        );
        yield* schedulePublishConfirm(threadId);
        return false;
      }
    } else {
      publishConfirmDeadlines.delete(threadId);
      heldCompletions.delete(threadId);
    }

    if (snapshot.reason === "thread-not-found") {
      yield* Effect.logDebug("publishing agent activity tombstone; thread not found", {
        environmentId,
        threadId,
      });
    } else if (snapshot.reason === "project-not-found") {
      yield* Effect.logDebug("publishing agent activity tombstone; project not found", {
        environmentId,
        threadId,
        projectId: snapshot.projectId,
      });
    }

    const childRequestId = snapshot.subagentWait?.requestId;
    const childAlert = childAlertByThread.get(threadId);
    const publishedWait = publishedWaitByThread.get(threadId);
    const projectedState =
      snapshot.state !== null &&
      childRequestId !== undefined &&
      childAlert?.requestId === childRequestId
        ? { ...snapshot.state, updatedAt: childAlert.updatedAt }
        : snapshot.state !== null &&
            publishedWait !== undefined &&
            publishedWait.identity === waitIdentity(snapshot.state, snapshot.subagentWait)
          ? { ...snapshot.state, updatedAt: publishedWait.updatedAt }
          : snapshot.state;
    // A fresh time makes the relay push again, which renews the activity's stale date.
    const state =
      heartbeatDue && projectedState !== null
        ? { ...projectedState, updatedAt: DateTime.formatIso(yield* DateTime.now) }
        : projectedState;
    const keepRetry = yield* publishState({
      projectId: snapshot.projectId,
      state,
      reason: snapshot.reason,
    });
    // A cooldown deferral recorded no identity, so its retry must publish this snapshot again.
    if (keepRetry) return true;
    if (state !== null && childRequestId !== undefined) {
      childAlertByThread.set(threadId, { requestId: childRequestId, updatedAt: state.updatedAt });
    }
    publishConfirmDeadlines.delete(threadId);
    heldCompletions.delete(threadId);
    if (isHeartbeatPhase(state?.phase)) {
      heartbeatDueByWorkingThread.set(threadId, false);
    } else {
      heartbeatDueByWorkingThread.delete(threadId);
    }
    if (state !== null && isWaitingPhase(state.phase)) {
      publishedWaitByThread.set(threadId, {
        identity: waitIdentity(state, snapshot.subagentWait),
        updatedAt: state.updatedAt,
      });
    } else {
      publishedWaitByThread.delete(threadId);
    }
    yield* Ref.update(publishedStateByThreadRef, (publishedStates) =>
      new Map(publishedStates).set(threadId, publishIdentity),
    );
    yield* setPendingRemoval(threadId, false);
    return false;
  });

  const readAwarenessThread = (threadId: ThreadId) =>
    threads
      .getAgentAwarenessSnapshot(threadId)
      .pipe(Effect.map((snapshot) => snapshot.threads[0] ?? null));

  // The subagent helpers below are untraced: they run per event inside
  // publishThreadUnsafe, whose span already covers them.
  const findTopLevelThreadId = Effect.fnUntraced(function* (child: AgentAwarenessThread) {
    const seen = new Set<ThreadId>([child.id]);
    let current: AgentAwarenessThread | null = child;
    while (
      current?.lineage.relationshipToParent === "subagent" ||
      current?.lineage.sideChat === true
    ) {
      const parentId: ThreadId | null = current.lineage.parentThreadId;
      if (parentId === null || seen.has(parentId)) return null;
      seen.add(parentId);
      current = yield* readAwarenessThread(parentId);
    }
    return current?.id ?? null;
  });

  const trackSubagentRequest = Effect.fnUntraced(function* (
    threadId: ThreadId,
    threadShell: AgentAwarenessThread | null,
  ) {
    const requestId = waitingUser(threadShell)?.id;
    const previous = subagentRequests.get(threadId);
    // An unchanged wait still republishes its parent: a relink catch-up reaches it only here.
    if (threadShell === null || requestId === undefined) {
      if (previous === undefined) return;
      subagentRequests.delete(threadId);
      yield* enqueueTopLevelPublish(previous.topLevelThreadId);
      return;
    }
    const topLevelThreadId =
      previous?.topLevelThreadId ?? (yield* findTopLevelThreadId(threadShell));
    if (topLevelThreadId === null) return;
    subagentRequests.set(threadId, { topLevelThreadId, requestId });
    yield* enqueueTopLevelPublish(topLevelThreadId);
  });

  // The map can miss a child's update while publishing is off or the relay is
  // unlinked, so each waiting child is re-read before its parent is published.
  const currentSubagentRequestFor = Effect.fnUntraced(function* (topLevelThreadId: ThreadId) {
    let pending: SubagentRequestAwareness | null = null;
    for (const [childId, entry] of subagentRequests) {
      if (entry.topLevelThreadId !== topLevelThreadId) continue;
      const child = yield* readAwarenessThread(childId);
      const wait = waitingUser(child);
      if (child === null || wait === null) {
        subagentRequests.delete(childId);
        continue;
      }
      if (wait.id !== entry.requestId)
        subagentRequests.set(childId, { ...entry, requestId: wait.id });
      // The newest wait is the one to announce.
      if (pending === null || DateTime.isGreaterThan(child.updatedAt, pending.updatedAt)) {
        pending = {
          requestId: wait.id,
          updatedAt: child.updatedAt,
          waitsForInput: wait.waitsForInput,
        };
      }
    }
    return pending;
  });

  const processThreadPublish = Effect.fnUntraced(function* (threadId: ThreadId) {
    const generation = linkGeneration;
    const retry = publishRetries.get(threadId);
    if (retry?.timer !== undefined) {
      const timer = retry.timer;
      retry.timer = undefined;
      yield* Fiber.interrupt(timer);
    }
    if (
      publishPausedUntilNanos !== null &&
      (yield* Clock.monotonicTimeNanos) < publishPausedUntilNanos
    ) {
      pausedThreads.add(threadId);
      return yield* cancelPublishRetry(threadId);
    }
    yield* publishThreadUnsafe(threadId).pipe(
      Effect.tap((keepRetry) =>
        Effect.gen(function* () {
          // The wake covers the entire environment, even when the last thread has since settled.
          // A publish deferred by a transport cooldown must not probe the wake endpoint.
          if (
            !keepRetry &&
            publishedRelayConfig !== undefined &&
            (unsupportedWakeProbePending ||
              (unsupportedWakeBlockedUntilNanos !== null &&
                (yield* Clock.monotonicTimeNanos) >= unsupportedWakeBlockedUntilNanos))
          ) {
            yield* wakeEnvironment(
              publishedRelayConfig,
              yield* serverEnvironment.getEnvironmentId,
              threadId,
            );
          }
          // A publish deferred by a transport cooldown keeps its scheduled retry.
          if (!keepRetry) yield* cancelPublishRetry(threadId);
        }),
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause) || generation !== linkGeneration) return Effect.void;
        return Effect.gen(function* () {
          const error = Cause.findErrorOption(cause);
          const rejectedCredential = publishedRelayConfig?.environmentCredential;
          if (
            rejectedCredential !== undefined &&
            Option.isSome(error) &&
            isRelayAuthInvalidError(error.value) &&
            error.value.reason === "not_authorized"
          ) {
            rejectedEnvironmentCredential = rejectedCredential;
            yield* Effect.logWarning(
              "T3 Connect rejected this environment's link; agent activity publishing stops until it is linked again",
            );
            yield* cancelPublishRetries;
            return;
          }
          if (Option.isSome(error) && isRelayPublishRateLimitedError(error.value)) {
            return yield* pausePublishing(threadId, error.value.retryAfterSeconds);
          }
          if (causeHasTransportFailure(cause)) {
            transportBlockedUntilNanos =
              (yield* Clock.monotonicTimeNanos) +
              BigInt(RELAY_AGENT_ACTIVITY_TRANSPORT_COOLDOWN_MS) * 1_000_000n;
          }
          yield* Effect.logWarning("agent activity publish failed", {
            threadId,
            cause: Cause.pretty(cause),
          });
          yield* schedulePublishRetry(threadId);
        });
      }),
      Effect.withSpan("AgentAwarenessRelay.publishThread", { attributes: routineSpan }),
    );
    // The link was forgotten while this publish ran, so what it recorded belongs to no link.
    if (generation !== linkGeneration) yield* forgetLink;
  });

  const worker = yield* makeAgentAwarenessPublishWorker(processThreadPublish);
  // While a failed publish waits out its backoff, its timer already publishes the newest snapshot;
  // restarting the worker from a stream event would keep the first backoff step from ever landing.
  const enqueueThreadPublish = (threadId: ThreadId) =>
    Effect.suspend(() =>
      publishRetries.get(threadId)?.timer === undefined ? worker.enqueue(threadId) : Effect.void,
    );
  enqueueTopLevelPublish = enqueueThreadPublish;
  // An explicit publish is user- or catch-up-driven, so it supersedes a pending backoff.
  const publishThread: AgentAwarenessRelay["Service"]["publishThread"] = (threadId) =>
    cancelPublishRetry(threadId).pipe(
      Effect.andThen(worker.enqueue(threadId)),
      Effect.andThen(worker.drain),
    );

  schedulePublishRetry = Effect.fnUntraced(function* (threadId: ThreadId, minDelayMs?: number) {
    const attempts = publishRetries.get(threadId)?.attempts ?? 0;
    const backoffMs =
      RELAY_AGENT_ACTIVITY_RETRY_DELAYS_MS[attempts] ?? RELAY_AGENT_ACTIVITY_STEADY_RETRY_DELAY_MS;
    // A publish deferred by a transport cooldown waits out the remaining cooldown, so it lands
    // once instead of waking mid-cooldown and deferring again.
    const delayMs = Math.max(backoffMs, minDelayMs ?? 0);
    if (attempts === RELAY_AGENT_ACTIVITY_RETRY_DELAYS_MS.length) {
      yield* Effect.logWarning(
        "agent activity publish retry budget exhausted; retrying every minute",
        {
          threadId,
        },
      );
    }
    const retry = {
      attempts: attempts + 1,
      timer: undefined as Fiber.Fiber<void> | undefined,
    };
    publishRetries.set(threadId, retry);
    const timer = yield* Effect.sleep(delayMs).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          if (publishRetries.get(threadId) !== retry) return Effect.void;
          retry.timer = undefined;
          return worker.enqueue(threadId);
        }),
      ),
      Effect.forkIn(scope),
    );
    if (publishRetries.get(threadId) !== retry) {
      yield* Fiber.interrupt(timer);
    } else {
      retry.timer = timer;
    }
  });

  const readActivitySnapshot = Effect.fn("AgentAwarenessRelay.readActivitySnapshot")(function* (
    completedAfterMs?: number,
  ) {
    const projectSnapshot = yield* projects.snapshot;
    // With a cutoff the store narrows to catch-up candidates and already includes live subagents;
    // without one this is the broad seed read, which still lists live children separately.
    const activitySnapshot =
      completedAfterMs === undefined
        ? yield* threads.getAgentAwarenessSnapshot()
        : yield* threads.getAgentAwarenessSnapshot(undefined, {
            completedAfter: DateTime.formatIso(DateTime.makeUnsafe(completedAfterMs)),
          });
    const liveChildren =
      completedAfterMs === undefined
        ? yield* Effect.forEach(
            (yield* threads.listActiveShellIndex()).filter(
              (thread) => thread.lineage.relationshipToParent === "subagent" && thread.mayBeLive,
            ),
            (thread) => readAwarenessThread(thread.id),
          )
        : [];
    return {
      projects: projectSnapshot.projects,
      threads: [...activitySnapshot.threads, ...liveChildren.filter((thread) => thread !== null)],
    };
  });

  const seedActivity = Effect.fn("AgentAwarenessRelay.seedActivity")(function* (
    environmentId: EnvironmentId,
    snapshot: Effect.Success<ReturnType<typeof readActivitySnapshot>>,
  ) {
    if (activityInitialized) return;
    const projectById = new Map(snapshot.projects.map((project) => [project.id, project]));
    const waits = new Map<ThreadId, SubagentRequestAwareness>();
    for (const child of snapshot.threads) {
      const wait = waitingUser(child);
      if (wait === null) continue;
      const parentId = yield* findTopLevelThreadId(child);
      if (parentId === null) continue;
      const prior = waits.get(parentId);
      if (!prior || DateTime.isGreaterThan(child.updatedAt, prior.updatedAt)) {
        waits.set(parentId, {
          requestId: wait.id,
          updatedAt: child.updatedAt,
          waitsForInput: wait.waitsForInput,
        });
      }
    }
    for (const thread of snapshot.threads) {
      if (activityDetails.has(thread.id) || thread.archivedAt !== null) continue;
      const { state } = resolveAgentAwarenessRelayPublishSnapshot({
        environmentId,
        thread: Option.some(thread),
        project: Option.fromUndefinedOr(projectById.get(thread.projectId)),
        pendingSubagentRequest: waits.get(thread.id) ?? null,
      });
      if (state !== null) activityDetails.set(thread.id, state);
    }
    activityInitialized = true;
  });

  const readActivity = Effect.fn("AgentAwarenessRelay.readActivity")(function* () {
    if (!(yield* readPublishAgentActivityEnabled)) {
      yield* activityBootstrap.withPermit(Effect.sync(clearActivityDetails));
      return [];
    }
    if (!activityInitialized) {
      yield* activityBootstrap.withPermit(
        Effect.gen(function* () {
          if (activityInitialized) return;
          yield* seedActivity(
            yield* serverEnvironment.getEnvironmentId,
            yield* readActivitySnapshot(),
          );
        }),
      );
    }
    const now = (yield* DateTime.now).epochMilliseconds;
    const current: RelayAgentActivityState[] = [];
    for (const [id, state] of activityDetails) {
      if (
        state === null ||
        ((state.phase === "completed" || state.phase === "failed") &&
          Date.parse(state.updatedAt) + TERMINAL_ACTIVITY_TTL_MS < now)
      ) {
        activityDetails.delete(id);
      } else {
        current.push(state);
      }
    }
    return current
      .sort(
        (a, b) =>
          activityPriority(a) - activityPriority(b) ||
          b.updatedAt.localeCompare(a.updatedAt) ||
          a.threadId.localeCompare(b.threadId),
      )
      .slice(0, 32);
  });

  const publishActiveThreadsUnsafe = Effect.gen(function* () {
    const relayUrl = yield* readSecretString(RELAY_URL_SECRET).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (!relayUrl) {
      yield* Effect.logDebug("agent activity snapshot skipped; relay link credentials unavailable");
      return "unlinked" as const;
    }
    const publishAgentActivity = yield* readPublishAgentActivityEnabled.pipe(
      Effect.orElseSucceed(() => false),
    );
    if (!publishAgentActivity) {
      yield* activityBootstrap.withPermit(Effect.sync(clearActivityDetails));
      yield* Effect.logDebug("agent activity snapshot skipped; publication disabled");
      return "disabled" as const;
    }
    const relayConfig = yield* readRelayConfig.pipe(Effect.orElseSucceed(() => null));
    if (!relayConfig) {
      yield* Effect.logDebug("agent activity snapshot skipped; relay link credentials unavailable");
      return "unlinked" as const;
    }
    const environmentId = yield* serverEnvironment.getEnvironmentId;
    yield* selectRelayConfig(relayConfig);
    const snapshot = yield* readActivitySnapshot(startedAt);
    yield* activityBootstrap.withPermit(seedActivity(environmentId, snapshot));
    const activeThreadIds = new Set([
      ...resolveAgentAwarenessRelayActiveThreadIds({
        environmentId,
        startedAt,
        ...snapshot,
      }),
      ...pendingRemovals,
    ]);
    if (activeThreadIds.size === 0) {
      yield* Effect.logDebug("agent activity snapshot has no publishable threads");
      return "published" as const;
    }
    yield* Effect.logInfo("publishing active agent activity snapshot", {
      count: activeThreadIds.size,
    });
    yield* Effect.forEach(activeThreadIds, enqueueThreadPublish, { discard: true });
    yield* worker.drain;
    return "published" as const;
  });

  // Many environments never link, so while unlinked the retry backs off from 5
  // s to 60 s. A linked environment keeps the 5 s retry, because `t3 connect
  // publish` can turn publishing on from another process. Keep this untraced:
  // an unlinked environment can retry for the lifetime of the process.
  const publishActiveThreadsWhenConfigured = Effect.fnUntraced(function* (
    logEnabledWhenReady: boolean,
  ) {
    let unlinkedRetryDelayMs = 5_000;
    while (true) {
      const result = yield* catchUpIdle.close.pipe(
        Effect.andThen(publishActiveThreadsUnsafe),
        Effect.orElseSucceed(() => "failed" as const),
        Effect.tap((outcome) => {
          if (outcome !== "published" || !logEnabledWhenReady) return Effect.void;
          return readRelayConfig.pipe(
            Effect.orElseSucceed(() => null),
            Effect.flatMap((relayConfig) =>
              Effect.logInfo("agent activity publishing enabled after link reconciliation", {
                relayUrl: relayConfig?.url,
              }),
            ),
          );
        }),
        Effect.ensuring(catchUpIdle.open),
      );
      if (result === "published") {
        logEnabledWhenReady = false;
        unlinkedRetryDelayMs = 5_000;
        yield* Queue.take(catchUpRequests);
        continue;
      }
      const retryDelayMs = result === "unlinked" ? unlinkedRetryDelayMs : 5_000;
      yield* Effect.race(Effect.sleep(retryDelayMs), Queue.take(catchUpRequests));
      if (result === "unlinked") {
        unlinkedRetryDelayMs = Math.min(unlinkedRetryDelayMs * 2, 60_000);
      }
    }
  });

  schedulePublishConfirm = (threadId) => {
    const generation = linkGeneration;
    return Effect.forkIn(
      Effect.sleep("5 seconds").pipe(
        Effect.andThen(
          Effect.suspend(() =>
            generation === linkGeneration ? worker.enqueue(threadId) : Effect.void,
          ),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("deferred agent activity confirmation failed", {
            threadId,
            cause: Cause.pretty(cause),
          }),
        ),
      ),
      scope,
    ).pipe(Effect.asVoid);
  };

  const start: AgentAwarenessRelay["Service"]["start"] = Effect.fn("AgentAwarenessRelay.start")(
    function* () {
      const [relayConfig, publishEnabled] = yield* Effect.all([
        readRelayConfig.pipe(Effect.orElseSucceed(() => null)),
        readPublishAgentActivityEnabled.pipe(Effect.orElseSucceed(() => false)),
      ]);
      const startupState = resolveAgentActivityPublishingStartupState({
        relayConfigured: relayConfig !== null,
        publishEnabled,
      });
      switch (startupState) {
        case "waiting-for-link":
          yield* Effect.logInfo(
            "agent activity publishing standby; waiting for T3 Connect link reconciliation",
          );
          break;
        case "disabled":
          yield* Effect.logInfo("agent activity publishing disabled by T3 Connect configuration");
          break;
        case "enabled":
          yield* Effect.logInfo("agent activity publishing enabled", {
            relayUrl: relayConfig?.url,
          });
          break;
      }
      yield* forkParked(
        Effect.sleep("1 second").pipe(
          Effect.andThen(publishActiveThreadsWhenConfigured(startupState !== "enabled")),
        ),
      );
      yield* forkParked(
        Effect.forever(
          Effect.sleep(RELAY_AGENT_ACTIVITY_HEARTBEAT_INTERVAL_MS).pipe(
            Effect.andThen(
              Effect.suspend(() => {
                // Marked before any enqueue yields, so a thread that finishes meanwhile stays gone.
                const threadIds = [...heartbeatDueByWorkingThread.keys()];
                for (const threadId of threadIds) heartbeatDueByWorkingThread.set(threadId, true);
                return Effect.forEach(
                  [...threadIds, ...publishedWaitByThread.keys()],
                  enqueueThreadPublish,
                  {
                    discard: true,
                  },
                );
              }),
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning("agent activity heartbeat sweep failed", {
                cause: Cause.pretty(cause),
              }),
            ),
          ),
        ),
      );
      const isForegroundItem = makeForegroundWorkTracker();
      yield* forkParked(
        Stream.runForEach(threads.streamDomainEvents, (event) => {
          const threadId = eventThreadId(event);
          if (!shouldPublishAgentAwarenessEvent(event, isForegroundItem(event))) {
            return Effect.void;
          }
          if (threadId.startsWith(DELEGATED_THREAD_ID_PREFIX)) {
            boundedAdd(unlistedThreadIds, threadId, UNLISTED_THREAD_ID_LIMIT);
          }
          return Effect.logDebug("agent activity publishing queued thread publish", {
            eventType: event.type,
            threadId,
          }).pipe(Effect.andThen(enqueueThreadPublish(threadId)));
        }),
      );
    },
  );

  return AgentAwarenessRelay.of({
    publishThread,
    readActivity,
    drain: catchUpIdle.await.pipe(Effect.andThen(worker.drain)),
    requestCatchUp: Effect.fn("AgentAwarenessRelay.requestCatchUp")(function () {
      return Queue.offer(catchUpRequests, undefined).pipe(Effect.asVoid);
    }),
    forgetLink,
    start,
  });
});

/** @public */
export const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  return yield* makeWithSource({ threads, projects });
});

export const layer = Layer.effect(AgentAwarenessRelay, make);
