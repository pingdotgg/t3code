import {
  type RelayAgentActivityAggregateState,
  type RelayAgentActivityState,
  RelayAgentAwarenessPreferences,
  type RelayDeviceRegistrationRequest,
  RelayPresencePublish,
  RelayPresencePublishAnswer,
} from "@t3tools/contracts/relay";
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

const CLOCK_TOLERANCE_MS = 60_000;
const PRUNE_INTERVAL_MS = 60 * 60_000;

export interface AppliedCopy {
  /** The generation held afterwards. */
  readonly generation: number;
  /** Set once an account that is returning has nothing left to send. */
  readonly handedBack?: ActivityState | null;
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
    const claimed = copy.state === null ? null : yield* claimCopied(copy.state);
    // In shadow the copy stays exactly what Postgres has. A sender uses only tokens it owns.
    const accepted: AccountCopy =
      copy.mode === "active" && copy.state !== null && claimed !== null
        ? { ...copy, state: { ...copy.state, devices: claimed.devices } }
        : copy;
    yield* inTransaction(
      Effect.gen(function* () {
        // If the feed never heard that this object started, it sends the state from before the move
        // again. By now the object knows better.
        const isSending = (yield* ActivityAccountStore.account).mode === "active";
        const state = accepted.mode === "active" && isSending ? null : accepted.state;
        if (!(yield* ActivityAccountStore.applyCopy({ ...accepted, state }))) return;
        const now = yield* Clock.currentTimeMillis;
        if (accepted.mode === "active" && state !== null) {
          yield* ActivityDeliveryStore.startFrom(state.devices, now);
          yield* wakeBy(now);
        } else if (accepted.mode === "active") {
          // The change may have taken a machine off the cards.
          for (const device of yield* ActivityAccountStore.devices) {
            yield* ActivityDeliveryStore.markDue(device.device_id, now);
          }
          yield* wakeBy(now);
        } else if (accepted.mode !== "returning") {
          yield* ActivityDeliveryStore.clear;
        }
        if (state !== null && state.threads.length > 0) yield* wakeForPruning;
      }),
    );
    yield* presence.linksChanged(linkedBefore);
    yield* presence.tellHosts();
    const { generation, mode } = yield* run(ActivityAccountStore.account);
    yield* Effect.annotateCurrentSpan({
      "relay.activity_account.mode": mode,
      "relay.activity_account.moved": before.mode !== mode,
      "relay.activity_shadow.tokens_refused": claimed?.refused ?? 0,
    });
    const handedBack =
      mode === "returning" && !(yield* run(ActivityDeliveryStore.hasOwedAlerts))
        ? yield* run(ActivityDeliveryStore.exportState)
        : null;
    return { generation, handedBack } satisfies AppliedCopy;
  });

  const publish = Effect.fn("relay.activity_account.publish")(function* (input: AccountPublish) {
    const answer = yield* run(
      Effect.gen(function* () {
        const { mode } = yield* ActivityAccountStore.account;
        if (mode === "returning") return "retry";
        if (mode !== "active") return "not_sender";
        const link = (yield* ActivityAccountStore.links).find(
          (candidate) => candidate.environmentId === input.environmentId,
        );
        // Postgres just accepted this credential, so a copy without it is about to be replaced.
        if (
          link?.environmentPublicKey !== input.environmentPublicKey ||
          !link.credentials.some((credential) => credential.id === input.credentialId) ||
          !(yield* isFresh)
        ) {
          return "retry";
        }
        // The previous account may have seen this proof, and this object can't know. Hosts sign with
        // clocks up to a minute ahead.
        const { leftOtherAccountAt } = link;
        if (
          leftOtherAccountAt !== null &&
          input.proofIssuedAtSeconds * 1_000 <= Date.parse(leftOtherAccountAt) + CLOCK_TOLERANCE_MS
        ) {
          return "retry";
        }
        const sql = yield* SqlClient.SqlClient;
        return yield* sql.withTransaction(
          Effect.gen(function* () {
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

    /** False when Postgres still keeps this account's devices. */
    registerDevice: Effect.fn("relay.activity_account.register_device")(function* (
      registration: RelayDeviceRegistrationRequest,
    ) {
      if ((yield* run(ActivityAccountStore.account)).mode !== "active") return false;
      const now = yield* DateTime.now;
      const { deviceId, platform, pushToken } = registration;
      const holder = holderOf(deviceId);
      const claimed =
        pushToken === undefined ||
        (yield* host
          .tokenOwner(yield* tokenDigest(platform, "push", pushToken))
          .claim({ holder, registeredAt: now.epochMilliseconds }));
      const replaced = yield* inTransaction(
        Effect.gen(function* () {
          const existing = (yield* ActivityAccountStore.devices).find(
            (device) => device.device_id === deviceId,
          );
          // Older builds leave out routing fields that a newer one registered.
          yield* ActivityAccountStore.putDevice({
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
            registered_at: DateTime.formatIso(now),
            activity_push_token: existing?.activity_push_token ?? null,
            remote_started_at: existing?.remote_started_at ?? null,
            last_aggregate_json: null,
            last_live_activity_delivery_at: null,
          });
          yield* refreshDevice(deviceId);
          return existing;
        }),
      );
      const hasNewToken = pushToken !== undefined && pushToken !== replaced?.push_token;
      if (replaced !== undefined && claimed && hasNewToken) {
        yield* releaseTokens({ ...replaced, activity_push_token: null });
      }
      yield* presence.tellHosts();
      return true;
    }),

    registerLiveActivity: Effect.fn("relay.activity_account.register_live_activity")(
      function* (input: { readonly deviceId: string; readonly activityPushToken: string }) {
        if ((yield* run(ActivityAccountStore.account)).mode !== "active") return "not_sender";
        const now = yield* DateTime.now;
        const { deviceId, activityPushToken } = input;
        const find = Effect.map(ActivityAccountStore.devices, (devices) =>
          devices.find((device) => device.device_id === deviceId),
        );
        const device = yield* run(find);
        if (device === undefined) return "device_not_registered";
        yield* host
          .tokenOwner(yield* tokenDigest(device.platform, "activity", activityPushToken))
          .claim({ holder: holderOf(deviceId), registeredAt: now.epochMilliseconds });
        yield* inTransaction(
          Effect.gen(function* () {
            const current = yield* find;
            if (current === undefined) return;
            // The app registers the same card again when it opens. That doesn't restart the card.
            const armedAt =
              current.activity_push_token === activityPushToken ? current.remote_started_at : null;
            yield* ActivityAccountStore.putDevice({
              ...current,
              activity_push_token: activityPushToken,
              remote_started_at: armedAt ?? DateTime.formatIso(now),
            });
            yield* ActivityDeliveryStore.forgetCard(deviceId);
            yield* refreshDevice(deviceId);
          }),
        );
        if (device.activity_push_token !== activityPushToken) {
          yield* releaseTokens({ ...device, push_token: null });
        }
        return "registered";
      },
    ),

    unregisterDevice: Effect.fn("relay.activity_account.unregister_device")(function* (
      deviceId: string,
    ) {
      if ((yield* run(ActivityAccountStore.account)).mode !== "active") return false;
      const device = (yield* run(ActivityAccountStore.devices)).find(
        (candidate) => candidate.device_id === deviceId,
      );
      if (device !== undefined) yield* releaseTokens(device);
      yield* run(
        ActivityAccountStore.removeDevice(deviceId).pipe(
          Effect.andThen(ActivityDeliveryStore.forgetDevice(deviceId)),
        ),
      );
      yield* presence.tellHosts();
      return true;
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

    alarm: Effect.fn("relay.activity_account.alarm")(function* () {
      const { mode } = yield* run(ActivityAccountStore.account);
      if (mode === "active" || mode === "returning") {
        yield* run(
          deliverDue({
            copyIsFresh: isFresh,
            sender: {
              ...host.transport,
              ownsToken: Effect.fnUntraced(function* ({ device, kind }) {
                const token = kind === "push" ? device.push_token : device.activity_push_token;
                if (token === null) return false;
                const digest = yield* tokenDigest(device.platform, kind, token);
                return yield* host.tokenOwner(digest).isHeldBy(holderOf(device.device_id));
              }),
            },
          }),
        );
      }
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
    }),
  };
};
