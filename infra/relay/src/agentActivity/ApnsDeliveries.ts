import type * as Cloudflare from "@alchemy.run/cloudflare";
import type {
  RelayAgentActivityAggregateState,
  RelayAgentActivityState,
  RelayAgentAwarenessPreferences,
  RelayDeliveryKind,
  RelayDeliveryResult,
} from "@t3tools/contracts/relay";
import {
  RelayAgentActivityAggregateState as RelayAgentActivityAggregateStateSchema,
  RelayAgentAwarenessPreferences as RelayAgentAwarenessPreferencesSchema,
  RelayDeliveryKind as RelayDeliveryKindSchema,
} from "@t3tools/contracts/relay";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  isExpiredAgentActivityState,
  isTerminalPhase,
  notificationForActivity,
  sanitizeAgentActivityAggregateState,
  sanitizeApnsNotificationPayload,
} from "./agentActivityPayloads.ts";
import { makeAggregateState, statusForPhase } from "./agentActivityAggregate.ts";
import * as Apns from "./ApnsClient.ts";
import {
  ApnsDeliveryJobLiveActivityAggregateMissing,
  ApnsDeliveryJobPushNotificationMissing,
  ApnsDeliveryJobQueuePayloadInvalid,
  isLiveActivityReplay,
  type ApnsLiveActivityAlert,
  type ApnsNotificationPayload,
  SignedApnsDeliveryJob,
  verifySignedApnsDeliveryJob,
  type ApnsDeliveryJobVerificationError,
} from "./apnsDeliveryJobs.ts";
import * as AgentActivityRows from "./AgentActivityRows.ts";
import * as DeliveryAttempts from "./DeliveryAttempts.ts";
import * as LiveActivities from "./LiveActivities.ts";
import * as RelayConfiguration from "../Config.ts";
import * as ApnsDeliveryQueue from "./ApnsDeliveryQueue.ts";
import { withSpanAttributes } from "../observability.ts";

import {
  alertForAttentionTransition,
  alertForActivityRows,
  alertForFirstResult,
  alertForNewlyTerminal,
  alertForTerminalAggregate,
  rowPhasesChanged,
  shouldAlertForActivity,
} from "./agentActivityAlerts.ts";
const MIN_LIVE_ACTIVITY_UPDATE_INTERVAL_MS = 15_000;
const FRESHLY_ARMED_GRACE_MS = 2 * 60 * 1_000;
const PERMANENT_APNS_TOKEN_REASONS = new Set([
  "BadDeviceToken",
  "DeviceTokenNotForTopic",
  "Unregistered",
]);

type LiveActivityDeliveryKind = Extract<
  RelayDeliveryKind,
  "live_activity_update" | "live_activity_end"
>;

type ChosenLiveActivityDelivery =
  | {
      readonly kind: "live_activity_update";
      readonly publishedResultIndex: number;
      readonly token: string;
      readonly aggregate: RelayAgentActivityAggregateState;
      readonly alert: ApnsLiveActivityAlert | null;
    }
  | {
      readonly kind: "live_activity_end";
      readonly token: string;
      readonly aggregate: RelayAgentActivityAggregateState | null;
      readonly alert: ApnsLiveActivityAlert | null;
    };

type ChosenPushNotificationDelivery = {
  readonly kind: "push_notification";
  readonly token: string;
  readonly notification: ApnsNotificationPayload;
};

type ChosenDelivery = ChosenLiveActivityDelivery | ChosenPushNotificationDelivery;

export type ApnsDeliveryError =
  | AgentActivityRows.AgentActivityRowListPersistenceError
  | ApnsDeliveryQueue.ApnsDeliveryQueueError
  | ApnsDeliveryJobVerificationError
  | ApnsDeliveryJobClaimInFlight
  | DeliveryAttempts.DeliveryAttemptRecordPersistenceError
  | LiveActivities.LiveActivityTargetListPersistenceError
  | LiveActivities.LiveActivityDeliveryMarkPersistenceError;

export class ApnsDeliveryJobClaimInFlight extends Schema.TaggedError<ApnsDeliveryJobClaimInFlight>()(
  "ApnsDeliveryJobClaimInFlight",
  {
    sourceJobId: Schema.String,
  },
) {
  override get message(): string {
    return `APNs delivery job '${this.sourceJobId}' is already in flight`;
  }
}

export class ApnsDeliveryTransportError extends Schema.TaggedError<ApnsDeliveryTransportError>()(
  "ApnsDeliveryTransportError",
  {
    deviceId: Schema.String,
    kind: RelayDeliveryKindSchema,
    sourceJobId: Schema.NullOr(Schema.String),
    apnsErrorTag: Schema.Literals([
      "ApnsJwtEncodingError",
      "ApnsJwtSigningError",
      "ApnsHttpRequestError",
    ]),
    requestStage: Schema.NullOr(Schema.Literals(["send", "read-response"])),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `APNs ${this.kind} delivery failed for device ${this.deviceId}.`;
  }
}

const sameAggregate = Schema.toEquivalence(RelayAgentActivityAggregateStateSchema);
const decodeDeliveryHistory = Schema.decodeUnknownOption(
  Schema.fromJsonString(LiveActivities.DeliveryHistory),
);
const decodeRelayAgentAwarenessPreferencesJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(RelayAgentAwarenessPreferencesSchema),
);
const decodeSignedApnsDeliveryJob = Schema.decodeUnknownEffect(SignedApnsDeliveryJob);
const decodeSignedApnsDeliveryJobOption = Schema.decodeUnknownOption(SignedApnsDeliveryJob);

function parseDeliveryHistory(value: string | null) {
  return value ? Option.getOrNull(decodeDeliveryHistory(value)) : null;
}

function parsePreferences(value: string): RelayAgentAwarenessPreferences | null {
  return Option.getOrNull(decodeRelayAgentAwarenessPreferencesJson(value));
}

export function liveActivityEnvironmentId(target: LiveActivities.TargetRow) {
  return parsePreferences(target.preferences_json)?.liveActivityEnvironmentId;
}

function aggregateNeedsAttention(aggregate: RelayAgentActivityAggregateState): boolean {
  return aggregate.activities.some(
    (row) => row.phase === "waiting_for_approval" || row.phase === "waiting_for_input",
  );
}

function shouldUpdateLiveActivity(input: {
  readonly previousAggregate: RelayAgentActivityAggregateState | null;
  readonly nextAggregate: RelayAgentActivityAggregateState;
  readonly lastDeliveryAt: string | null;
  readonly nowMs: number;
}): boolean {
  if (!input.previousAggregate) {
    return true;
  }
  if (sameAggregate(input.previousAggregate, input.nextAggregate)) {
    return false;
  }
  if (input.previousAggregate.activeCount !== input.nextAggregate.activeCount) {
    return true;
  }
  if (aggregateNeedsAttention(input.nextAggregate)) {
    return true;
  }
  // Phase and row changes may be the last update until the next transition.
  // Throttling them would leave the card showing a stale state indefinitely.
  if (rowPhasesChanged(input.previousAggregate, input.nextAggregate)) {
    return true;
  }
  const lastDeliveryAtMs =
    input.lastDeliveryAt === null
      ? null
      : Option.match(DateTime.make(input.lastDeliveryAt), {
          onNone: () => Number.NaN,
          onSome: (dt) => dt.epochMilliseconds,
        });
  return (
    lastDeliveryAtMs === null ||
    Number.isNaN(lastDeliveryAtMs) ||
    input.nowMs - lastDeliveryAtMs >= MIN_LIVE_ACTIVITY_UPDATE_INTERVAL_MS
  );
}

// Aggregate rows may belong to unrelated threads; fallback pushes use the published state.
function notificationForState(input: {
  readonly target: LiveActivities.TargetRow;
  readonly state?: RelayAgentActivityState | null;
  readonly nowMs: number;
}): ApnsNotificationPayload | null {
  const state = input.state;
  if (!input.target.push_token || !state || isExpiredAgentActivityState(state, input.nowMs)) {
    return null;
  }
  const preferences = parsePreferences(input.target.preferences_json);
  if (!shouldAlertForActivity({ ...state, preferences, nowMs: input.nowMs })) return null;
  return notificationForActivity({ ...state, status: statusForPhase(state.phase) });
}

// Registration can precede a new thread's first publish, even while a queued end waits.
function freshlyArmed(armedAt: string | null, nowMs: number) {
  return (
    armedAt !== null &&
    Option.exists(
      DateTime.make(armedAt),
      (start) => nowMs - start.epochMilliseconds < FRESHLY_ARMED_GRACE_MS,
    )
  );
}

// Suppressed Live Activity updates must not fall back to alert pushes or unchanged replays would ring.
function chooseLiveActivityDelivery(input: {
  readonly target: LiveActivities.TargetRow;
  readonly aggregate: RelayAgentActivityAggregateState | null;
  readonly state?: RelayAgentActivityState | null;
  readonly nowMs: number;
  readonly replay?: boolean;
}): ChosenLiveActivityDelivery | "suppressed" | null {
  const preferences = parsePreferences(input.target.preferences_json);
  if (preferences?.liveActivitiesEnabled === false) {
    return input.target.activity_push_token
      ? {
          kind: "live_activity_end",
          token: input.target.activity_push_token,
          aggregate: null,
          alert: null,
        }
      : null;
  }
  if (!input.target.activity_push_token) {
    return null;
  }
  if (input.aggregate === null) {
    if (freshlyArmed(input.target.remote_started_at, input.nowMs)) return null;
    return {
      kind: "live_activity_end",
      token: input.target.activity_push_token,
      aggregate: null,
      alert: null,
    };
  }
  const nextAggregate = input.aggregate;
  // A send in flight can replace the very snapshot this registration would skip.
  const previousAggregate =
    input.replay && input.target.delivery_in_flight
      ? null
      : parseDeliveryHistory(input.target.last_aggregate_json);
  const { state } = input;
  const publishedResultIndex =
    state && isTerminalPhase(state)
      ? nextAggregate.activities.findIndex(
          (row) =>
            row.environmentId === state.environmentId &&
            row.threadId === state.threadId &&
            row.updatedAt === state.updatedAt &&
            row.phase === state.phase,
        )
      : -1;
  return shouldUpdateLiveActivity({
    previousAggregate,
    nextAggregate,
    lastDeliveryAt: input.target.last_live_activity_delivery_at,
    nowMs: input.nowMs,
  })
    ? {
        kind: "live_activity_update",
        publishedResultIndex,
        token: input.target.activity_push_token,
        aggregate: nextAggregate,
        alert: input.replay
          ? null
          : (alertForAttentionTransition({
              previousAggregate,
              nextAggregate,
              preferences,
            }) ??
            alertForNewlyTerminal({
              previousAggregate,
              nextAggregate,
              preferences,
              nowMs: input.nowMs,
              includeUnobserved: true,
            }) ??
            (previousAggregate === null && publishedResultIndex >= 0
              ? alertForFirstResult({
                  nextAggregate,
                  preferences,
                  nowMs: input.nowMs,
                  isPublished: (row) => row === nextAggregate.activities[publishedResultIndex],
                })
              : null)),
      }
    : "suppressed";
}

function chooseDelivery(input: {
  readonly target: LiveActivities.TargetRow;
  readonly aggregate: RelayAgentActivityAggregateState | null;
  readonly state?: RelayAgentActivityState | null;
  readonly nowMs: number;
  readonly replay?: boolean;
}): ChosenDelivery | null {
  const liveActivityDelivery = chooseLiveActivityDelivery(input);
  if (liveActivityDelivery === "suppressed") {
    return null;
  }
  if (liveActivityDelivery) {
    return liveActivityDelivery;
  }
  const notification = input.replay ? null : notificationForState(input);
  return notification && input.target.push_token
    ? {
        kind: "push_notification",
        token: input.target.push_token,
        notification,
      }
    : null;
}

function deliveryEvent(kind: LiveActivityDeliveryKind): Apns.ApnsLiveActivityEvent {
  switch (kind) {
    case "live_activity_update":
      return "update";
    case "live_activity_end":
      return "end";
  }
}

function isPermanentApnsTokenFailure(result: Apns.ApnsDeliveryResult): boolean {
  return (
    !result.ok &&
    (result.status === 410 ||
      (result.status === 400 &&
        result.reason !== undefined &&
        PERMANENT_APNS_TOKEN_REASONS.has(result.reason)))
  );
}

function duplicateJobResult(input: {
  readonly deviceId: string;
  readonly kind: RelayDeliveryKind;
}): RelayDeliveryResult {
  return {
    deviceId: input.deviceId,
    kind: input.kind,
    ok: true,
    apnsStatus: null,
    apnsReason: "Duplicate APNs delivery job skipped.",
    apnsId: null,
  };
}

function staleJobResult(input: {
  readonly deviceId: string;
  readonly kind: RelayDeliveryKind;
}): RelayDeliveryResult {
  return {
    deviceId: input.deviceId,
    kind: input.kind,
    ok: true,
    apnsStatus: null,
    apnsReason: "Stale APNs delivery job skipped.",
    apnsId: null,
  };
}

function deliveryAttemptOutcome(result: Apns.ApnsDeliveryResult) {
  return {
    ...(result.status === 0 ? {} : { apnsStatus: result.status }),
    ...(result.reason === undefined ? {} : { apnsReason: result.reason }),
    apnsId: result.apnsId,
    ...(result.status === 0 ? { transportError: result.reason ?? "APNs request failed." } : {}),
  };
}

const recoverApnsDeliveryTransportError = (
  input: {
    readonly deviceId: string;
    readonly kind: RelayDeliveryKind;
    readonly sourceJobId: string | null;
  },
  cause: Apns.ApnsError,
): Effect.Effect<Apns.ApnsDeliveryResult> => {
  const error = new ApnsDeliveryTransportError({
    deviceId: input.deviceId,
    kind: input.kind,
    sourceJobId: input.sourceJobId,
    apnsErrorTag: cause._tag,
    requestStage: cause._tag === "ApnsHttpRequestError" ? cause.stage : null,
    cause,
  });
  return Effect.logError(error.message).pipe(
    Effect.annotateLogs({
      error: Redacted.make(error, { label: error._tag }),
      "error.type": error._tag,
      "error.apns_error_tag": error.apnsErrorTag,
      ...(error.requestStage === null ? {} : { "error.request_stage": error.requestStage }),
      ...(error.stack === undefined ? {} : { "error.stack": error.stack }),
      "relay.mobile.device_id": error.deviceId,
      "relay.delivery.kind": error.kind,
      ...(error.sourceJobId === null ? {} : { "relay.delivery.job_id": error.sourceJobId }),
    }),
    Effect.as({
      ok: false,
      status: 0,
      reason: cause.message,
      apnsId: null,
    }),
  );
};

interface LiveActivityDeliveryTarget {
  readonly user_id: string;
  readonly device_id: string;
  readonly bundle_id?: string | null;
  readonly aps_environment?: "sandbox" | "production" | null;
}

// Bundle ids and APS environments vary by build; route per device to avoid DeviceTokenNotForTopic/BadDeviceToken.
function credentialsForTarget(
  credentials: RelayConfiguration.ApnsCredentials,
  target: Pick<LiveActivityDeliveryTarget, "bundle_id" | "aps_environment">,
): RelayConfiguration.ApnsCredentials {
  return {
    ...credentials,
    ...(target.bundle_id ? { bundleId: target.bundle_id } : {}),
    ...(target.aps_environment ? { environment: target.aps_environment } : {}),
  };
}

function expectedCurrentToken(input: {
  readonly target: LiveActivities.TargetRow;
  readonly kind: Exclude<RelayDeliveryKind, "live_activity_start">;
}): string | null {
  switch (input.kind) {
    case "live_activity_update":
    case "live_activity_end":
      return input.target.activity_push_token;
    case "push_notification":
      return input.target.push_token;
  }
}

interface SendLiveActivityDeliveryInputBase {
  readonly createdAt: string;
  readonly replay?: boolean;
  readonly target: LiveActivityDeliveryTarget;
  readonly token: string;
  readonly sourceJobId: string;
}

export type SendLiveActivityDeliveryInput =
  | (SendLiveActivityDeliveryInputBase & {
      readonly kind: "live_activity_update";
      readonly aggregate: RelayAgentActivityAggregateState;
      readonly alert?: ApnsLiveActivityAlert | null;
    })
  | (SendLiveActivityDeliveryInputBase & {
      readonly kind: "live_activity_end";
      readonly aggregate: RelayAgentActivityAggregateState | null;
      readonly alert?: ApnsLiveActivityAlert | null;
    });

function snapshotIsCurrent(
  currentStates: ReadonlyArray<RelayAgentActivityState>,
  aggregate: RelayAgentActivityAggregateState | null,
  nowMs: number,
  source: "publish" | "replay" | "first-result",
) {
  if (!aggregate) {
    return makeAggregateState({ activeStates: currentStates, terminalState: null, nowMs }) === null;
  }
  if (currentStates.length < aggregate.activeCount) return false;
  // Before the first delivery a later job cannot repeat this result's alert.
  // Allow extra rows in that case, but still verify every queued row below.
  if (source !== "first-result" && currentStates.length > aggregate.activities.length) {
    const current = makeAggregateState({
      activeStates: currentStates,
      terminalState: null,
      nowMs,
    });
    if ((current?.activeCount ?? 0) !== aggregate.activeCount) return false;
    // A host can publish a standalone result even after the replay window.
    const singleResult =
      source !== "replay" && aggregate.activeCount === 0 && aggregate.activities.length === 1;
    if (!singleResult && (!current || rowPhasesChanged(current, aggregate))) return false;
  }
  const currentByThread = new Map(
    currentStates.map((current) => [`${current.environmentId}\u0000${current.threadId}`, current]),
  );
  return aggregate.activities.every((row) => {
    const current = currentByThread.get(`${row.environmentId}\u0000${row.threadId}`);
    return (
      current !== undefined && current.phase === row.phase && current.updatedAt === row.updatedAt
    );
  });
}

function makeLiveActivityDeliveryRequest(
  apns: Apns.ApnsClient["Service"],
  input: SendLiveActivityDeliveryInput,
  now: DateTime.DateTime,
  previousState: RelayAgentActivityAggregateState | null,
  lastDeliveryAt: string | null,
) {
  const epochSeconds = Math.floor(now.epochMilliseconds / 1_000);
  const base = {
    token: input.token,
    nowEpochSeconds: epochSeconds,
    nowIso: DateTime.formatIso(now),
  };
  switch (input.kind) {
    case "live_activity_update":
      return {
        epochSeconds,
        iso: base.nowIso,
        request: apns.makeLiveActivityRequest({
          ...base,
          event: deliveryEvent(input.kind),
          state: input.aggregate,
          previousState,
          lastDeliveryAt,
          alert: input.alert ?? null,
        }),
      };
    case "live_activity_end":
      return {
        epochSeconds,
        iso: base.nowIso,
        request: apns.makeLiveActivityRequest({
          ...base,
          event: "end",
          state: input.aggregate,
          alert: input.alert ?? null,
        }),
      };
  }
}

export class ApnsDeliveries extends Context.Service<
  ApnsDeliveries,
  {
    readonly sendForTarget: (input: {
      readonly target: LiveActivities.TargetRow;
      readonly aggregate: RelayAgentActivityAggregateState | null;
      readonly state?: RelayAgentActivityState | null;
      readonly nowMs: number;
      readonly replay?: boolean;
    }) => Effect.Effect<RelayDeliveryResult | null, ApnsDeliveryError>;
    readonly sendLiveActivity: (
      input: SendLiveActivityDeliveryInput,
    ) => Effect.Effect<RelayDeliveryResult, ApnsDeliveryError>;
    readonly processSignedJob: (
      body: unknown,
    ) => Effect.Effect<RelayDeliveryResult, ApnsDeliveryError>;
    readonly processBatch: (
      stream: Stream.Stream<Pick<Cloudflare.Queues.Message, "body" | "ack" | "retry">>,
    ) => Effect.Effect<void, Arr.NonEmptyArray<ApnsDeliveryError>>;
    readonly sendPushNotification: (input: {
      readonly target: LiveActivityDeliveryTarget;
      readonly token: string;
      readonly sourceJobId: string;
      readonly notification: ApnsNotificationPayload;
    }) => Effect.Effect<RelayDeliveryResult, ApnsDeliveryError>;
  }
>()("t3code-relay/agentActivity/ApnsDeliveries") {}

const make = Effect.gen(function* () {
  const attempts = yield* DeliveryAttempts.DeliveryAttempts;
  const liveActivities = yield* LiveActivities.LiveActivities;
  const deliveryQueue = yield* ApnsDeliveryQueue.ApnsDeliveryQueue;
  const config = yield* RelayConfiguration.RelayConfiguration;
  const mac = yield* Mac.Mac;
  const random = yield* SecureRandom.SecureRandom;
  const apns = yield* Apns.ApnsClient;
  const activityRows = yield* AgentActivityRows.AgentActivityRows;

  const stateIdentityIsCurrent = Effect.fnUntraced(function* (input: {
    readonly userId: string;
    readonly environmentId: string;
    readonly threadId: string;
    readonly phase: RelayAgentActivityAggregateState["activities"][number]["phase"];
    readonly updatedAt: string;
  }) {
    return yield* activityRows
      .getForUserThread({
        userId: input.userId,
        environmentId: input.environmentId,
        threadId: input.threadId,
      })
      .pipe(
        Effect.map(
          (current) =>
            current !== null &&
            current.phase === input.phase &&
            current.updatedAt === input.updatedAt,
        ),
        // Fail closed: this recheck is what stops a transferred environment's
        // content from reaching the previous owner's devices.
        Effect.catchCause((cause) =>
          Effect.logWarning("agent-activity state recheck failed; skipping queued delivery", {
            cause,
            environmentId: input.environmentId,
            threadId: input.threadId,
          }).pipe(Effect.as(false)),
        ),
      );
  });

  const notificationStateIsCurrent = Effect.fnUntraced(function* (input: {
    readonly userId: string;
    readonly notification: ApnsNotificationPayload;
  }) {
    if (input.notification.phase === undefined || input.notification.updatedAt === undefined) {
      return true;
    }
    return yield* stateIdentityIsCurrent({
      userId: input.userId,
      environmentId: input.notification.environmentId,
      threadId: input.notification.threadId,
      phase: input.notification.phase,
      updatedAt: input.notification.updatedAt,
    });
  });

  const currentSignedJobTarget = Effect.fnUntraced(function* (input: {
    readonly target: LiveActivityDeliveryTarget;
    readonly kind: Exclude<RelayDeliveryKind, "live_activity_start">;
    readonly token: string;
  }) {
    return yield* liveActivities.listTargets({ userId: input.target.user_id }).pipe(
      Effect.map((targets) => {
        const currentTarget = targets.find((row) => row.device_id === input.target.device_id);
        return currentTarget &&
          expectedCurrentToken({ target: currentTarget, kind: input.kind }) === input.token
          ? currentTarget
          : null;
      }),
    );
  });

  function* deliverLiveActivity(input: SendLiveActivityDeliveryInput) {
    if (!config.apns) {
      return {
        deviceId: input.target.device_id,
        kind: input.kind,
        ok: false,
        apnsStatus: null,
        apnsReason: "APNs is disabled for this relay.",
        apnsId: null,
      };
    }
    yield* Effect.annotateCurrentSpan({
      "relay.mobile.device_id": input.target.device_id,
      "relay.delivery.kind": input.kind,
      ...(input.sourceJobId ? { "relay.delivery.job_id": input.sourceJobId } : {}),
    });
    const now = yield* DateTime.now;
    const aggregate =
      input.aggregate === null ? null : sanitizeAgentActivityAggregateState(input.aggregate);
    const queuedAlert = input.alert ?? null;
    const deliveryAlert = (
      preferences: RelayAgentAwarenessPreferences | null,
      previousAggregate: RelayAgentActivityAggregateState | null,
      nowMs: number,
    ) => {
      if (!queuedAlert || !preferences?.notificationsEnabled || !aggregate) return null;
      const transition = { previousAggregate, nextAggregate: aggregate, preferences, nowMs };
      if (previousAggregate) {
        return (
          alertForAttentionTransition(transition) ??
          alertForNewlyTerminal({ ...transition, includeUnobserved: true })
        );
      }
      const index = ApnsDeliveryQueue.publishedResultIndex(input.sourceJobId);
      return alertForFirstResult({
        ...transition,
        isPublished: (row) => {
          if (index !== undefined && row !== aggregate.activities[index]) return false;
          const rowAlert = alertForActivityRows([row]);
          return rowAlert?.title === queuedAlert.title && rowAlert.body === queuedAlert.body;
        },
      });
    };
    const recoverTransportError = (cause: Apns.ApnsError) =>
      recoverApnsDeliveryTransportError(
        {
          deviceId: input.target.device_id,
          kind: input.kind,
          sourceJobId: input.sourceJobId ?? null,
        },
        cause,
      );
    const card = {
      userId: input.target.user_id,
      deviceId: input.target.device_id,
      token: input.token,
      owner: yield* random.uuidV4(),
    };
    const lease = yield* liveActivities.claimDelivery(card);
    const matches = (
      states: ReadonlyArray<RelayAgentActivityState>,
      environmentId: string | undefined,
      firstResult: boolean,
      nowMs = now.epochMilliseconds,
    ) =>
      snapshotIsCurrent(
        environmentId === undefined
          ? states
          : states.filter((row) => row.environmentId === environmentId),
        aggregate,
        aggregate ? Date.parse(input.createdAt) : nowMs,
        input.replay ? "replay" : firstResult ? "first-result" : "publish",
      );
    if (!lease) {
      const target = yield* currentSignedJobTarget(input);
      const preferences = target && parsePreferences(target.preferences_json);
      if (
        target &&
        (!aggregate ||
          matches(
            yield* activityRows.listForUser({ userId: card.userId }),
            preferences?.liveActivityEnvironmentId,
            target.last_aggregate_json === null &&
              deliveryAlert(preferences, null, now.epochMilliseconds) !== null,
          ))
      ) {
        return yield* new ApnsDeliveryJobClaimInFlight({ sourceJobId: input.sourceJobId });
      }
      return staleJobResult({ deviceId: card.deviceId, kind: input.kind });
    }
    const needsClaim = input.kind === "live_activity_end" || queuedAlert !== null;
    const completeJob = (
      outcome: Omit<Parameters<typeof attempts.completeSourceJob>[0], "sourceJobId">,
    ) =>
      needsClaim
        ? attempts.completeSourceJob({ sourceJobId: input.sourceJobId, ...outcome })
        : Effect.void;
    const attempt = { sourceJobId: input.sourceJobId, attemptId: card.owner };
    const prepare = Effect.gen(function* () {
      if (needsClaim) {
        const claim = yield* attempts.claimSourceJob({
          userId: card.userId,
          environmentId: null,
          threadId: null,
          deviceId: card.deviceId,
          kind: input.kind,
          ...attempt,
          token: card.token,
        });
        if (claim !== "claimed") return claim;
      }
      let snapshot = yield* activityRows.listForDelivery(card);
      if (
        snapshot &&
        (yield* DateTime.now).epochMilliseconds - now.epochMilliseconds >=
          LiveActivities.DELIVERY_RENEWAL_MS
      ) {
        const held = yield* lease.renew.pipe(Effect.retry({ times: 2 }));
        snapshot = held ? yield* activityRows.listForDelivery(card) : null;
      }
      if (snapshot) {
        const { states, preferences_json: encodedPreferences, ...target } = snapshot;
        const preferences = parsePreferences(encodedPreferences);
        const environmentId = preferences?.liveActivityEnvironmentId;
        const previousAggregate = parseDeliveryHistory(target.last_aggregate_json);
        // A late result outside the replay window wins only for the same Chats filter.
        const supersededReplay =
          input.replay &&
          ((aggregate && previousAggregate && sameAggregate(previousAggregate, aggregate)) ||
            (!aggregate?.activeCount &&
              target.last_live_activity_delivery_at &&
              target.activity_updated_at >= input.createdAt &&
              previousAggregate?.liveActivityEnvironmentId === environmentId));
        const nowMs = (yield* DateTime.now).epochMilliseconds;
        const alert = deliveryAlert(preferences, previousAggregate, nowMs);
        const current =
          preferences?.liveActivitiesEnabled === false
            ? !aggregate
            : !supersededReplay &&
              (aggregate !== null || !freshlyArmed(target.remote_started_at, nowMs)) &&
              matches(states, environmentId, previousAggregate === null && alert !== null, nowMs);
        if (current) return { ...target, alert, preferences, previousAggregate };
      }
      yield* completeJob({ apnsReason: "Stale APNs delivery job skipped." });
      return "stale" as const;
    });
    // Only failures before dispatch can release a source attempt. A lost APNs response
    // must not let a queue retry ring the phone again.
    const currentTarget = yield* prepare.pipe(
      Effect.onError(() =>
        Effect.andThen(
          needsClaim ? attempts.releaseUnsent(attempt) : Effect.void,
          liveActivities.releaseDelivery(card).pipe(Effect.ignore),
        ),
      ),
    );
    if (typeof currentTarget === "string") {
      yield* liveActivities.releaseDelivery(card);
      if (currentTarget === "completed") {
        return duplicateJobResult({ deviceId: card.deviceId, kind: input.kind });
      }
      if (currentTarget === "in_flight") {
        return yield* new ApnsDeliveryJobClaimInFlight({ sourceJobId: input.sourceJobId });
      }
      return staleJobResult({ deviceId: card.deviceId, kind: input.kind });
    }
    const { alert, preferences, previousAggregate } = currentTarget;
    const { epochSeconds, iso, request } = makeLiveActivityDeliveryRequest(
      apns,
      { ...input, aggregate, alert } as SendLiveActivityDeliveryInput,
      now,
      previousAggregate?.fittedRowCount === undefined
        ? previousAggregate
        : {
            ...previousAggregate,
            activities: previousAggregate.activities.slice(0, previousAggregate.fittedRowCount),
          },
      currentTarget.last_live_activity_delivery_at,
    );
    const result = yield* apns
      .sendLiveActivityRequest({
        credentials: credentialsForTarget(config.apns, currentTarget),
        request,
        issuedAtUnixSeconds: epochSeconds,
      })
      .pipe(
        Effect.catchTags({
          ApnsJwtEncodingError: recoverTransportError,
          ApnsJwtSigningError: recoverTransportError,
          ApnsHttpRequestError: recoverTransportError,
        }),
      );
    const complete = completeJob(deliveryAttemptOutcome(result));
    if (result.ok) {
      // Retry writes independently so a failed history write cannot requeue
      // an accepted push or skip recording the receipt.
      const record = <E extends { readonly operation: string }>(write: Effect.Effect<void, E>) =>
        write.pipe(
          Effect.retry(DeliveryAttempts.deliveryWriteRetry),
          Effect.catch((error) =>
            Effect.logError("Failed to persist accepted Live Activity delivery", {
              operation: error.operation,
              sourceJobId: input.sourceJobId,
            }),
          ),
        );
      yield* record(
        liveActivities.markDelivery({
          claim: { ...card, previous: currentTarget },
          userId: card.userId,
          deviceId: card.deviceId,
          kind: input.kind,
          aggregate: aggregate && {
            ...aggregate,
            ...(request.fittedRowCount === undefined
              ? {}
              : { fittedRowCount: request.fittedRowCount }),
            ...(preferences?.liveActivityEnvironmentId === undefined
              ? {}
              : { liveActivityEnvironmentId: preferences.liveActivityEnvironmentId }),
          },
          deliveredAt: iso,
        }),
      );
      if (needsClaim) yield* record(complete);
    } else {
      if (isPermanentApnsTokenFailure(result)) {
        yield* liveActivities.invalidateDeliveryToken({
          claim: card,
          userId: input.target.user_id,
          deviceId: input.target.device_id,
          kind: input.kind,
          invalidatedAt: iso,
        });
      } else {
        yield* liveActivities.releaseDelivery(card);
      }
      yield* complete;
    }
    return {
      deviceId: input.target.device_id,
      kind: input.kind,
      ok: result.ok,
      apnsStatus: result.status === 0 ? null : result.status,
      apnsReason: result.reason ?? null,
      apnsId: result.apnsId,
    };
  }

  const sendLiveActivity: ApnsDeliveries["Service"]["sendLiveActivity"] = Effect.fn(
    "relay.apns_deliveries.send_live_activity",
  )(deliverLiveActivity, Effect.scoped);

  const sendPushNotification: ApnsDeliveries["Service"]["sendPushNotification"] = Effect.fn(
    "relay.apns_deliveries.send_push_notification",
  )(function* (input) {
    if (!config.apns) {
      return {
        deviceId: input.target.device_id,
        kind: "push_notification",
        ok: false,
        apnsStatus: null,
        apnsReason: "APNs is disabled for this relay.",
        apnsId: null,
      };
    }
    yield* Effect.annotateCurrentSpan({
      "relay.mobile.device_id": input.target.device_id,
      "relay.delivery.kind": "push_notification",
      ...(input.sourceJobId ? { "relay.delivery.job_id": input.sourceJobId } : {}),
    });
    let deliveryTarget = input.target;
    const now = yield* DateTime.now;
    const epochSeconds = Math.floor(now.epochMilliseconds / 1_000);
    const notification = sanitizeApnsNotificationPayload(input.notification);
    yield* Effect.annotateCurrentSpan({
      "relay.environment_id": notification.environmentId,
      "relay.thread_id": notification.threadId,
    });
    const request = apns.makePushNotificationRequest({
      token: input.token,
      notification,
    });
    const recoverTransportError = (cause: Apns.ApnsError) =>
      recoverApnsDeliveryTransportError(
        {
          deviceId: input.target.device_id,
          kind: "push_notification",
          sourceJobId: input.sourceJobId ?? null,
        },
        cause,
      );
    const claim = yield* attempts.claimSourceJob({
      userId: input.target.user_id,
      environmentId: notification.environmentId,
      threadId: notification.threadId,
      deviceId: input.target.device_id,
      kind: "push_notification",
      sourceJobId: input.sourceJobId,
      token: input.token,
    });
    if (claim === "completed") {
      return duplicateJobResult({
        deviceId: input.target.device_id,
        kind: "push_notification",
      });
    }
    if (claim === "in_flight") {
      return yield* new ApnsDeliveryJobClaimInFlight({ sourceJobId: input.sourceJobId });
    }
    const currentTarget = yield* currentSignedJobTarget({
      target: input.target,
      kind: "push_notification",
      token: input.token,
    });
    if (!currentTarget) {
      yield* attempts.completeSourceJob({
        sourceJobId: input.sourceJobId,
        apnsReason: "Stale APNs delivery job skipped.",
      });
      return staleJobResult({
        deviceId: input.target.device_id,
        kind: "push_notification",
      });
    }
    if (
      !(yield* notificationStateIsCurrent({
        userId: input.target.user_id,
        notification,
      }))
    ) {
      yield* attempts.completeSourceJob({
        sourceJobId: input.sourceJobId,
        apnsReason: "Stale agent activity state skipped.",
      });
      return staleJobResult({
        deviceId: input.target.device_id,
        kind: "push_notification",
      });
    }
    deliveryTarget = currentTarget;
    const preferences = parsePreferences(currentTarget.preferences_json);
    const alertAllowed =
      notification.phase !== undefined && notification.updatedAt !== undefined
        ? shouldAlertForActivity({
            ...notification,
            phase: notification.phase,
            updatedAt: notification.updatedAt,
            preferences,
            nowMs: now.epochMilliseconds,
          })
        : preferences?.notificationsEnabled === true;
    if (!alertAllowed) {
      yield* attempts.completeSourceJob({
        sourceJobId: input.sourceJobId,
        apnsReason: "Notification is disabled or no longer fresh.",
      });
      return staleJobResult({ deviceId: input.target.device_id, kind: "push_notification" });
    }
    const result = yield* apns
      .sendPushNotificationRequest({
        credentials: credentialsForTarget(config.apns, deliveryTarget),
        request,
        issuedAtUnixSeconds: epochSeconds,
      })
      .pipe(
        Effect.catchTags({
          ApnsJwtEncodingError: recoverTransportError,
          ApnsJwtSigningError: recoverTransportError,
          ApnsHttpRequestError: recoverTransportError,
        }),
      );
    if (isPermanentApnsTokenFailure(result)) {
      yield* liveActivities.invalidateDeliveryToken({
        userId: input.target.user_id,
        deviceId: input.target.device_id,
        kind: "push_notification",
        invalidatedAt: DateTime.formatIso(now),
      });
    }
    yield* attempts.completeSourceJob({
      sourceJobId: input.sourceJobId,
      ...deliveryAttemptOutcome(result),
    });
    return {
      deviceId: input.target.device_id,
      kind: "push_notification" as const,
      ok: result.ok,
      apnsStatus: result.status === 0 ? null : result.status,
      apnsReason: result.reason ?? null,
      apnsId: result.apnsId,
    };
  });

  const processSignedJob: ApnsDeliveries["Service"]["processSignedJob"] = Effect.fn(
    "relay.apns_deliveries.process_signed_job",
  )(function* (body) {
    const signedJob = yield* decodeSignedApnsDeliveryJob(body).pipe(
      Effect.mapError(
        (cause) =>
          new ApnsDeliveryJobQueuePayloadInvalid({
            receivedType: Array.isArray(body) ? "array" : body === null ? "null" : typeof body,
            cause,
          }),
      ),
    );
    const now = yield* DateTime.now;
    const payload = yield* verifySignedApnsDeliveryJob({
      secret: config.apnsDeliveryJobSigningSecret,
      job: signedJob,
      nowMs: now.epochMilliseconds,
    }).pipe(Effect.provideService(Mac.Mac, mac));
    yield* Effect.annotateCurrentSpan({
      "relay.mobile.device_id": payload.target.deviceId,
      "relay.delivery.kind": payload.kind,
      "relay.delivery.job_id": payload.jobId,
    });
    return yield* Effect.suspend(() => {
      switch (payload.kind) {
        case "live_activity_update":
          if (payload.aggregate === null) {
            return Effect.fail(
              new ApnsDeliveryJobLiveActivityAggregateMissing({
                jobId: payload.jobId,
                kind: payload.kind,
                userId: payload.target.userId,
                deviceId: payload.target.deviceId,
              }),
            );
          }
          return sendLiveActivity({
            createdAt: payload.createdAt,
            replay: isLiveActivityReplay(payload),
            target: {
              user_id: payload.target.userId,
              device_id: payload.target.deviceId,
              bundle_id: payload.target.bundleId ?? null,
              aps_environment: payload.target.apsEnvironment ?? null,
            },
            token: payload.target.token,
            sourceJobId: payload.jobId,
            kind: payload.kind,
            aggregate: payload.aggregate,
            alert: payload.alert ?? null,
          });
        case "live_activity_end":
          return sendLiveActivity({
            createdAt: payload.createdAt,
            replay: isLiveActivityReplay(payload),
            target: {
              user_id: payload.target.userId,
              device_id: payload.target.deviceId,
              bundle_id: payload.target.bundleId ?? null,
              aps_environment: payload.target.apsEnvironment ?? null,
            },
            token: payload.target.token,
            sourceJobId: payload.jobId,
            kind: payload.kind,
            aggregate: payload.aggregate,
            alert: payload.alert ?? null,
          });
        case "push_notification":
          if (payload.notification === null) {
            return Effect.fail(
              new ApnsDeliveryJobPushNotificationMissing({
                jobId: payload.jobId,
                userId: payload.target.userId,
                deviceId: payload.target.deviceId,
              }),
            );
          }
          return sendPushNotification({
            target: {
              user_id: payload.target.userId,
              device_id: payload.target.deviceId,
              bundle_id: payload.target.bundleId ?? null,
              aps_environment: payload.target.apsEnvironment ?? null,
            },
            token: payload.target.token,
            sourceJobId: payload.jobId,
            notification: payload.notification,
          });
      }
    }).pipe(withSpanAttributes({ "user.id": payload.target.userId }));
  });

  const processBatch: ApnsDeliveries["Service"]["processBatch"] = Effect.fn(
    "relay.apn_delivery_queue.process_batch",
  )(function* (stream) {
    const messages = yield* Stream.runCollect(stream);
    const groups = Arr.groupBy(messages, (message) => {
      const job = decodeSignedApnsDeliveryJobOption(message.body);
      return Option.isSome(job)
        ? JSON.stringify([job.value.payload.target.userId, job.value.payload.target.deviceId])
        : "";
    });
    // Finish other devices before surfacing failures so their in-flight sends aren't cancelled.
    yield* Effect.validate(
      Object.values(groups),
      (group) =>
        Effect.forEach(
          group,
          (message) =>
            processSignedJob(message.body).pipe(
              Effect.tap(() => Effect.sync(() => message.ack())),
              Effect.catchTags({
                ApnsDeliveryJobClaimInFlight: () => Effect.sync(() => message.retry()),
              }),
              Effect.withSpan("relay.apn_delivery_queue.process_message"),
            ),
          { discard: true },
        ),
      { concurrency: 10, discard: true },
    );
  });

  return ApnsDeliveries.of({
    sendLiveActivity,
    sendPushNotification,
    processSignedJob,
    processBatch,
    sendForTarget: Effect.fnUntraced(function* (input) {
      if (!config.apns) return null;
      const delivery = chooseDelivery(input);
      if (!delivery) {
        return null;
      }
      if (delivery.kind === "push_notification") {
        const result = yield* deliveryQueue.enqueuePushNotification({
          userId: input.target.user_id,
          deviceId: input.target.device_id,
          token: delivery.token,
          bundleId: input.target.bundle_id,
          apsEnvironment: input.target.aps_environment,
          notification: delivery.notification,
        });
        return result;
      }
      const notification = input.replay ? null : notificationForState(input);
      // Use the end alert only when no companion notification will ring, preserving feedback for Live-Activity-only users.
      const alert = input.replay
        ? null
        : delivery.kind === "live_activity_end"
          ? notification && input.target.push_token
            ? null
            : alertForTerminalAggregate({
                aggregate: delivery.aggregate,
                preferences: parsePreferences(input.target.preferences_json),
              })
          : delivery.alert;
      const result = yield* deliveryQueue.enqueueLiveActivity({
        userId: input.target.user_id,
        deviceId: input.target.device_id,
        kind: delivery.kind,
        token: delivery.token,
        bundleId: input.target.bundle_id,
        apsEnvironment: input.target.aps_environment,
        aggregate: delivery.aggregate,
        alert,
        publishedResultIndex:
          delivery.kind === "live_activity_update" ? delivery.publishedResultIndex : -1,
        snapshotAtMs: input.nowMs,
        replay: input.replay === true,
      });
      if (delivery.kind === "live_activity_end" && notification && input.target.push_token) {
        yield* deliveryQueue.enqueuePushNotification({
          userId: input.target.user_id,
          deviceId: input.target.device_id,
          token: input.target.push_token,
          bundleId: input.target.bundle_id,
          apsEnvironment: input.target.aps_environment,
          notification,
        });
      }
      return result;
    }),
  });
});

export const layer = Layer.effect(ApnsDeliveries, make);
