import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import {
  isListedThreadLineage,
  type EnvironmentId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  type Project,
  type RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import {
  RelayApi,
  type RelayAgentActivityPublishProofPayload,
  type RelayAgentActivityState,
} from "@t3tools/contracts/relay";
import {
  type SubagentRequestAwareness,
  projectThreadAwarenessV2,
  subagentAwaitsUser,
  turnItemCanChangeUserWait,
} from "@t3tools/shared/agentAwareness";
import { turnItemUpdateCanEndBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import { normalizeRelayIssuer, RELAY_ACTIVITY_PUBLISH_TYP } from "@t3tools/shared/relayJwt";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  CLOUD_LINKED_USER_ID,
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
import * as TeamService from "../team/TeamService.ts";
import { ignoreSharedRelaySnooze } from "../team/threadSnooze.ts";

export class AgentAwarenessRelay extends Context.Service<
  AgentAwarenessRelay,
  {
    readonly publishThread: (threadId: ThreadId) => Effect.Effect<void>;
    readonly drain: Effect.Effect<void>;
    readonly requestCatchUp: () => Effect.Effect<void>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/relay/AgentAwarenessRelay") {}

function eventThreadId(event: OrchestrationV2DomainEvent): ThreadId {
  return event.threadId;
}

function isTurnItemPayload(
  payload: unknown,
): payload is Pick<OrchestrationV2TurnItem, "type" | "status"> {
  return (
    typeof payload === "object" && payload !== null && "type" in payload && "status" in payload
  );
}

function shouldPublishAgentAwarenessEvent(
  event: Pick<OrchestrationV2DomainEvent, "type"> & { readonly payload?: unknown },
): boolean {
  if (
    event.type === "thread.created" &&
    typeof event.payload === "object" &&
    event.payload !== null &&
    "historyOrigin" in event.payload &&
    event.payload.historyOrigin === "v1_import"
  ) {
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
    case "turn-item.updated":
      return (
        isTurnItemPayload(event.payload) &&
        (turnItemUpdateCanEndBackgroundWork(event.payload) ||
          turnItemCanChangeUserWait(event.payload))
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

const RELAY_AGENT_ACTIVITY_DETAIL_MAX_LENGTH = 160;
const REDACTED_RELAY_AGENT_FAILURE_DETAIL = "The agent run failed.";
const RELAY_AGENT_ACTIVITY_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000] as const;
// Nothing else re-queues a thread when the network returns, so a lost terminal state is retried until it lands.
const RELAY_AGENT_ACTIVITY_STEADY_RETRY_DELAY_MS = 60_000;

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
  return detail ? { ...rest, detail } : rest;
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

const makePublishProof = Effect.fn("makePublishProof")(function* (input: {
  readonly relayIssuer: string;
  readonly environmentId: string;
  readonly threadId: ThreadId;
  readonly state: RelayAgentActivityState | null;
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
    environmentId: input.environmentId as RelayAgentActivityPublishProofPayload["environmentId"],
    threadId: input.threadId,
    state: input.state,
  } satisfies RelayAgentActivityPublishProofPayload;
  const signingKey = yield* EnvironmentSigningKey;
  return yield* signingKey.sign({ typ: RELAY_ACTIVITY_PUBLISH_TYP, payload });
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
  readonly requestId: RuntimeRequestId;
}

interface SubagentAlert {
  readonly requestId: RuntimeRequestId;
  readonly updatedAt: string;
}

const waitingApprovalId = (thread: AgentAwarenessThread | null) =>
  thread !== null && thread.archivedAt === null && subagentAwaitsUser(thread)
    ? thread.pendingRuntimeRequest?.id
    : undefined;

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
      if (subagentAwaitsUser(thread)) return true;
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

/** @public */
export const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const random = yield* SecureRandom.SecureRandom;
  const signingKey = yield* EnvironmentSigningKey;
  const teamService = yield* Effect.serviceOption(TeamService.TeamService);
  const scope = yield* Effect.scope;
  const startedAt = (yield* DateTime.now).epochMilliseconds;
  const catchUpRequests = yield* Queue.dropping<void>(1);
  const publishedStateByThreadRef = yield* Ref.make(new Map<ThreadId, string>());
  // Android keys alerts by phase and time, so a child's unchanged request keeps
  // its first alert time through parent renames, relinks and the parent's own requests.
  const childAlertByThread = new Map<ThreadId, SubagentAlert>();
  const subagentRequests = new Map<ThreadId, SubagentRequest>();

  const readSecretString = (name: string) =>
    secrets
      .get(name)
      .pipe(
        Effect.map((bytes) =>
          Option.isSome(bytes) ? new TextDecoder().decode(bytes.value) : null,
        ),
      );

  const readRelayConfig = Effect.gen(function* () {
    const [url, issuer, environmentCredential, cloudUserId] = yield* Effect.all([
      readSecretString(RELAY_URL_SECRET),
      readSecretString(RELAY_ISSUER_SECRET),
      readSecretString(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
      readSecretString(CLOUD_LINKED_USER_ID),
    ]);
    return url && environmentCredential
      ? { url, issuer: issuer ?? url, environmentCredential, cloudUserId }
      : null;
  });

  const readPublishAgentActivityEnabled = readSecretString(PUBLISH_AGENT_ACTIVITY_SECRET).pipe(
    Effect.map(isAgentActivityPublishingEnabledValue),
  );

  const makeRelayClient = (relayConfig: {
    readonly url: string;
    readonly environmentCredential: string;
  }) =>
    HttpApiClient.make(RelayApi, {
      baseUrl: relayConfig.url,
      transformClient: relayEnvironmentClient(relayConfig.environmentCredential),
    }).pipe(Effect.provide(FetchHttpClient.layer));

  let cachedRelayClient: Effect.Success<ReturnType<typeof makeRelayClient>> | undefined;
  let publishedRelayConfig: NonNullable<Effect.Success<typeof readRelayConfig>> | undefined;

  // Confirm through the same worker so tombstones cannot race live updates; recovery clears the deadline.
  const publishConfirmDeadlines = new Map<ThreadId, number>();
  // Threads whose confirmation holds a completion, so a thread that settles during the hold still alerts.
  const heldCompletions = new Set<ThreadId>();
  const publishLock = yield* Semaphore.make(1);
  const withPublishLock = publishLock.withPermits(1);
  // Match upstream FCM's 5-minute max job age so delayed async consumers never see a stale row.
  const QUEUED_MESSAGE_RELAY_ROW_TTL_MS = 5 * 60_000;
  // Upstream relay aggregates hold at most 5 rows; cap synthetic rows at 2 and further shrink
  // capacity when real attention rows are live so approvals are never evicted.
  const RELAY_MAX_AGGREGATE_ROWS = 5;
  const MAX_ACTIVE_QUEUED_RELAY_ROWS = 2;
  const MAX_QUEUED_CLEANUP_RETRY_WINDOW_MS = 24 * 60 * 60_000;
  const livePublishedPhaseByThread = new Map<ThreadId, RelayAgentActivityState["phase"]>();
  let livePhaseRelayIdentity: { readonly url: string; readonly issuer: string } | undefined;
  interface ActiveQueuedRelayRow {
    readonly parentThreadId: ThreadId;
    readonly recipientMemberIds: Extract<
      TeamService.TeamNotificationTriggerEvent,
      { readonly type: "queuedMessage" }
    >["recipientMemberIds"];
    readonly relayUrl: string;
    readonly relayIssuer: string;
    readonly publishedAtMs: number;
    attempts: number;
    flushing: boolean;
    timer: Fiber.Fiber<void> | undefined;
  }
  const activeQueuedRelayRows = new Map<ThreadId, ActiveQueuedRelayRow>();
  let enqueueQueuedCleanup: (notificationThreadId: ThreadId) => Effect.Effect<void> = () =>
    Effect.void;
  const countLiveRealAttentionRows = () => {
    let count = 0;
    for (const phase of livePublishedPhaseByThread.values()) {
      if (phase === "waiting_for_approval" || phase === "waiting_for_input") {
        count += 1;
      }
    }
    return count;
  };
  const cancelQueuedCleanupTimer = Effect.fnUntraced(function* (notificationThreadId: ThreadId) {
    const entry = activeQueuedRelayRows.get(notificationThreadId);
    if (entry?.timer !== undefined) {
      const timer = entry.timer;
      entry.timer = undefined;
      yield* Fiber.interrupt(timer);
    }
  });
  const startQueuedRowFlush = Effect.fnUntraced(function* (notificationThreadId: ThreadId) {
    const entry = activeQueuedRelayRows.get(notificationThreadId);
    if (entry === undefined || entry.flushing) return;
    entry.flushing = true;
    yield* cancelQueuedCleanupTimer(notificationThreadId);
    yield* enqueueQueuedCleanup(notificationThreadId);
  });
  const trimQueuedRowsToAggregateBudget = Effect.fnUntraced(function* (
    projectedRealAttentionCount: number,
  ) {
    const budget = Math.min(
      MAX_ACTIVE_QUEUED_RELAY_ROWS,
      Math.max(0, RELAY_MAX_AGGREGATE_ROWS - projectedRealAttentionCount),
    );
    const nonFlushingIds = [...activeQueuedRelayRows.entries()]
      .filter(([, entry]) => !entry.flushing)
      .map(([id]) => id);
    const excess = nonFlushingIds.length - budget;
    for (let i = 0; i < excess; i += 1) {
      yield* startQueuedRowFlush(nonFlushingIds[i]!);
    }
  });
  const flushQueuedMessageRowsForParent = Effect.fnUntraced(function* (parentThreadId: ThreadId) {
    const matching = [...activeQueuedRelayRows.entries()]
      .filter(([, entry]) => entry.parentThreadId === parentThreadId)
      .map(([notificationThreadId]) => notificationThreadId);
    for (const notificationThreadId of matching) {
      yield* startQueuedRowFlush(notificationThreadId);
    }
  });
  const flushAllQueuedMessageRows = Effect.suspend(() =>
    Effect.forEach([...activeQueuedRelayRows.keys()], startQueuedRowFlush, { discard: true }),
  );
  const pruneQueuedMessageCleanups = Effect.fnUntraced(function* (
    preserveRelay?: { readonly url: string; readonly issuer: string } | "all",
  ) {
    if (preserveRelay === "all") return;
    const timers: Array<Fiber.Fiber<void>> = [];
    for (const [notificationThreadId, entry] of activeQueuedRelayRows.entries()) {
      if (
        preserveRelay !== undefined &&
        entry.relayUrl === preserveRelay.url &&
        entry.relayIssuer === preserveRelay.issuer
      ) {
        continue;
      }
      if (entry.timer !== undefined) timers.push(entry.timer);
      activeQueuedRelayRows.delete(notificationThreadId);
    }
    yield* Effect.forEach(timers, (timer) => Fiber.interrupt(timer), { discard: true });
  });
  const MAX_PUBLISHED_QUEUED_RUN_IDS = 1_000;
  const publishedQueuedRunIds = new Set<string>();
  const rememberPublishedQueuedRunId = (queuedRunId: string) => {
    publishedQueuedRunIds.delete(queuedRunId);
    publishedQueuedRunIds.add(queuedRunId);
    while (publishedQueuedRunIds.size > MAX_PUBLISHED_QUEUED_RUN_IDS) {
      const oldest = publishedQueuedRunIds.values().next().value;
      if (oldest === undefined) break;
      publishedQueuedRunIds.delete(oldest);
    }
  };
  let schedulePublishConfirm: (threadId: ThreadId) => Effect.Effect<void> = () => Effect.void;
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
  let schedulePublishRetry: (threadId: ThreadId) => Effect.Effect<void> = () => Effect.void;
  let enqueueTopLevelPublish: (threadId: ThreadId) => Effect.Effect<void> = () => Effect.void;
  const resetPublishedConnection = Effect.fn("resetPublishedConnection")(function* (options?: {
    readonly preserveRelay?: { readonly url: string; readonly issuer: string } | "all";
  }) {
    const activeRelayIdentity = publishedRelayConfig ?? livePhaseRelayIdentity;
    const sameRelayRefresh =
      options?.preserveRelay === "all" ||
      (options?.preserveRelay !== undefined &&
        activeRelayIdentity?.url === options.preserveRelay.url &&
        activeRelayIdentity?.issuer === options.preserveRelay.issuer);
    yield* pruneQueuedMessageCleanups(options?.preserveRelay);
    publishedRelayConfig = undefined;
    cachedRelayClient = undefined;
    publishConfirmDeadlines.clear();
    heldCompletions.clear();
    // Preserve live attention phase counts across same-relay credential refresh or temporary
    // disable/re-enable because real rows remain live on the relay until overwritten or tombstoned.
    if (!sameRelayRefresh) {
      livePublishedPhaseByThread.clear();
      livePhaseRelayIdentity = undefined;
    }
    yield* Ref.set(publishedStateByThreadRef, new Map());
  });

  const publishThreadUnsafe = Effect.fn("publishThreadUnsafe")(function* (threadId: ThreadId) {
    const publishAgentActivity = yield* readPublishAgentActivityEnabled;
    if (!publishAgentActivity) {
      yield* cancelPublishRetries;
      yield* flushAllQueuedMessageRows;
      yield* resetPublishedConnection({ preserveRelay: "all" });
      yield* Effect.logDebug("agent activity publish skipped; publication disabled", {
        threadId,
      });
      return;
    }
    const relayConfig = yield* readRelayConfig;
    if (!relayConfig) {
      yield* cancelPublishRetries;
      yield* resetPublishedConnection();
      yield* Effect.logDebug("agent activity publish skipped; relay link credentials unavailable", {
        threadId,
      });
      return;
    }
    if (
      publishedRelayConfig?.url !== relayConfig.url ||
      publishedRelayConfig.issuer !== relayConfig.issuer ||
      publishedRelayConfig.environmentCredential !== relayConfig.environmentCredential
    ) {
      yield* resetPublishedConnection({
        preserveRelay: { url: relayConfig.url, issuer: relayConfig.issuer },
      });
      publishedRelayConfig = relayConfig;
      livePhaseRelayIdentity = { url: relayConfig.url, issuer: relayConfig.issuer };
    }
    const environmentId = yield* serverEnvironment.getEnvironmentId;

    const publishState = Effect.fn("relay.agent_activity.publish")(function* (input: {
      readonly projectId: string | null;
      readonly state: RelayAgentActivityState | null;
      readonly reason: string;
    }) {
      if (cachedRelayClient === undefined) {
        cachedRelayClient = yield* makeRelayClient(relayConfig);
      }
      const relayClient = cachedRelayClient;
      const proof = yield* makePublishProof({
        relayIssuer: relayConfig.issuer,
        environmentId,
        threadId,
        state: input.state,
        jti: yield* random.uuidV4(),
      }).pipe(Effect.provideService(EnvironmentSigningKey, signingKey));

      yield* Effect.logInfo("publishing agent activity for thread", {
        environmentId,
        threadId,
        projectId: input.projectId,
        statePhase: input.state?.phase ?? null,
        hasState: input.state !== null,
        reason: input.reason,
      });

      const response = yield* relayClient.server
        .publishAgentActivity({
          params: {
            environmentId,
            threadId,
          },
          payload: {
            state: input.state,
            proof,
          },
        })
        .pipe(Effect.timeout("10 seconds"));

      yield* Effect.logInfo("agent activity publish completed", {
        environmentId,
        threadId,
        ok: response.ok,
        deliveries: deliveryStats(response.deliveries),
      });
    });

    // Read only this thread; full shell reads would make each activity event scale with all threads.
    const threadShell = yield* readAwarenessThread(threadId);
    yield* trackSubagentRequest(threadId, threadShell);
    if (
      threadShell !== null &&
      !isListedThreadLineage(threadShell.lineage) &&
      !hasLivePublishedState(yield* Ref.get(publishedStateByThreadRef), threadId)
    ) {
      // Subagents and side chats have no relay rows to clear; per-event tombstones would needlessly redeliver user aggregates.
      return;
    }
    const thread =
      threadShell === null || threadShell.archivedAt !== null
        ? Option.none<AgentAwarenessThread>()
        : Option.some(threadShell);
    const project = Option.isSome(thread)
      ? yield* projects.getById(thread.value.projectId)
      : Option.none<Project>();
    const rawSnapshot = resolveAgentAwarenessRelayPublishSnapshot({
      environmentId,
      thread: yield* ignoreSharedRelaySnooze(teamService, thread),
      project,
      pendingSubagentRequest: yield* currentSubagentRequestFor(threadId),
    });
    const publishedStateByThread = yield* Ref.get(publishedStateByThreadRef);
    const shouldCheckTeamRelayGate =
      Option.isSome(teamService) &&
      Option.isSome(thread) &&
      (rawSnapshot.state !== null || heldCompletions.has(threadId));
    const relayNotificationAllowed = shouldCheckTeamRelayGate
      ? yield* teamService.value.shouldPublishRelayNotificationForThread({
          threadId,
          ...(thread.value.latestRunId !== null ? { turnId: thread.value.latestRunId } : {}),
          cloudUserId: relayConfig.cloudUserId,
        })
      : true;
    if (Option.isNone(thread)) {
      yield* flushQueuedMessageRowsForParent(threadId);
    } else if (
      Option.isSome(teamService) &&
      typeof teamService.value.shouldPublishRelayQueuedMessageNotification === "function"
    ) {
      // Re-check active queued-message rows independently of shouldPublishRelayNotificationForThread
      // so queued runs updating latestRunId never self-tombstone an active turn author's alert,
      // while view revocation, member suspension, or relay rebinding flushes even settled threads.
      const activeRowsForThread = [...activeQueuedRelayRows.entries()].filter(
        ([, entry]) => entry.parentThreadId === threadId,
      );
      for (const [notificationThreadId, entry] of activeRowsForThread) {
        const stillAllowed = yield* teamService.value.shouldPublishRelayQueuedMessageNotification({
          threadId,
          recipientMemberIds: entry.recipientMemberIds,
          cloudUserId: relayConfig.cloudUserId,
        });
        if (!stillAllowed) {
          yield* startQueuedRowFlush(notificationThreadId);
        }
      }
    }
    if (!relayNotificationAllowed) {
      heldCompletions.delete(threadId);
      if (!hasLivePublishedState(publishedStateByThread, threadId)) {
        publishConfirmDeadlines.delete(threadId);
        return;
      }
    }
    const snapshot = relayNotificationAllowed
      ? rawSnapshot
      : { ...rawSnapshot, state: null, subagentWait: null };
    const prefixedSnapshotState =
      Option.isSome(teamService) &&
      snapshot.state !== null &&
      typeof teamService.value.formatUpstreamCompatThreadTitle === "function"
        ? {
            ...snapshot.state,
            threadTitle: yield* teamService.value.formatUpstreamCompatThreadTitle(
              threadId,
              snapshot.state.threadTitle,
            ),
          }
        : snapshot.state;
    const effectiveSnapshot =
      prefixedSnapshotState === snapshot.state
        ? snapshot
        : { ...snapshot, state: prefixedSnapshotState };
    const publishIdentity = agentAwarenessPublishIdentity(
      effectiveSnapshot.state,
      effectiveSnapshot.subagentWait,
    );
    if (
      (effectiveSnapshot.state?.phase === "completed" ||
        effectiveSnapshot.state?.phase === "failed") &&
      !hasLivePublishedState(publishedStateByThread, threadId)
    ) {
      if (Option.isNone(thread) || !terminalWorkSinceStart(thread.value, startedAt)) return;
    }
    if (
      publishedStateByThread.get(threadId) === publishIdentity &&
      // A held completion settled after an earlier clear still has to alert.
      !(effectiveSnapshot.state === null && heldCompletions.has(threadId))
    ) {
      // Clear moot deadlines so later transient nulls cannot skip their deferral window.
      publishConfirmDeadlines.delete(threadId);
      heldCompletions.delete(threadId);
      yield* Effect.logDebug("agent activity publish skipped; projected state unchanged", {
        environmentId,
        threadId,
        reason: effectiveSnapshot.reason,
      });
      return;
    }

    // Confirm tombstones over live state to avoid removing active cards.
    // Confirm completion: a run can end moments before its continuation starts, and the relay
    // alerts on every move into completed.
    const requiresConfirmation =
      effectiveSnapshot.state === null || effectiveSnapshot.state?.phase === "completed";
    if (requiresConfirmation) {
      if (effectiveSnapshot.state?.phase === "completed") heldCompletions.add(threadId);
      const nowMs = (yield* DateTime.now).epochMilliseconds;
      const deadline = publishConfirmDeadlines.get(threadId);
      if (deadline === undefined) {
        publishConfirmDeadlines.set(threadId, nowMs + 5_000);
        yield* Effect.logInfo("agent activity publish deferred pending confirmation", {
          environmentId,
          threadId,
          reason: effectiveSnapshot.reason,
          statePhase: effectiveSnapshot.state?.phase ?? null,
          shell: describeThreadShellForAwareness(thread),
        });
        yield* schedulePublishConfirm(threadId);
        return;
      }
      if (nowMs < deadline) {
        return;
      }
      yield* Effect.logInfo("agent activity deferred publish confirmed", {
        environmentId,
        threadId,
        reason: effectiveSnapshot.reason,
        statePhase: effectiveSnapshot.state?.phase ?? null,
        shell: describeThreadShellForAwareness(thread),
      });
      // Settled during the hold, not resumed: alert the current completion, then clear the card
      // on a new window. Only settlement may hide it; queued or silent runs also project to null.
      const unsettled =
        relayNotificationAllowed &&
        effectiveSnapshot.state === null &&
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
        const completion =
          Option.isSome(teamService) &&
          typeof teamService.value.formatUpstreamCompatThreadTitle === "function"
            ? {
                ...unsettled.state,
                threadTitle: yield* teamService.value.formatUpstreamCompatThreadTitle(
                  threadId,
                  unsettled.state.threadTitle,
                ),
              }
            : unsettled.state;
        yield* publishState({
          projectId: unsettled.projectId,
          state: completion,
          reason: unsettled.reason,
        }).pipe(withRelayClientTracing);
        heldCompletions.delete(threadId);
        publishConfirmDeadlines.set(threadId, nowMs + 5_000);
        livePublishedPhaseByThread.set(threadId, completion.phase);
        yield* Ref.update(publishedStateByThreadRef, (publishedStates) =>
          new Map(publishedStates).set(threadId, agentAwarenessPublishIdentity(completion)),
        );
        yield* schedulePublishConfirm(threadId);
        return;
      }
    } else {
      publishConfirmDeadlines.delete(threadId);
      heldCompletions.delete(threadId);
    }

    if (effectiveSnapshot.reason === "thread-not-found") {
      yield* Effect.logDebug("publishing agent activity tombstone; thread not found", {
        environmentId,
        threadId,
      });
    } else if (effectiveSnapshot.reason === "project-not-found") {
      yield* Effect.logDebug("publishing agent activity tombstone; project not found", {
        environmentId,
        threadId,
        projectId: effectiveSnapshot.projectId,
      });
    }

    const childRequestId = effectiveSnapshot.subagentWait?.requestId;
    const childAlert = childAlertByThread.get(threadId);
    const state =
      effectiveSnapshot.state !== null &&
      childRequestId !== undefined &&
      childAlert?.requestId === childRequestId
        ? { ...effectiveSnapshot.state, updatedAt: childAlert.updatedAt }
        : effectiveSnapshot.state;
    yield* publishState({
      projectId: effectiveSnapshot.projectId,
      state,
      reason: effectiveSnapshot.reason,
    }).pipe(withRelayClientTracing);
    if (state !== null && childRequestId !== undefined) {
      childAlertByThread.set(threadId, { requestId: childRequestId, updatedAt: state.updatedAt });
    }
    publishConfirmDeadlines.delete(threadId);
    heldCompletions.delete(threadId);
    if (state === null) livePublishedPhaseByThread.delete(threadId);
    else livePublishedPhaseByThread.set(threadId, state.phase);
    if (state?.phase === "waiting_for_approval" || state?.phase === "waiting_for_input") {
      yield* trimQueuedRowsToAggregateBudget(countLiveRealAttentionRows());
    }
    yield* Ref.update(publishedStateByThreadRef, (publishedStates) =>
      new Map(publishedStates).set(threadId, publishIdentity),
    );
  });

  const publishQueuedRowTombstoneUnsafe = Effect.fn("publishQueuedRowTombstoneUnsafe")(function* (
    notificationThreadId: ThreadId,
    expected: Pick<ActiveQueuedRelayRow, "relayUrl" | "relayIssuer">,
  ) {
    const relayConfig = yield* readRelayConfig;
    if (
      !relayConfig ||
      relayConfig.url !== expected.relayUrl ||
      relayConfig.issuer !== expected.relayIssuer
    ) {
      return;
    }
    if (
      publishedRelayConfig?.url !== relayConfig.url ||
      publishedRelayConfig.issuer !== relayConfig.issuer ||
      publishedRelayConfig.environmentCredential !== relayConfig.environmentCredential
    ) {
      yield* resetPublishedConnection({
        preserveRelay: { url: relayConfig.url, issuer: relayConfig.issuer },
      });
      publishedRelayConfig = relayConfig;
      livePhaseRelayIdentity = { url: relayConfig.url, issuer: relayConfig.issuer };
    }
    const environmentId = yield* serverEnvironment.getEnvironmentId;
    if (cachedRelayClient === undefined) {
      cachedRelayClient = yield* makeRelayClient(relayConfig);
    }
    const relayClient = cachedRelayClient;
    const proof = yield* makePublishProof({
      relayIssuer: relayConfig.issuer,
      environmentId,
      threadId: notificationThreadId,
      state: null,
      jti: yield* random.uuidV4(),
    }).pipe(Effect.provideService(EnvironmentSigningKey, signingKey));
    yield* relayClient.server
      .publishAgentActivity({
        params: {
          environmentId,
          threadId: notificationThreadId,
        },
        payload: { state: null, proof },
      })
      .pipe(Effect.timeout("10 seconds"), withRelayClientTracing);
  });

  const scheduleQueuedCleanupTimer = Effect.fnUntraced(function* (
    notificationThreadId: ThreadId,
    delayMs: number,
  ) {
    const entry = activeQueuedRelayRows.get(notificationThreadId);
    if (entry === undefined) return;
    if (entry.timer !== undefined) {
      const previous = entry.timer;
      entry.timer = undefined;
      yield* Fiber.interrupt(previous);
    }
    const timer = yield* Effect.sleep(delayMs).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          if (activeQueuedRelayRows.get(notificationThreadId) !== entry) return Effect.void;
          entry.timer = undefined;
          entry.flushing = true;
          return enqueueQueuedCleanup(notificationThreadId);
        }),
      ),
      Effect.forkIn(scope),
    );
    if (activeQueuedRelayRows.get(notificationThreadId) !== entry) {
      yield* Fiber.interrupt(timer);
    } else {
      entry.timer = timer;
    }
  });

  const queuedMessageCleanupWorker = yield* makeDrainableWorker((notificationThreadId: ThreadId) =>
    withPublishLock(
      Effect.gen(function* () {
        const entry = activeQueuedRelayRows.get(notificationThreadId);
        if (entry === undefined) return;
        const exit = yield* Effect.exit(
          publishQueuedRowTombstoneUnsafe(notificationThreadId, entry),
        );
        if (exit._tag === "Success") {
          if (activeQueuedRelayRows.get(notificationThreadId) === entry) {
            activeQueuedRelayRows.delete(notificationThreadId);
          }
          return;
        }
        if (Cause.hasInterruptsOnly(exit.cause)) return;
        const nowMs = (yield* DateTime.now).epochMilliseconds;
        if (nowMs - entry.publishedAtMs >= MAX_QUEUED_CLEANUP_RETRY_WINDOW_MS) {
          if (activeQueuedRelayRows.get(notificationThreadId) === entry) {
            activeQueuedRelayRows.delete(notificationThreadId);
          }
          yield* Effect.logWarning("agent activity queued message tombstone expired after 24h", {
            notificationThreadId,
            cause: Cause.pretty(exit.cause),
          });
          return;
        }
        const delayMs =
          RELAY_AGENT_ACTIVITY_RETRY_DELAYS_MS[entry.attempts] ??
          RELAY_AGENT_ACTIVITY_STEADY_RETRY_DELAY_MS;
        entry.attempts += 1;
        yield* Effect.logWarning("agent activity queued message tombstone failed; retrying", {
          notificationThreadId,
          attempt: entry.attempts,
          delayMs,
          cause: Cause.pretty(exit.cause),
        });
        yield* scheduleQueuedCleanupTimer(notificationThreadId, delayMs);
      }),
    ),
  );
  enqueueQueuedCleanup = queuedMessageCleanupWorker.enqueue;

  yield* Scope.addFinalizer(
    scope,
    Effect.suspend(() => {
      const remaining = [...activeQueuedRelayRows.entries()];
      if (remaining.length === 0) return Effect.void;
      return Effect.forEach(
        remaining,
        ([notificationThreadId, entry]) =>
          withPublishLock(
            Effect.gen(function* () {
              if (activeQueuedRelayRows.get(notificationThreadId) !== entry) return;
              yield* publishQueuedRowTombstoneUnsafe(notificationThreadId, entry);
              if (activeQueuedRelayRows.get(notificationThreadId) === entry) {
                activeQueuedRelayRows.delete(notificationThreadId);
              }
            }),
          ).pipe(Effect.ignore),
        { discard: true },
      ).pipe(Effect.timeoutOption("3 seconds"), Effect.asVoid);
    }),
  );

  const publishGitHubReconnectNotification = Effect.fn(
    "AgentAwarenessRelay.publishGitHubReconnectNotification",
  )(
    function* (
      trigger: Extract<
        TeamService.TeamNotificationTriggerEvent,
        { type: "githubReconnectRequired" }
      >,
    ) {
      yield* withPublishLock(
        Effect.gen(function* () {
          if (Option.isNone(teamService) || !(yield* readPublishAgentActivityEnabled)) return;
          const relay = yield* readRelayConfig;
          const shouldPublish = teamService.value.shouldPublishGitHubReconnectNotification;
          if (
            !relay ||
            !shouldPublish ||
            !(yield* shouldPublish({
              teamId: trigger.teamId,
              memberId: trigger.memberId,
              cloudUserId: relay.cloudUserId,
            }))
          )
            return;
          const key = `github-reconnect:${trigger.teamId}:${trigger.memberId}:${trigger.credentialUpdatedAt}`;
          if (publishedQueuedRunIds.has(key)) return;
          const environmentId = yield* serverEnvironment.getEnvironmentId;
          const threadId = ThreadId.make(key);
          const state: RelayAgentActivityState = {
            environmentId,
            threadId,
            projectTitle: "Scheduled tasks",
            threadTitle: trigger.taskTitle,
            phase: "failed",
            headline: trigger.message,
            modelTitle: "GitHub",
            updatedAt: DateTime.formatIso(yield* DateTime.now),
            deepLink: `/settings/teams?environmentId=${encodeURIComponent(environmentId)}#teams-github`,
          };
          const client = yield* makeRelayClient(relay);
          const proof = yield* makePublishProof({
            relayIssuer: relay.issuer,
            environmentId,
            threadId,
            state,
            jti: yield* random.uuidV4(),
          }).pipe(Effect.provideService(EnvironmentSigningKey, signingKey));
          const response = yield* client.server
            .publishAgentActivity({
              params: { environmentId, threadId },
              payload: { state, proof },
            })
            .pipe(Effect.timeout("10 seconds"), withRelayClientTracing);
          if (response.ok) rememberPublishedQueuedRunId(key);
        }),
      );
    },
    Effect.catch((cause) =>
      Effect.logWarning("Could not publish GitHub reconnect notification", { cause }),
    ),
  );

  const publishQueuedMessageNotification = Effect.fn("publishQueuedMessageNotification")(function* (
    trigger: Extract<TeamService.TeamNotificationTriggerEvent, { readonly type: "queuedMessage" }>,
  ) {
    yield* withPublishLock(
      Effect.gen(function* () {
        if (publishedQueuedRunIds.has(trigger.queuedRunId)) return;
        if (Option.isNone(teamService)) return;
        const publishAgentActivity = yield* readPublishAgentActivityEnabled;
        if (!publishAgentActivity) return;
        const relayConfig = yield* readRelayConfig;
        if (!relayConfig) return;
        if (
          typeof teamService.value.shouldPublishRelayQueuedMessageNotification !== "function" ||
          !(yield* teamService.value.shouldPublishRelayQueuedMessageNotification({
            threadId: trigger.threadId,
            recipientMemberIds: trigger.recipientMemberIds,
            cloudUserId: relayConfig.cloudUserId,
          }))
        ) {
          return;
        }
        const threadShell = yield* readAwarenessThread(trigger.threadId);
        if (threadShell === null || threadShell.archivedAt !== null) return;
        if (!isListedThreadLineage(threadShell.lineage)) return;
        const project = yield* projects.getById(threadShell.projectId);
        if (Option.isNone(project)) return;
        if (
          publishedRelayConfig?.url !== relayConfig.url ||
          publishedRelayConfig.issuer !== relayConfig.issuer ||
          publishedRelayConfig.environmentCredential !== relayConfig.environmentCredential
        ) {
          yield* resetPublishedConnection({
            preserveRelay: { url: relayConfig.url, issuer: relayConfig.issuer },
          });
          publishedRelayConfig = relayConfig;
          livePhaseRelayIdentity = { url: relayConfig.url, issuer: relayConfig.issuer };
        }
        const environmentId = yield* serverEnvironment.getEnvironmentId;
        const currentSnapshot = resolveAgentAwarenessRelayPublishSnapshot({
          environmentId,
          thread: Option.some(threadShell),
          project,
          pendingSubagentRequest: yield* currentSubagentRequestFor(trigger.threadId),
        });
        const currentPhase = currentSnapshot.state?.phase ?? null;
        // Skip only if the turn already finished or became idle so we never resurrect completed cards.
        if (
          currentPhase !== "running" &&
          currentPhase !== "starting" &&
          currentPhase !== "waiting_for_approval" &&
          currentPhase !== "waiting_for_input"
        ) {
          rememberPublishedQueuedRunId(trigger.queuedRunId);
          yield* Effect.logDebug(
            "agent activity queued message notification skipped; thread is no longer active",
            {
              environmentId,
              threadId: trigger.threadId,
              queuedRunId: trigger.queuedRunId,
              currentPhase,
            },
          );
          return;
        }
        // Preserve aggregate capacity for live real approval/input rows (5-row upstream limit).
        const liveRealAttentionCount = countLiveRealAttentionRows();
        const maxAllowedSyntheticRows = Math.min(
          MAX_ACTIVE_QUEUED_RELAY_ROWS,
          Math.max(0, RELAY_MAX_AGGREGATE_ROWS - liveRealAttentionCount),
        );
        if (maxAllowedSyntheticRows === 0) {
          yield* trimQueuedRowsToAggregateBudget(liveRealAttentionCount);
          rememberPublishedQueuedRunId(trigger.queuedRunId);
          yield* Effect.logDebug(
            "agent activity queued message notification skipped; aggregate attention slots full",
            {
              environmentId,
              threadId: trigger.threadId,
              queuedRunId: trigger.queuedRunId,
              liveRealAttentionCount,
            },
          );
          return;
        }
        // Evict the oldest synthetic row before publishing if we are at the effective cap; if
        // eviction fails, abort instead of exceeding the cap.
        while (activeQueuedRelayRows.size >= maxAllowedSyntheticRows) {
          const oldest = activeQueuedRelayRows.entries().next().value;
          if (oldest === undefined) break;
          const [oldestId, oldestEntry] = oldest;
          if (oldestEntry.flushing) return;
          yield* cancelQueuedCleanupTimer(oldestId);
          const evictExit = yield* Effect.exit(
            publishQueuedRowTombstoneUnsafe(oldestId, oldestEntry),
          );
          if (evictExit._tag === "Failure") {
            if (Cause.hasInterruptsOnly(evictExit.cause)) {
              return yield* Effect.failCause(evictExit.cause);
            }
            const delayMs =
              RELAY_AGENT_ACTIVITY_RETRY_DELAYS_MS[oldestEntry.attempts] ??
              RELAY_AGENT_ACTIVITY_STEADY_RETRY_DELAY_MS;
            oldestEntry.attempts += 1;
            oldestEntry.flushing = true;
            yield* scheduleQueuedCleanupTimer(oldestId, delayMs);
            return;
          }
          activeQueuedRelayRows.delete(oldestId);
        }
        const prefixedThreadTitle =
          typeof teamService.value.formatUpstreamCompatThreadTitle === "function"
            ? yield* teamService.value.formatUpstreamCompatThreadTitle(
                trigger.threadId,
                threadShell.title,
              )
            : threadShell.title;
        const rawDetail =
          trigger.messagePreview.trim().length > 0
            ? trigger.messagePreview.trim()
            : `${trigger.senderPseudo} queued a message in "${prefixedThreadTitle}"`;
        // Publish on a dedicated synthetic row key with deepLink aimed at the real thread so:
        // (1) the thread's own running/waiting_for_approval row is never clobbered,
        // (2) async APNs/FCM consumers never drop the alert as stale, and
        // (3) successive queued messages or messages during approval waits still fire alerts.
        const notificationThreadId = ThreadId.make(
          `${trigger.threadId}:queued:${trigger.queuedRunId}`,
        );
        const queuedThreadTitle = `${trigger.senderPseudo} queued a message · ${prefixedThreadTitle}`;
        const queuedState = sanitizeRelayAgentActivityState({
          environmentId,
          threadId: notificationThreadId,
          projectTitle: project.value.title,
          threadTitle: queuedThreadTitle,
          phase: "waiting_for_input",
          headline: `${trigger.senderPseudo} queued a message`,
          detail: rawDetail,
          modelTitle: threadShell.modelSelection.model,
          updatedAt: trigger.createdAt,
          deepLink: `/threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(trigger.threadId)}`,
        });
        if (queuedState === null) return;
        if (cachedRelayClient === undefined) {
          cachedRelayClient = yield* makeRelayClient(relayConfig);
        }
        const relayClient = cachedRelayClient;
        const proof = yield* makePublishProof({
          relayIssuer: relayConfig.issuer,
          environmentId,
          threadId: notificationThreadId,
          state: queuedState,
          jti: yield* random.uuidV4(),
        }).pipe(Effect.provideService(EnvironmentSigningKey, signingKey));
        const response = yield* relayClient.server
          .publishAgentActivity({
            params: {
              environmentId,
              threadId: notificationThreadId,
            },
            payload: { state: queuedState, proof },
          })
          .pipe(Effect.timeout("10 seconds"), withRelayClientTracing);
        rememberPublishedQueuedRunId(trigger.queuedRunId);
        const publishedAtMs = (yield* DateTime.now).epochMilliseconds;
        activeQueuedRelayRows.set(notificationThreadId, {
          parentThreadId: trigger.threadId,
          recipientMemberIds: trigger.recipientMemberIds,
          relayUrl: relayConfig.url,
          relayIssuer: relayConfig.issuer,
          publishedAtMs,
          attempts: 0,
          flushing: false,
          timer: undefined,
        });
        yield* scheduleQueuedCleanupTimer(notificationThreadId, QUEUED_MESSAGE_RELAY_ROW_TTL_MS);
        yield* Effect.logInfo("agent activity queued message notification published", {
          environmentId,
          projectId: threadShell.projectId,
          threadId: trigger.threadId,
          notificationThreadId,
          queuedRunId: trigger.queuedRunId,
          ok: response.ok,
          deliveries: deliveryStats(response.deliveries),
        });
      }),
    );
  });

  const githubReconnectWorker = yield* makeDrainableWorker(publishGitHubReconnectNotification);
  const queuedMessageWorker = yield* makeDrainableWorker(
    (
      trigger: Extract<
        TeamService.TeamNotificationTriggerEvent,
        { readonly type: "queuedMessage" }
      >,
    ) =>
      publishQueuedMessageNotification(trigger).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("agent activity queued message notification failed", {
            threadId: trigger.threadId,
            queuedRunId: trigger.queuedRunId,
            cause: Cause.pretty(cause),
          }),
        ),
      ),
  );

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
    const requestId = waitingApprovalId(threadShell);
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
      const requestId = waitingApprovalId(child);
      if (child === null || requestId === undefined) {
        subagentRequests.delete(childId);
        continue;
      }
      if (requestId !== entry.requestId) subagentRequests.set(childId, { ...entry, requestId });
      // The newest wait is the one to announce.
      if (pending === null || DateTime.isGreaterThan(child.updatedAt, pending.updatedAt)) {
        pending = {
          requestId,
          updatedAt: child.updatedAt,
          waitsForInput: child.pendingRuntimeRequest?.kind === "user_input",
        };
      }
    }
    return pending;
  });

  const processThreadPublish = Effect.fnUntraced(function* (threadId: ThreadId) {
    const retry = publishRetries.get(threadId);
    if (retry?.timer !== undefined) {
      const timer = retry.timer;
      retry.timer = undefined;
      yield* Fiber.interrupt(timer);
    }
    yield* withPublishLock(publishThreadUnsafe(threadId)).pipe(
      Effect.tap(() => cancelPublishRetry(threadId)),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.void;
        return Effect.logWarning("agent activity publish failed", {
          threadId,
          cause: Cause.pretty(cause),
        }).pipe(Effect.andThen(schedulePublishRetry(threadId)));
      }),
      Effect.withSpan("AgentAwarenessRelay.publishThread"),
    );
  });

  const worker = yield* makeAgentAwarenessPublishWorker(processThreadPublish);
  const enqueueThreadPublish = (threadId: ThreadId) =>
    cancelPublishRetry(threadId).pipe(Effect.andThen(worker.enqueue(threadId)));
  enqueueTopLevelPublish = enqueueThreadPublish;
  const publishThread: AgentAwarenessRelay["Service"]["publishThread"] = (threadId) =>
    enqueueThreadPublish(threadId).pipe(Effect.andThen(worker.drain));

  schedulePublishRetry = Effect.fnUntraced(function* (threadId: ThreadId) {
    const attempts = publishRetries.get(threadId)?.attempts ?? 0;
    const delayMs =
      RELAY_AGENT_ACTIVITY_RETRY_DELAYS_MS[attempts] ?? RELAY_AGENT_ACTIVITY_STEADY_RETRY_DELAY_MS;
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
      if (activeQueuedRelayRows.size > 0) {
        yield* withPublishLock(flushAllQueuedMessageRows);
      }
      yield* Effect.logDebug("agent activity snapshot skipped; publication disabled");
      return "disabled" as const;
    }
    const relayConfig = yield* readRelayConfig.pipe(Effect.orElseSucceed(() => null));
    if (!relayConfig) {
      yield* Effect.logDebug("agent activity snapshot skipped; relay link credentials unavailable");
      return "unlinked" as const;
    }
    const environmentId = yield* serverEnvironment.getEnvironmentId;
    const projectSnapshot = yield* projects.snapshot;
    const activitySnapshot = yield* threads.getAgentAwarenessSnapshot();
    // Live children aren't listed, but a waiting one makes its top-level thread wait.
    const liveChildren = yield* Effect.forEach(
      (yield* threads.listActiveShellIndex()).filter(
        (thread) => thread.lineage.relationshipToParent === "subagent" && thread.mayBeLive,
      ),
      (thread) => readAwarenessThread(thread.id),
    );
    const activeThreadIds = resolveAgentAwarenessRelayActiveThreadIds({
      environmentId,
      startedAt,
      projects: projectSnapshot.projects,
      threads: [...activitySnapshot.threads, ...liveChildren.filter((thread) => thread !== null)],
    });
    const publishedStateByThread = yield* Ref.get(publishedStateByThreadRef);
    const candidateThreadIds = new Set<ThreadId>(activeThreadIds);
    for (const threadId of publishedStateByThread.keys()) {
      if (hasLivePublishedState(publishedStateByThread, threadId)) {
        candidateThreadIds.add(threadId);
      }
    }
    for (const threadId of heldCompletions) {
      candidateThreadIds.add(threadId);
    }
    for (const entry of activeQueuedRelayRows.values()) {
      candidateThreadIds.add(entry.parentThreadId);
    }
    if (candidateThreadIds.size === 0) {
      yield* Effect.logDebug("agent activity snapshot has no publishable threads");
      return "published" as const;
    }
    yield* Effect.logInfo("publishing active agent activity snapshot", {
      count: candidateThreadIds.size,
    });
    yield* Effect.forEach(candidateThreadIds, enqueueThreadPublish, { discard: true });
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
      const result = yield* publishActiveThreadsUnsafe.pipe(
        Effect.orElseSucceed(() => "failed" as const),
      );
      if (result === "published") {
        if (logEnabledWhenReady) {
          const relayConfig = yield* readRelayConfig.pipe(Effect.orElseSucceed(() => null));
          yield* Effect.logInfo("agent activity publishing enabled after link reconciliation", {
            relayUrl: relayConfig?.url,
          });
        }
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

  schedulePublishConfirm = (threadId) =>
    Effect.forkIn(
      Effect.sleep("5 seconds").pipe(
        Effect.andThen(worker.enqueue(threadId)),
        Effect.catchCause((cause) =>
          Effect.logWarning("deferred agent activity confirmation failed", {
            threadId,
            cause: Cause.pretty(cause),
          }),
        ),
      ),
      scope,
    ).pipe(Effect.asVoid);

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
        Stream.runForEach(threads.streamDomainEvents, (event) => {
          const threadId = eventThreadId(event);
          if (!shouldPublishAgentAwarenessEvent(event)) {
            return Effect.void;
          }
          return Effect.logDebug("agent activity publishing queued thread publish", {
            eventType: event.type,
            threadId,
          }).pipe(Effect.andThen(enqueueThreadPublish(threadId)));
        }),
      );
      if (Option.isSome(teamService)) {
        const teamNotificationStream = teamService.value.subscribeNotificationEvents?.();
        if (teamNotificationStream !== undefined) {
          yield* forkParked(
            Stream.runForEach(teamNotificationStream, (trigger) =>
              trigger.type === "thread"
                ? enqueueThreadPublish(trigger.threadId)
                : trigger.type === "queuedMessage"
                  ? queuedMessageWorker.enqueue(trigger)
                  : trigger.type === "githubReconnectRequired"
                    ? githubReconnectWorker.enqueue(trigger)
                    : Queue.offer(catchUpRequests, undefined).pipe(Effect.asVoid),
            ),
          );
        }
      }
    },
  );

  return AgentAwarenessRelay.of({
    publishThread,
    drain: worker.drain.pipe(
      Effect.andThen(queuedMessageWorker.drain),
      Effect.andThen(githubReconnectWorker.drain),
      Effect.andThen(queuedMessageCleanupWorker.drain),
    ),
    requestCatchUp: Effect.fn("AgentAwarenessRelay.requestCatchUp")(function () {
      return Queue.offer(catchUpRequests, undefined).pipe(Effect.asVoid);
    }),
    start,
  });
});

export const layer = Layer.effect(AgentAwarenessRelay, make);
