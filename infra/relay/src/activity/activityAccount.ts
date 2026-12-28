import {
  type RelayAgentActivityAggregateState,
  type RelayAgentActivityState,
  RelayAgentAwarenessPreferences,
  type RelayDeviceRegistrationRequest,
  RelayPresencePublish,
  RelayPresencePublishAnswer,
} from "@t3tools/contracts/relay";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { makeAggregateState } from "../agentActivity/agentActivityAggregate.ts";
import {
  AGENT_ACTIVITY_PUBLISH_RATE_LIMIT,
  OBJECT_RETRY_SECONDS,
} from "../agentActivity/publishRateLimit.ts";
import type {
  EnvironmentPublishSignatureError,
  verifyPublish,
} from "../environments/EnvironmentPublishSignatures.ts";
import {
  type AccountCopy,
  CLOCK_TOLERANCE_MS,
  type ActivityState,
  type DeviceCopy,
  isCopyFresh,
  type Watermark,
} from "./accountCopy.ts";
import * as ActivityAccountStore from "./ActivityAccountStore.ts";
import { deliverDue, type PushSender } from "./activityDelivery.ts";
import * as ActivityDeliveryStore from "./ActivityDeliveryStore.ts";
import { makeAccountPresence, type PresenceHost, type PresenceSocket } from "./accountPresence.ts";
import * as PresenceStore from "./PresenceStore.ts";
import type { PresenceVisitor } from "./PresenceStore.ts";
import type { PublishBudget } from "./publishBudget.ts";
import type { TokenHolder } from "./PushTokenOwnerStore.ts";
import { observePublish, type PublishObservation } from "./shadowPublish.ts";
import { claimDeviceTokens, releaseDroppedTokens, tokenDigest } from "./tokenClaims.ts";

const PRUNE_INTERVAL_MS = 60 * 60_000;
// The platform gives up on an alarm that keeps failing, so it never sees one fail.
const ALARM_RETRY_MS = 30_000;

export interface AppliedCopy {
  /** The generation held afterwards. */
  readonly generation: number;
  /**
   * Set once an account that is returning has nothing left to send. `never_started` when it didn't
   * send at all, so Postgres already has the latest.
   */
  readonly handedBack?: ActivityState | "never_started" | null;
}

export interface AccountPublish {
  readonly environmentId: string;
  readonly environmentPublicKey: string;
  readonly credentialId: string;
  readonly threadId: string;
  readonly state: RelayAgentActivityState | null;
  readonly proofJti: string;
  readonly proofIssuedAtSeconds: number;
}

export type PublishAnswer =
  | "accepted"
  /** The proof was already used. */
  | "replayed"
  /** The object can't decide right now. */
  | "retry"
  /** Postgres sends for this account. */
  | "not_sender";

const decodePublish = Schema.decodeUnknownOption(Schema.fromJsonString(RelayPresencePublish));
const encodeAnswer = Schema.encodeSync(Schema.fromJsonString(RelayPresencePublishAnswer));
const encodePreferences = Schema.encodeSync(Schema.fromJsonString(RelayAgentAwarenessPreferences));

/** What an account object needs from the place it runs in. */
export interface AccountHost<R> extends PresenceHost<R> {
  readonly userId: string;
  readonly publishBudget: PublishBudget;
  readonly verifyPublish: (
    input: Parameters<typeof verifyPublish>[0],
  ) => Effect.Effect<
    Effect.Success<ReturnType<typeof verifyPublish>>,
    EnvironmentPublishSignatureError,
    R
  >;
  /** Wakes the object at `at`, or never. Joins the open transaction. */
  readonly setAlarm: (at: number | null) => Effect.Effect<void, never, R>;
  readonly getAlarm: Effect.Effect<number | null, never, R>;
  readonly readWatermark: Effect.Effect<Watermark | null, never, R>;
  readonly tokenOwner: (digest: string) => {
    readonly claim: (claim: {
      readonly holder: TokenHolder;
      readonly registeredAt: number;
    }) => Effect.Effect<boolean, never, R>;
    readonly release: (release: {
      readonly holder: TokenHolder;
      readonly releasedAt: number;
    }) => Effect.Effect<void, never, R>;
    readonly isHeldBy: (holder: TokenHolder) => Effect.Effect<boolean, never, R>;
  };
  readonly transport: Omit<PushSender<R>, "ownsToken">;
}

export const migrate: Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient> =
  ActivityAccountStore.migrate.pipe(
    Effect.andThen(ActivityDeliveryStore.migrate),
    Effect.andThen(PresenceStore.migrate),
  );

/** The object knows this account's phones better than Postgres does. */
const isKeeper = (mode: AccountCopy["mode"]) => mode === "active" || mode === "returning";

/** What Postgres still has to do about a registration: nothing, keep it too, or everything. */
export type RegistrationAnswer = "registered" | "returning" | "not_sender";

/** One account's activity, independent of Durable Objects so tests can run the same code. */
export const makeActivityAccount = <R>(host: AccountHost<R>) => {
  const { run, userId } = host;
  const presence = makeAccountPresence(host);
  const holderOf = (deviceId: string): TokenHolder => ({ userId, deviceId });
  const isFresh = Effect.gen(function* () {
    return isCopyFresh(yield* host.readWatermark, userId, yield* Clock.currentTimeMillis);
  });

  const inTransaction = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient | R>) =>
    run(Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(effect)));

  const wakeBy = Effect.fnUntraced(function* (at: number) {
    const current = yield* host.getAlarm;
    if (current === null || current > at) yield* host.setAlarm(at);
  });
  const wakeForPruning = Effect.gen(function* () {
    yield* wakeBy((yield* Clock.currentTimeMillis) + PRUNE_INTERVAL_MS);
  });
  /** Looks at a device now, sending its card again even if it is unchanged. */
  const refreshDevice = Effect.fnUntraced(function* (deviceId: string) {
    const now = yield* Clock.currentTimeMillis;
    yield* wakeBy(yield* ActivityDeliveryStore.markDue(deviceId, now, { resend: true }));
  });

  const knownDevice = Effect.fnUntraced(function* (deviceId: string) {
    const changed = (yield* ActivityAccountStore.deviceChanges).find(
      (change) => change.deviceId === deviceId,
    );
    if (changed !== undefined) return changed.device ?? undefined;
    return (yield* ActivityAccountStore.devices).find((device) => device.device_id === deviceId);
  });
  /** Stores a registration where this object will need it, and says who else has to know. */
  const keepDevice = Effect.fnUntraced(function* (
    mode: AccountCopy["mode"],
    device: DeviceCopy,
    changedAt: number,
  ) {
    if (!isKeeper(mode)) {
      const change = { deviceId: device.device_id, device, changedAt };
      if (mode === "shadow") yield* ActivityAccountStore.recordDeviceChange(change);
      return "not_sender" as const;
    }
    yield* ActivityAccountStore.putDevice(device);
    if (mode === "returning") return "returning" as const;
    yield* refreshDevice(device.device_id);
    return "registered" as const;
  });

  /** For a sender, which hears of every registration first and so knows its tokens are its own. */
  const releaseTokens = Effect.fnUntraced(function* (
    device: Pick<DeviceCopy, "device_id" | "platform" | "push_token" | "activity_push_token">,
  ) {
    const releasedAt = yield* Clock.currentTimeMillis;
    for (const [kind, token] of [
      ["push", device.push_token],
      ["activity", device.activity_push_token],
    ] as const) {
      if (token === null) continue;
      const digest = yield* tokenDigest(device.platform, kind, token);
      yield* host.tokenOwner(digest).release({ holder: holderOf(device.device_id), releasedAt });
    }
  });

  /** Claims the copied tokens, and leaves out those that have moved on to another account. */
  const claimCopied = Effect.fnUntraced(function* (state: ActivityState) {
    return yield* claimDeviceTokens({
      userId,
      devices: state.devices,
      claim: (digest, claim) => host.tokenOwner(digest).claim(claim),
    });
  });

  const ownsToken = Effect.fnUntraced(function* (input: {
    readonly device: DeviceCopy;
    readonly kind: "push" | "activity";
  }) {
    const { device, kind } = input;
    const token = kind === "push" ? device.push_token : device.activity_push_token;
    if (token === null) return false;
    const digest = yield* tokenDigest(device.platform, kind, token);
    return yield* host.tokenOwner(digest).isHeldBy(holderOf(device.device_id));
  });

  /** What Postgres needs to send again, or null while something is unfinished. */
  const handOver = Effect.gen(function* () {
    if (yield* run(ActivityDeliveryStore.hasUnfinishedSends)) return null;
    // Postgres would take a token back from the account that has it now.
    for (const device of yield* run(ActivityAccountStore.devices)) {
      for (const kind of ["push", "activity"] as const) {
        const sentTo = kind === "push" ? device.push_token : device.activity_push_token;
        if (sentTo === null || (yield* ownsToken({ device, kind }))) continue;
        yield* run(ActivityAccountStore.dropToken({ deviceId: device.device_id, kind, sentTo }));
      }
    }
    return yield* inTransaction(
      Effect.gen(function* () {
        const { mode } = yield* ActivityAccountStore.account;
        if (mode !== "returning" || (yield* ActivityDeliveryStore.hasUnfinishedSends)) return null;
        return yield* ActivityDeliveryStore.handOver;
      }),
    );
  });

  const applyCopy = Effect.fn("relay.activity_account.apply_copy")(function* (copy: AccountCopy) {
    const before = yield* run(ActivityAccountStore.account);
    const linkedBefore = (yield* run(ActivityAccountStore.links)).map((link) => link.environmentId);
    const held = yield* run(ActivityAccountStore.devices);
    if (copy.mode === "deleted" && before.mode !== "shadow") {
      yield* Effect.forEach(held, releaseTokens, { discard: true });
    } else if (copy.mode === "deleted" || (copy.state !== null && before.mode !== "active")) {
      yield* releaseDroppedTokens({
        userId,
        before: held,
        after: copy.state?.devices ?? [],
        release: (digest, release) => host.tokenOwner(digest).release(release),
      });
    }
    let refused = 0;
    let isApplied = false;
    while (!isApplied) {
      const starts = copy.mode === "active" && copy.state !== null;
      const changes = starts ? yield* run(ActivityAccountStore.deviceChanges) : [];
      let state = copy.state;
      if (state !== null) {
        const devices = ActivityAccountStore.withDeviceChanges(state.devices, changes);
        const claimed = yield* claimCopied({ ...state, devices });
        refused = claimed.refused;
        // In shadow the copy stays exactly what Postgres has. A sender uses only tokens it owns.
        if (starts) state = { ...state, devices: claimed.devices };
      }
      isApplied = yield* inTransaction(
        Effect.gen(function* () {
          // A phone that signed in or out while the tokens were claimed counts too.
          const latest = starts ? yield* ActivityAccountStore.deviceChanges : [];
          const isUnchanged =
            latest.length === changes.length &&
            latest.every(({ deviceId, changedAt }, index) => {
              const seen = changes[index];
              return seen?.deviceId === deviceId && seen.changedAt === changedAt;
            });
          if (!isUnchanged) return false;
          const now = yield* Clock.currentTimeMillis;
          const current = (yield* ActivityAccountStore.account).mode;
          // If the feed never heard that this object started, it sends the state from before the
          // move again. By now the object knows better.
          if (starts && current === "active") state = null;
          // An object that never started has nothing to finish or hand back.
          const mode = copy.mode === "returning" && current === "shadow" ? current : copy.mode;
          if (!(yield* ActivityAccountStore.applyCopy({ ...copy, mode, state }))) return true;
          if (mode === "active" && state !== null) {
            yield* ActivityDeliveryStore.startFrom(state.devices, now);
          } else if (mode === "active") {
            // The change may have taken a machine off the cards.
            for (const device of yield* ActivityAccountStore.devices) {
              yield* ActivityDeliveryStore.markDue(device.device_id, now);
            }
          } else if (mode !== "returning") {
            yield* ActivityDeliveryStore.clear;
          }
          if (state !== null && state.threads.length > 0) yield* wakeForPruning;
          return true;
        }),
      );
    }
    // On every copy, so work whose alarm got lost runs again.
    yield* inTransaction(
      Effect.gen(function* () {
        const dueAt = yield* ActivityDeliveryStore.nextDueAt;
        if (dueAt !== null) yield* wakeBy(dueAt);
      }),
    );
    yield* presence.linksChanged(linkedBefore);
    yield* presence.tellHosts();
    const { generation, mode } = yield* run(ActivityAccountStore.account);
    yield* Effect.annotateCurrentSpan({
      "relay.activity_account.mode": mode,
      "relay.activity_account.moved": before.mode !== mode,
      "relay.activity_shadow.tokens_refused": refused,
    });
    if (copy.mode !== "returning") return { generation, handedBack: null } satisfies AppliedCopy;
    const handedBack = mode === "shadow" ? "never_started" : yield* handOver;
    return { generation, handedBack } satisfies AppliedCopy;
  });

  const publish = Effect.fn("relay.activity_account.publish")(function* (input: AccountPublish) {
    // Asked first, because the account can start its way back while the answer is under way.
    const hasFreshCopy = yield* run(isFresh);
    const answer = yield* inTransaction(
      Effect.gen(function* () {
        const { mode } = yield* ActivityAccountStore.account;
        if (mode === "returning") return "retry";
        if (mode !== "active") return "not_sender";
        const link = (yield* ActivityAccountStore.links).find(
          (candidate) => candidate.environmentId === input.environmentId,
        );
        // Postgres just accepted this credential, so a copy without it is about to be replaced.
        if (
          !hasFreshCopy ||
          link?.environmentPublicKey !== input.environmentPublicKey ||
          !link.credentials.some((credential) => credential.id === input.credentialId)
        ) {
          return "retry";
        }
        // The previous account may have seen this proof, and this object can't know.
        const { leftOtherAccountAt } = link;
        if (
          leftOtherAccountAt !== null &&
          input.proofIssuedAtSeconds * 1_000 <= Date.parse(leftOtherAccountAt) + CLOCK_TOLERANCE_MS
        ) {
          return "retry";
        }
        const written = yield* ActivityAccountStore.writeThread(input);
        if (written === null) return "replayed";
        const dueAt = yield* ActivityDeliveryStore.decidePublish({
          previous: written.previous,
          state: input.state,
          notificationsEnabled: link.notificationsEnabled,
          liveActivitiesEnabled: link.liveActivitiesEnabled,
        });
        yield* dueAt === null ? wakeForPruning : wakeBy(dueAt);
        return "accepted";
      }),
    );
    yield* Effect.annotateCurrentSpan({ "relay.activity_account.answer": answer });
    return answer satisfies PublishAnswer;
  });

  const answerPublish = Effect.fnUntraced(function* (
    visitor: Extract<PresenceVisitor, { readonly role: "host" }>,
    { threadId, state, proof }: RelayPresencePublish,
  ): Effect.fn.Return<Omit<RelayPresencePublishAnswer, "type" | "id">, never, R> {
    const { environmentId, credentialId, relayIssuer } = visitor;
    if (!host.publishBudget.allow(environmentId, yield* Clock.currentTimeMillis)) {
      const { periodSeconds } = AGENT_ACTIVITY_PUBLISH_RATE_LIMIT;
      return { answer: "retry", retryAfterSeconds: periodSeconds };
    }
    const retry = { answer: "retry", retryAfterSeconds: OBJECT_RETRY_SECONDS } as const;
    const link = (yield* run(ActivityAccountStore.links)).find(
      (candidate) => candidate.environmentId === environmentId,
    );
    if (link === undefined) return retry;
    const { environmentPublicKey } = link;
    const verified = yield* host
      .verifyPublish({
        relayIssuer,
        environmentId,
        environmentPublicKey,
        threadId,
        request: { state, proof },
      })
      .pipe(Effect.option);
    if (Option.isNone(verified)) return { answer: "invalid" };
    const answer = yield* publish({
      environmentId,
      environmentPublicKey,
      credentialId,
      threadId,
      state,
      proofJti: verified.value.jti,
      proofIssuedAtSeconds: verified.value.issuedAtSeconds,
    });
    if (answer === "accepted") return { answer };
    return answer === "replayed" ? { answer: "invalid" } : retry;
  });

  const deliverAndPrune = Effect.fn("relay.activity_account.alarm")(function* () {
    yield* isKeeper((yield* run(ActivityAccountStore.account)).mode)
      ? run(deliverDue({ copyIsFresh: isFresh, sender: { ...host.transport, ownsToken } }))
      : // A send that ended after the account stopped sending leaves work that nobody will do.
        run(ActivityDeliveryStore.clear);
    const threadsLeft = yield* run(
      ActivityDeliveryStore.pruneAlerts.pipe(Effect.andThen(ActivityAccountStore.pruneThreads)),
    );
    const pruneAt = (yield* Clock.currentTimeMillis) + PRUNE_INTERVAL_MS;
    // In one transaction, or a publish in between could have its earlier alarm overwritten.
    yield* inTransaction(
      Effect.gen(function* () {
        const dueAt = yield* ActivityDeliveryStore.nextDueAt;
        yield* host.setAlarm(
          dueAt === null ? (threadsLeft ? pruneAt : null) : Math.min(dueAt, pruneAt),
        );
      }),
    );
  });

  return {
    presence,
    applyCopy,
    publish,

    /** A message on a presence socket. Hosts publish over theirs; clients have nothing to say. */
    receive: Effect.fn("relay.activity_account.receive")(function* (
      { visitor, send }: PresenceSocket,
      message: string,
    ) {
      const request = decodePublish(message);
      if (!host.takesPublishes || visitor.role !== "host" || Option.isNone(request)) return;
      const answer = yield* answerPublish(visitor, request.value);
      yield* Effect.annotateCurrentSpan({
        "relay.environment_id": visitor.environmentId,
        "relay.activity_account.answer": answer.answer,
      });
      yield* send(encodeAnswer({ type: "published", id: request.value.id, ...answer }));
    }),
    observePublish: Effect.fn("relay.activity_account.observe_publish")(function* (
      observation: PublishObservation,
    ) {
      const comparison = yield* run(observePublish(observation));
      if (comparison.status === "compared") yield* wakeForPruning;
      return comparison;
    }),

    registerDevice: Effect.fn("relay.activity_account.register_device")(function* ({
      registration,
      registeredAt,
    }: {
      readonly registration: RelayDeviceRegistrationRequest;
      readonly registeredAt: number;
    }) {
      const { deviceId, platform, pushToken } = registration;
      while (true) {
        const { mode } = yield* run(ActivityAccountStore.account);
        const claimed =
          pushToken === undefined ||
          !isKeeper(mode) ||
          (yield* host
            .tokenOwner(yield* tokenDigest(platform, "push", pushToken))
            .claim({ holder: holderOf(deviceId), registeredAt }));
        const done = yield* inTransaction(
          Effect.gen(function* () {
            // The account may have moved while the token was claimed.
            if ((yield* ActivityAccountStore.account).mode !== mode) return null;
            const existing = yield* knownDevice(deviceId);
            // Older builds leave out routing fields that a newer one registered.
            const device: DeviceCopy = {
              device_id: deviceId,
              platform,
              label: registration.label,
              ios_major_version: registration.iosMajorVersion ?? null,
              android_api_level: registration.androidApiLevel ?? null,
              app_version: registration.appVersion ?? null,
              bundle_id: registration.bundleId ?? existing?.bundle_id ?? null,
              aps_environment: registration.apsEnvironment ?? existing?.aps_environment ?? null,
              push_token: (claimed ? pushToken : undefined) ?? existing?.push_token ?? null,
              push_to_start_token:
                registration.pushToStartToken ?? existing?.push_to_start_token ?? null,
              preferences_json: encodePreferences(registration.preferences),
              registered_at: DateTime.formatIso(DateTime.makeUnsafe(registeredAt)),
              activity_push_token: existing?.activity_push_token ?? null,
              remote_started_at: existing?.remote_started_at ?? null,
              card_registered_at: existing?.card_registered_at ?? null,
              last_aggregate_json: existing?.last_aggregate_json ?? null,
              last_live_activity_delivery_at: existing?.last_live_activity_delivery_at ?? null,
            };
            return { existing, answer: yield* keepDevice(mode, device, registeredAt) };
          }),
        );
        if (done === null) continue;
        const { existing, answer } = done;
        const hasNewToken = pushToken !== undefined && pushToken !== existing?.push_token;
        if (existing !== undefined && isKeeper(mode) && claimed && hasNewToken) {
          yield* releaseTokens({ ...existing, activity_push_token: null });
        }
        yield* presence.tellHosts();
        return answer;
      }
    }),

    registerLiveActivity: Effect.fn("relay.activity_account.register_live_activity")(
      function* (input: {
        readonly deviceId: string;
        readonly activityPushToken: string;
        readonly registeredAt: number;
      }) {
        const { deviceId, activityPushToken, registeredAt } = input;
        while (true) {
          const { mode } = yield* run(ActivityAccountStore.account);
          const known = yield* run(knownDevice(deviceId));
          if (known === undefined)
            return mode === "active" ? "device_not_registered" : "not_sender";
          if (isKeeper(mode)) {
            yield* host
              .tokenOwner(yield* tokenDigest(known.platform, "activity", activityPushToken))
              .claim({ holder: holderOf(deviceId), registeredAt });
          }
          const done = yield* inTransaction(
            Effect.gen(function* () {
              if ((yield* ActivityAccountStore.account).mode !== mode) return null;
              const existing = yield* knownDevice(deviceId);
              if (existing === undefined) return null;
              const isSameCard = existing.activity_push_token === activityPushToken;
              const at = DateTime.formatIso(DateTime.makeUnsafe(registeredAt));
              const answer = yield* keepDevice(
                mode,
                {
                  ...existing,
                  activity_push_token: activityPushToken,
                  // The app registers the same card again when it opens. That doesn't restart it.
                  remote_started_at: (isSameCard ? existing.remote_started_at : null) ?? at,
                  card_registered_at: at,
                  last_aggregate_json: null,
                  last_live_activity_delivery_at: null,
                },
                registeredAt,
              );
              if (isKeeper(mode)) yield* ActivityDeliveryStore.forgetCard(deviceId);
              return { existing, answer };
            }),
          );
          if (done === null) continue;
          if (isKeeper(mode) && done.existing.activity_push_token !== activityPushToken) {
            yield* releaseTokens({ ...done.existing, push_token: null });
          }
          return done.answer;
        }
      },
    ),

    /** Remembered in every mode, because a copy or a hand-back may be under way. */
    unregisterDevice: Effect.fn("relay.activity_account.unregister_device")(function* (input: {
      readonly deviceId: string;
      readonly removedAt: number;
    }) {
      const { deviceId, removedAt } = input;
      const removed = yield* inTransaction(
        Effect.gen(function* () {
          const { mode } = yield* ActivityAccountStore.account;
          if (!isKeeper(mode)) {
            yield* ActivityAccountStore.recordDeviceChange({
              deviceId,
              device: null,
              changedAt: removedAt,
            });
            return undefined;
          }
          const device = yield* knownDevice(deviceId);
          yield* ActivityAccountStore.removeDevice(deviceId);
          yield* ActivityDeliveryStore.forgetDevice(deviceId);
          return device;
        }),
      );
      if (removed !== undefined) yield* releaseTokens(removed);
      yield* presence.tellHosts();
    }),

    /** Null when Postgres still keeps this account's devices and threads. */
    read: Effect.fn("relay.activity_account.read")(function* () {
      const { mode } = yield* run(ActivityAccountStore.account);
      if (mode !== "active") return null;
      const nowMs = yield* Clock.currentTimeMillis;
      const activeStates = yield* run(ActivityAccountStore.cardStates);
      const aggregate: RelayAgentActivityAggregateState | null = makeAggregateState({
        activeStates,
        terminalState: null,
        nowMs,
      });
      return { aggregate, devices: yield* run(ActivityAccountStore.devices) };
    }),

    alarm: () =>
      deliverAndPrune().pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.interrupt
            : Effect.logError("Activity alarm failed", { cause }).pipe(
                Effect.andThen(Clock.currentTimeMillis),
                Effect.flatMap((now) => host.setAlarm(now + ALARM_RETRY_MS)),
              ),
        ),
      ),
  };
};
